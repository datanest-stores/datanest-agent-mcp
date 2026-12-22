// CatalogRepository — the single shared read layer over the bundled trusted
// catalogue. Used identically by the MCP tools and the REST API so catalogue
// logic is never duplicated.

import catalogJson from '../../data/catalog.json';
import type { CatalogFile, CatalogProduct, VerificationStatus } from '../types.js';
import { notFound } from './errors.js';
import { parseQuery, editDistance, type QueryTerm } from './search-lang.js';

const CATALOG = catalogJson as unknown as CatalogFile;

export interface SearchParams {
  query?: string;
  domain?: string;
  category?: string;
  tags?: string[];
  maxPriceUsd?: number;
  verifiedOnly?: boolean;
  includeUnsellable?: boolean; // discoverability of unaudited/deprecated
  page?: number;
  pageSize?: number;
}

export interface ProductCard {
  product_id: string;
  slug: string;
  store: string;
  title: string;
  short_description: string;
  price_usd: number | null;
  currency: string;
  domain: string;
  category: string;
  tags: string[];
  verification_status: VerificationStatus;
  agent_sellable: boolean;
  is_bundle: boolean;
  product_url: string;
  preview_url: string | null;
}

export interface SearchResult {
  query: string | null;
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  results: ProductCard[];
  /** Populated when the query matched few/no products, so an agent can recover
   *  instead of concluding the catalogue is empty. */
  suggestions?: ProductCard[];
  did_you_mean?: string[];
  available_domains?: string[];
}

const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 20;

export class CatalogRepository {
  private readonly products: CatalogProduct[];
  private readonly byId: Map<string, CatalogProduct>;

  constructor(products: CatalogProduct[] = CATALOG.products) {
    this.products = products;
    this.byId = new Map();
    const bareCount = new Map<string, number>();
    for (const p of products) {
      this.byId.set(p.product_id.toLowerCase(), p);
      if (p.sku) this.byId.set(p.sku.toLowerCase(), p);
      const bare = p.slug.toLowerCase();
      bareCount.set(bare, (bareCount.get(bare) ?? 0) + 1);
    }
    // Index a bare slug only when it is unique across the catalogue.
    // A previous first-wins index made resolve("shared-slug") return the
    // first store's product and skip the ambiguity error below.
    for (const p of products) {
      const bare = p.slug.toLowerCase();
      if ((bareCount.get(bare) ?? 0) === 1 && !this.byId.has(bare)) {
        this.byId.set(bare, p);
      }
    }
  }

  get baseUrl(): string {
    return CATALOG.base_url;
  }

  /**
   * Public (published) catalogue stats — the single source of truth for every
   * "N stores / N products" statement in MCP instructions and discovery files.
   * Unpublished/unlisted stores and products are excluded.
   */
  publishedStats(): { stores: number; products: number; bundles: number; items: number } {
    const live = this.products.filter((p) => p.published);
    const bundles = live.filter((p) => p.is_bundle).length;
    return {
      stores: new Set(live.map((p) => p.store)).size,
      products: live.length - bundles,
      bundles,
      items: live.length,
    };
  }

