import { describe, expect, it } from 'vitest';
import { CatalogRepository } from '../src/service/catalog.js';
import { AgentError } from '../src/service/errors.js';
import { FIXTURES } from './fixtures.js';
import type { CatalogProduct } from '../src/types.js';
import liveCatalog from '../data/catalog.json';

function withCollision(): CatalogProduct[] {
  const original = FIXTURES[0]!;
  const twin: CatalogProduct = {
    ...original,
    product_id: 'store-b:widget',
    sku: 'store-b:widget',
    store: 'store-b',
    store_name: 'Store B',
    title: 'Widget Kit (Store B)',
    product_url: 'https://datanest-stores.com/store-b/#product-widget',
    preview_url: 'https://datanest-stores.com/store-b/preview-widget',
  };
  return [...FIXTURES, twin];
}

describe('CatalogRepository slug disambiguation', () => {
  it('resolves an unambiguous bare slug and a store-scoped product_id', () => {
    const repo = new CatalogRepository(FIXTURES);
    expect(repo.resolve('widget').product_id).toBe('store-a:widget');
    expect(repo.resolve('store-a:widget').title).toBe('Widget Kit');
  });

  it('rejects a bare slug that belongs to more than one store', () => {
    const repo = new CatalogRepository(withCollision());
    expect(repo.resolve('store-a:widget').title).toBe('Widget Kit');
    expect(repo.resolve('store-b:widget').title).toBe('Widget Kit (Store B)');
    try {
      repo.resolve('widget');
      throw new Error('expected resolve("widget") to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AgentError);
      const e = err as AgentError;
      expect(e.message).toMatch(/Ambiguous slug "widget"/);
      expect(e.details).toEqual(
        expect.objectContaining({
          candidates: expect.arrayContaining(['store-a:widget', 'store-b:widget']),
        }),
      );
    }
  });
});

describe('bundled catalogue identities', () => {
  const products = (liveCatalog as unknown as { products: CatalogProduct[] }).products;
  const repo = new CatalogRepository(products);

  it('has unique product_id values', () => {
    const ids = products.map((p) => p.product_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('requires store:slug for every slug that appears in more than one store', () => {
    const bySlug = new Map<string, string[]>();
    for (const p of products) {
      const list = bySlug.get(p.slug) ?? [];
      list.push(p.product_id);
      bySlug.set(p.slug, list);
    }
    const collisions = [...bySlug.entries()].filter(([, ids]) => ids.length > 1);
    // Store-scoped slugs may legally collide; a bare slug must never silently
    // pick the first store. product_id ("store:slug") stays the unique key.
    for (const [slug, ids] of collisions) {
      try {
        repo.resolve(slug);
        throw new Error(`expected resolve("${slug}") to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(AgentError);
        const e = err as AgentError;
        expect(e.message).toMatch(new RegExp(`Ambiguous slug "${slug}"`));
        expect((e.details as { candidates: string[] }).candidates.sort()).toEqual([...ids].sort());
      }
      for (const id of ids) {
        expect(repo.resolve(id).product_id).toBe(id);
      }
    }
  });
});
