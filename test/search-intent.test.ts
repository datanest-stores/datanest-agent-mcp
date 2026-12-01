import { describe, it, expect } from 'vitest';
import { catalog } from '../src/service/catalog.js';
import { parseQuery } from '../src/service/search-lang.js';

// Realistic agent/human INTENT queries. These run against the REAL bundled
// catalogue and guard the front door: natural-language phrasing must return
// results (the old AND-semantics search returned 0 for most of these).
//
// These assertions guard the SEARCH LANGUAGE (stopword stripping, synonym/intent
// expansion, OR-with-ranking, fuzzy) — which is orthogonal to whether a product's
// checkout is wired. CI builds the catalogue WITHOUT the gitignored per-store
// stripe_products.json, so every product comes out agent_sellable=false there;
// a sellable-only search would then return 0 for narrow queries (e.g. one that
// only matches a single store) and fail the gate for a reason that has nothing to
// do with search quality. We therefore search with includeUnsellable:true so these
// tests measure phrasing/recall, not payment wiring. (Sellability filtering is a
// separate concern, covered by the service/checkout tests.)
const searchLang = (query: string, extra: Record<string, unknown> = {}) =>
  catalog.search({ query, pageSize: 5, includeUnsellable: true, ...extra });

const MUST_RETURN: string[] = [
  'I need to add authentication to my SaaS',
  'help me pass a SOC2 audit',
  'set up a CI/CD pipeline',
  'reduce my AWS bill',
  'build a chatbot with memory',
  'prepare for a system design interview',
  'scrape data from websites',
  'monitor my kubernetes cluster',
  'migrate my postgres database',
  'how do I secure my api',
  'rag pipeline for documents',
  'authentication for my app',
  'terraform infrastructure as code',
  'react frontend components',
  'python data pipeline',
  'fine-tune an llm',
  'prometheus grafana monitoring',
  'docker container setup',
  'rotate my secrets',
  'write better prompts',
  'vector database for embeddings',
  'get hired as a data engineer',
  'automate my deployments',
  'build an mcp server',
  'add payments with stripe',
  'triage CVE vulnerability alerts',
  'upgrade postgres to a new major version',
  'migrate python 2 to 3',
  'switch from openai to anthropic claude',
  'defend against prompt injection',
  'harden my dockerfile',
  'least privilege iam policy',
  'test my mcp server conformance',
];

// Queries where we assert the TOP result lands in the right domain/store area.
const TOP_DOMAIN: Array<{ q: string; domain: string }> = [
  { q: 'reduce my AWS bill', domain: 'cloud' },
  { q: 'prepare for a coding interview', domain: 'career' },
  { q: 'build a chatbot', domain: 'ai' },
  { q: 'terraform infrastructure as code', domain: 'cloud' },
];

describe('search — intent queries (front door)', () => {
  for (const q of MUST_RETURN) {
    it(`returns results for: "${q}"`, () => {
      const r = searchLang(q);
      expect(r.total).toBeGreaterThan(0);
      expect(r.results[0]).toBeTruthy();
    });
  }

  for (const { q, domain } of TOP_DOMAIN) {
    it(`top result is in domain "${domain}" for: "${q}"`, () => {
      const r = searchLang(q);
      expect(r.results[0]?.domain).toBe(domain);
    });
  }

  it('a single stray stopword no longer zeroes results (regression)', () => {
    const bare = searchLang('authentication');
    const phrased = searchLang('authentication for my app');
    expect(bare.total).toBeGreaterThan(0);
    expect(phrased.total).toBeGreaterThan(0);
  });

  it('a genuinely unknown query returns 0 with a recovery contract', () => {
    const r = searchLang('zzznonexistentproductxyz');
    expect(r.total).toBe(0);
    expect(r).toHaveProperty('available_domains');
    expect(Array.isArray(r.available_domains)).toBe(true);
  });

  it('offers did_you_mean for a near-miss typo', () => {
    const r = searchLang('kubernets zzqq');
    // Either it recovered via fuzzy/synonyms, or it suggests close vocabulary.
    const recovered = r.total > 0 || (r.did_you_mean?.length ?? 0) > 0 || (r.suggestions?.length ?? 0) > 0;
    expect(recovered).toBe(true);
  });

  it('ranks a relevant product first for an ambiguous multi-term query', () => {
    const r = searchLang('python data pipeline');
    const top = r.results[0];
    const text = `${top?.title} ${top?.tags.join(' ')}`.toLowerCase();
    expect(/pipeline|data|etl/.test(text)).toBe(true);
  });

  it('parseQuery strips stopwords and expands synonyms', () => {
    const terms = parseQuery('help me reduce my AWS bill');
    const tokens = terms.map((t) => t.token);
    expect(tokens).not.toContain('help');
    expect(tokens).not.toContain('my');
    // "bill" expands to cost-optimization vocabulary
    const billVariants = terms.find((t) => t.token === 'bill')?.variants ?? [];
    expect(billVariants).toContain('cost-optimization');
  });
});