  /** Resolve a product by `store:slug`, bare slug, or sku. Throws if not found. */
  resolve(idOrSlug: string): CatalogProduct {
    const key = idOrSlug.trim().toLowerCase();
    const direct = this.byId.get(key);
    if (direct) return direct;
    // Slug may be ambiguous across stores; disambiguate deterministically.
    const matches = this.products.filter((p) => p.slug.toLowerCase() === key);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw notFound(
        `Ambiguous slug "${idOrSlug}" matches ${matches.length} products; use the full product_id "store:slug".`,
        { candidates: matches.map((m) => m.product_id) },
      );
    }
    throw notFound(`No product found for "${idOrSlug}".`);
  }

  toCard(p: CatalogProduct): ProductCard {
    return {
      product_id: p.product_id,
      slug: p.slug,
      store: p.store,
      title: p.title,
      short_description: p.short_description,
      price_usd: p.price_usd,
      currency: p.currency,
      domain: p.domain,
      category: p.category,
      tags: p.tags,
      verification_status: p.verification_status,
      agent_sellable: p.agent_sellable,
      is_bundle: p.is_bundle,
      product_url: p.product_url,
      preview_url: p.preview_url,
    };
  }

  search(params: SearchParams): SearchResult {
    const rawQuery = (params.query ?? '').trim();
    const terms = rawQuery ? parseQuery(rawQuery) : [];
    const wantTags = (params.tags ?? []).map((t) => t.toLowerCase());

    let items = this.products.filter((p) => p.published);

    // By default only surface sellable products; unaudited/deprecated require
    // an explicit opt-in and are always clearly flagged in the result.
    if (!params.includeUnsellable) {
      items = items.filter((p) => p.agent_sellable);
    }

    if (params.domain) {
      const d = params.domain.toLowerCase();
      items = items.filter((p) => p.domain.toLowerCase() === d);
    }
    if (params.category) {
      const c = params.category.toLowerCase();
      items = items.filter((p) => p.category.toLowerCase() === c);
    }
    if (params.verifiedOnly) {
      items = items.filter((p) => p.verification_status === 'verified');
    }
    if (typeof params.maxPriceUsd === 'number') {
      items = items.filter(
        (p) => typeof p.price_usd === 'number' && p.price_usd <= params.maxPriceUsd!,
      );
    }
    if (wantTags.length) {
      items = items.filter((p) => {
        const pt = p.tags.map((t) => t.toLowerCase());
        return wantTags.every((t) => pt.includes(t));
      });
    }

    // No query: stable ordering by store then title.
    if (terms.length === 0) {
      items.sort((a, b) => a.store.localeCompare(b.store) || a.title.localeCompare(b.title));
      return this.paginate(null, items, params);
    }

    // Query present: OR-with-ranking. Score every product, then pick a quality
    // floor: if several products match 2+ terms, require 2+ (precise multi-term
    // search); otherwise accept a single STRONG term match (title/tags/tech) so
    // one-word and loosely-phrased queries still return results. This keeps recall
    // high for natural language while cutting the noise of lone weak hits.
    const all = items.map((p) => ({ p, ...this.scoreProduct(p, terms) }));
    const multiTerm = all.filter((s) => s.matched >= 2).length;
    const floor = (s: { matched: number; strong: boolean }) =>
      multiTerm >= 3 ? s.matched >= 2 : s.matched >= 2 || (s.matched === 1 && s.strong);
    const scored = all.filter(floor);

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.exact - a.exact ||
        b.matched - a.matched ||
        (a.p.price_usd ?? 0) - (b.p.price_usd ?? 0) ||
        a.p.title.localeCompare(b.p.title),
    );

    const result = this.paginate(rawQuery, scored.map((s) => s.p), params);

    // Graceful recovery when the query matched few or nothing.
    if (result.total < 3) {
      result.suggestions = this.suggest(items, terms, result.total)
        .slice(0, 5)
        .map((p) => this.toCard(p));
      const dym = this.didYouMean(terms);
      if (dym.length) result.did_you_mean = dym;
      result.available_domains = [...new Set(items.map((p) => p.domain))].sort();
    }
    return result;
  }

  /** Field-weighted OR score. Returns how many distinct terms matched + the
   *  total weighted score. A term matches if ANY of its synonym variants (or a
   *  close fuzzy form on tags/title) appears in the product's searchable text. */
  private scoreProduct(p: CatalogProduct, terms: QueryTerm[]): { matched: number; score: number; strong: boolean; exact: number } {
    const hay = {
      title: p.title.toLowerCase(),
      tags: p.tags.join(' ').toLowerCase(),
      tech: p.supported_technologies.join(' ').toLowerCase(),
      store: `${p.store} ${p.store_name ?? ''}`.toLowerCase(),
      domain: `${p.domain} ${p.category}`.toLowerCase(),
      desc: `${p.short_description} ${p.detailed_description} ${p.prerequisites.join(' ')}`.toLowerCase(),
    };
    const tagTokens = p.tags.map((t) => t.toLowerCase());
    let matched = 0;
    let score = 0;
    let strong = false;
    let exact = 0;
    for (const term of terms) {
      let best = 0;
      for (const v of term.variants) {
        if (hay.title.includes(v)) best = Math.max(best, 6);
        if (hay.tags.includes(v)) best = Math.max(best, 5);
        if (hay.tech.includes(v)) best = Math.max(best, 4);
        if (hay.domain.includes(v)) best = Math.max(best, 3);
        if (hay.store.includes(v)) best = Math.max(best, 2);
        if (hay.desc.includes(v)) best = Math.max(best, 1);
      }
      // Reward an EXACT (primary-token) hit in title/tags over a synonym-only
      // match, so a product literally tagged "soc2" outranks one that merely
      // matches the "security" synonym. `exact` is also a tiebreak below.
      const tok = term.token;
      const exactHit = hay.title.includes(tok) || hay.tags.includes(tok);
      if (hay.title.includes(tok)) best += 3;
      else if (hay.tags.includes(tok)) best += 2;
      if (exactHit) exact += 1;
      // Cheap fuzzy on tags/title for typos, only if nothing matched.
      if (best === 0 && tok.length >= 5) {
        for (const tag of tagTokens) {
          if (editDistance(tok, tag, 1) <= 1) {
            best = Math.max(best, 4);
            break;
          }
        }
      }
      if (best > 0) {
        matched += 1;
        score += best;
        if (best >= 4) strong = true; // matched in title / tags / tech
      }
    }
    return { matched, score, strong, exact };
  }

  /** Best-effort suggestions when the direct query underperforms: rank the
   *  filtered set by the loosest signal (any variant substring in the full text). */
  private suggest(items: CatalogProduct[], terms: QueryTerm[], have: number): CatalogProduct[] {
    if (have > 0) return []; // we already have some real results
    const variants = terms.flatMap((t) => t.variants);
    const ranked = items
      .map((p) => {
        const text = `${p.title} ${p.tags.join(' ')} ${p.supported_technologies.join(' ')} ${p.short_description} ${p.category}`.toLowerCase();
        const hits = variants.reduce((n, v) => (text.includes(v) ? n + 1 : n), 0);
        return { p, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits || (a.p.price_usd ?? 0) - (b.p.price_usd ?? 0));
    return ranked.map((x) => x.p);
  }

  /** Suggest close catalogue vocabulary for tokens that matched nothing. */
  private didYouMean(terms: QueryTerm[]): string[] {
    const vocab = this.vocabulary();
    const out: string[] = [];
    for (const term of terms) {
      if (term.token.length < 4) continue;
      let bestWord = '';
      let bestDist = 3;
      for (const w of vocab) {
        const d = editDistance(term.token, w, 2);
        if (d < bestDist) {
          bestDist = d;
          bestWord = w;
        }
      }
      if (bestWord && bestWord !== term.token && !out.includes(bestWord)) out.push(bestWord);
    }
    return out.slice(0, 3);
  }

  private _vocab: string[] | null = null;
  private vocabulary(): string[] {
    if (this._vocab) return this._vocab;
    const set = new Set<string>();
    for (const p of this.products) {
      for (const t of p.tags) set.add(t.toLowerCase());
      for (const t of p.supported_technologies) set.add(t.toLowerCase());
    }
    this._vocab = [...set].filter((w) => w.length >= 4 && /^[a-z0-9-]+$/.test(w));
    return this._vocab;
  }

  private paginate(
    query: string | null,
    items: CatalogProduct[],
    params: SearchParams,
  ): SearchResult {
    const pageSize = Math.min(
      Math.max(1, params.pageSize ?? DEFAULT_PAGE_SIZE),
      MAX_PAGE_SIZE,
    );
    const page = Math.max(1, params.page ?? 1);
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const start = (page - 1) * pageSize;
    const slice = items.slice(start, start + pageSize);
    return {
      query,
      page,
      page_size: pageSize,
      total,
      total_pages: totalPages,
      results: slice.map((p) => this.toCard(p)),
    };
  }

  /** All product IDs — used by tests + OpenAPI examples. */
  allIds(): string[] {
    return this.products.map((p) => p.product_id);
  }
}

export const catalog = new CatalogRepository();
