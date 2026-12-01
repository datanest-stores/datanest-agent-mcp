import { describe, it, expect } from 'vitest';
import { CatalogRepository } from '../src/service/catalog.js';
import { getAcpAdapter, DisabledAcpAdapter, toAcpFeedItem } from '../src/acp/adapter.js';
import { FIXTURES } from './fixtures.js';

const repo = new CatalogRepository(FIXTURES);

describe('ACP adapter (interface contract)', () => {
  it('defaults to the disabled adapter when ACP is not configured', () => {
    expect(getAcpAdapter({}).enabled).toBe(false);
    expect(getAcpAdapter({ ACP_ENABLED: 'true' }).enabled).toBe(false); // no key
    expect(getAcpAdapter({ ACP_ENABLED: 'false', STRIPE_SECRET_KEY: 'sk' }).enabled).toBe(false);
  });

  it('refuses delegated payment (no autonomous charging)', async () => {
    const adapter = new DisabledAcpAdapter();
    await expect(
      adapter.completeDelegatedPayment(),
    ).rejects.toThrow(/ACP_NOT_CONFIGURED/);
  });

  it('projects a safe ACP feed item (no secrets)', () => {
    const item = toAcpFeedItem(FIXTURES[0]!);
    expect(item.id).toBe('store-a:widget');
    expect(item.availability).toBe('in_stock');
    expect(JSON.stringify(item)).not.toContain('price_verified123'); // no stripe id
  });

  it('marks unsellable products out_of_stock in the feed', () => {
    const vault = FIXTURES.find((p) => p.product_id === 'crypto-store:vault')!;
    expect(toAcpFeedItem(vault).availability).toBe('out_of_stock');
  });

  it('buildFeed works off the shared catalogue', () => {
    const feed = new DisabledAcpAdapter().buildFeed(repo);
    expect(feed.length).toBeGreaterThan(0);
  });
});
