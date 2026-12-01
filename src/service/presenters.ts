// Public presenters — turn an internal CatalogProduct into agent-safe shapes.
// These are the ONLY structures returned by get_product_details / _preview /
// compare. They deliberately exclude stripe_price_id, checkout_url, storage
// paths, file UUIDs, and signed URLs.

import type { CatalogProduct } from '../types.js';
import { CatalogRepository } from './catalog.js';

export interface ProductDetails {
  product_id: string;
  sku: string;
  slug: string;
  store: string;
  store_name: string | null;
  domain: string;
  category: string;
  tags: string[];
  title: string;
  short_description: string;
  detailed_description: string;
  price_usd: number | null;
  currency: string;
  is_bundle: boolean;
  license: string;
  version: string;
  changelog_at: string | null;
  last_verified_at: string | null;
  verification_status: string;
  agent_sellable: boolean;
  agent_checkout_available: boolean;
  install_time: string | null;
  prerequisites: string[];
  supported_versions: string[];
  supported_technologies: string[];
  compatibility_notes: string | null;
  included_files: string[];
  file_count: number;
  download_size: string;
  product_url: string;
  preview_url: string | null;
  demo_url: string | null;
  status_warning: string | null;
}

export function statusWarning(p: CatalogProduct): string | null {
  switch (p.verification_status) {
    case 'unaudited':
      return 'UNAUDITED / EDUCATIONAL: this product has not been audited. It is discoverable for reference only and cannot be purchased through the agent checkout endpoint.';
    case 'deprecated':
      return 'DEPRECATED: this product is no longer maintained and cannot be purchased through the agent checkout endpoint.';
    case 'community':
      return 'COMMUNITY-CONTRIBUTED: reviewed but not first-party audited.';
    default:
      return null;
  }
}

export function toDetails(p: CatalogProduct): ProductDetails {
  return {
    product_id: p.product_id,
    sku: p.sku,
    slug: p.slug,
    store: p.store,
    store_name: p.store_name,
    domain: p.domain,
    category: p.category,
    tags: p.tags,
    title: p.title,
    short_description: p.short_description,
    detailed_description: p.detailed_description,
    price_usd: p.price_usd,
    currency: p.currency,
    is_bundle: p.is_bundle,
    license: p.license,
    version: p.version,
    changelog_at: p.changelog_at,
    last_verified_at: p.last_verified_at,
    verification_status: p.verification_status,
    agent_sellable: p.agent_sellable,
    agent_checkout_available: p.agent_sellable,
    install_time: p.install_time,
    prerequisites: p.prerequisites,
    supported_versions: p.supported_versions,
    supported_technologies: p.supported_technologies,
    compatibility_notes: p.compatibility_notes,
    included_files: p.included_files,
    file_count: p.file_count,
    download_size: p.download_size_human,
    product_url: p.product_url,
    preview_url: p.preview_url,
    demo_url: p.demo_url,
    status_warning: statusWarning(p),
  };
}

// ---------------------------------------------------------------------------
// Preview — safe public previews only.
// ---------------------------------------------------------------------------
export interface ProductPreview {
  product_id: string;
  slug: string;
  store: string;
  title: string;
  short_description: string;
  // A file *name* tree only — never storage paths, UUIDs, or signed URLs.
  file_tree: string[];
  download_size: string;
  preview_url: string | null;
  demo_url: string | null;
  documentation_excerpt: string;
  sample_snippets: string[];
  license: string;
  verification_status: string;
  status_warning: string | null;
  notice: string;
}

const SIGNED_URL_RE = /(token=|\/sign\/|\.supabase\.co\/storage)/i;

/** Defence-in-depth: strip anything that looks like a private/signed URL. */
function safeSnippet(s: string): string {
  if (SIGNED_URL_RE.test(s)) return '[omitted]';
  return s;
}

export function toPreview(p: CatalogProduct): ProductPreview {
  return {
    product_id: p.product_id,
    slug: p.slug,
    store: p.store,
    title: p.title,
    short_description: p.short_description,
    file_tree: p.included_files.map((f) => f),
    download_size: p.download_size_human,
    preview_url: p.preview_url,
    demo_url: p.demo_url,
    documentation_excerpt: safeSnippet(p.detailed_description || p.short_description),
    sample_snippets: p.preview_snippets.map(safeSnippet),
    license: p.license,
    verification_status: p.verification_status,
    status_warning: statusWarning(p),
    notice:
      'Preview content only. The purchasable ZIP, source files, and download links are never exposed here and require a completed purchase.',
  };
}

// ---------------------------------------------------------------------------
// Compare — factual, metadata-only. Never fabricates suitability claims.
// ---------------------------------------------------------------------------
export interface ComparisonRow {
  field: string;
  values: Record<string, unknown>;
}

export interface Comparison {
  product_ids: string[];
  use_case: string | null;
  fields: ComparisonRow[];
  notes: string[];
  disclaimer: string;
}

const COMPARE_FIELDS: Array<{ key: keyof CatalogProduct; label: string }> = [
  { key: 'title', label: 'title' },
  { key: 'store', label: 'store' },
  { key: 'domain', label: 'domain' },
  { key: 'category', label: 'category' },
  { key: 'price_usd', label: 'price_usd' },
  { key: 'is_bundle', label: 'is_bundle' },
  { key: 'license', label: 'license' },
  { key: 'version', label: 'version' },
  { key: 'verification_status', label: 'verification_status' },
  { key: 'agent_sellable', label: 'agent_checkout_available' },
  { key: 'install_time', label: 'install_time' },
  { key: 'supported_versions', label: 'supported_versions' },
  { key: 'supported_technologies', label: 'supported_technologies' },
  { key: 'prerequisites', label: 'prerequisites' },
  { key: 'download_size_human', label: 'download_size' },
  { key: 'tags', label: 'tags' },
];

export function compareProducts(
  repo: CatalogRepository,
  idsOrSlugs: string[],
  useCase?: string,
): Comparison {
  const products = idsOrSlugs.map((id) => repo.resolve(id));
  const ids = products.map((p) => p.product_id);

  const fields: ComparisonRow[] = COMPARE_FIELDS.map(({ key, label }) => {
    const values: Record<string, unknown> = {};
    for (const p of products) values[p.product_id] = p[key] ?? null;
    return { field: label, values };
  });

  // Factual, derived notes only — no invented suitability.
  const notes: string[] = [];
  const prices = products
    .map((p) => p.price_usd)
    .filter((v): v is number => typeof v === 'number');
  if (prices.length === products.length && prices.length > 1) {
    const cheapest = products.reduce((a, b) =>
      (a.price_usd ?? Infinity) <= (b.price_usd ?? Infinity) ? a : b,
    );
    notes.push(`Lowest price: ${cheapest.product_id} at $${cheapest.price_usd}.`);
  }
  const notSellable = products.filter((p) => !p.agent_sellable);
  if (notSellable.length) {
    notes.push(
      `Not available for agent checkout: ${notSellable.map((p) => p.product_id).join(', ')}.`,
    );
  }

  return {
    product_ids: ids,
    use_case: useCase ?? null,
    fields,
    notes,
    disclaimer:
      'Comparison is based only on stored product metadata. No suitability, performance, or fitness claims are made beyond the listed facts.',
  };
}
