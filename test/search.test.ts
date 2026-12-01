import { describe, it, expect } from 'vitest';
import { CatalogRepository } from '../src/service/catalog.js';
import { FIXTURES } from './fixtures.js';

const repo = new CatalogRepository(FIXTURES);

describe('search / filtering', () => {
  it('returns only agent-sellable products by default (hides unaudited/deprecated)', () => {
    const res = repo.search({});
    const ids = res.results.map((r) => r.product_id);
    expect(ids).toContain('store-a:widget');
    expect(ids).toContain('store-a:gizmo');
    expect(ids).not.toContain('crypto-store:vault');
    expect(ids).not.toContain('store-b:legacy');
  });

  it('surfaces unaudited/deprecated only with include_unsellable, clearly flagged', () => {
    const res = repo.search({ includeUnsellable: true });
    const vault = res.results.find((r) => r.product_id === 'crypto-store:vault');
    expect(vault).toBeDefined();
    expect(vault!.verification_status).toBe('unaudited');
    expect(vault!.agent_sellable).toBe(false);
  });

  it('filters by domain', () => {
    const res = repo.search({ domain: 'security', includeUnsellable: true });
    expect(res.results.every((r) => r.domain === 'security')).toBe(true);
  });

  it('filters by max price', () => {
    const res = repo.search({ maxPriceUsd: 30 });
    expect(res.results.every((r) => (r.price_usd ?? 0) <= 30)).toBe(true);
    expect(res.results.map((r) => r.product_id)).not.toContain('store-a:gizmo');
  });

  it('filters by tags (AND semantics)', () => {
    const res = repo.search({ tags: ['bundle'] });
    expect(res.results.map((r) => r.product_id)).toEqual(['store-a:gizmo']);
  });

  it('verified_only excludes non-verified', () => {
    const res = repo.search({ verifiedOnly: true, includeUnsellable: true });
    expect(res.results.every((r) => r.verification_status === 'verified')).toBe(true);
  });

  it('free-text query matches title with relevance', () => {
    const res = repo.search({ query: 'widget' });
    expect(res.results[0]?.product_id).toBe('store-a:widget');
  });

  it('paginates deterministically', () => {
    const res = repo.search({ pageSize: 1, page: 1 });
    expect(res.results).toHaveLength(1);
    expect(res.page_size).toBe(1);
    expect(res.total).toBe(2); // sellable set
    expect(res.total_pages).toBe(2);
  });

  it('caps page_size at 50', () => {
    const res = repo.search({ pageSize: 9999 });
    expect(res.page_size).toBe(50);
  });

  it('resolve() disambiguates and 404s unknown', () => {
    expect(repo.resolve('store-a:widget').title).toBe('Widget Kit');
    expect(repo.resolve('widget').title).toBe('Widget Kit'); // unambiguous slug
    expect(() => repo.resolve('does-not-exist')).toThrow();
  });
});
