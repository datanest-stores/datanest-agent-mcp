import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleApiRequest } from '../src/api/rest.js';
import type { Env } from '../src/types.js';

// NOTE: the REST layer uses the REAL bundled catalog (data/catalog.json), so
// these tests assert behaviour that holds regardless of catalogue contents.

const env: Env = {
  STRIPE_SECRET_KEY: 'test-stripe-key',
  PUBLIC_BASE_URL: 'https://datanest-stores.com',
  CHECKOUT_ALLOWED_REDIRECT_HOSTS: 'datanest-stores.com',
};

afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  const url = new URL(`https://datanest-stores.com${path}`);
  const req = new Request(url.toString(), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleApiRequest(req, env, url);
  if (!res) throw new Error('route not handled');
  return res;
}

describe('agent REST API', () => {
  it('GET /products returns a paginated card list', async () => {
    const res = await call('GET', '/api/agent/v1/products?page_size=5');
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.results.length).toBeLessThanOrEqual(5);
    expect(data).toHaveProperty('total');
  });

  it('GET /search filters by query', async () => {
    const res = await call('GET', '/api/agent/v1/search?q=pipeline&page_size=3');
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(Array.isArray(data.results)).toBe(true);
  });

  it('GET /products/:id returns details or 404', async () => {
    const notFound = await call('GET', '/api/agent/v1/products/definitely-not-real-xyz');
    expect(notFound.status).toBe(404);
  });

  it('POST /checkout-links REJECTS a client-supplied price (tampering)', async () => {
    const res = await call('POST', '/api/agent/v1/checkout-links', {
      product_id: 'ai-ml-starter:mlflow-starter-kit',
      price: 1,
    });
    expect(res.status).toBe(400);
    const data = (await res.json()) as any;
    expect(data.error.code).toBe('bad_request');
    expect(data.error.message).toMatch(/price/i);
  });

  it('POST /checkout-links REJECTS a client-supplied stripe_price_id', async () => {
    const res = await call('POST', '/api/agent/v1/checkout-links', {
      product_id: 'ai-ml-starter:mlflow-starter-kit',
      stripe_price_id: 'price_attacker',
    });
    expect(res.status).toBe(400);
  });

  it('POST /checkout-links requires product_id', async () => {
    const res = await call('POST', '/api/agent/v1/checkout-links', {});
    expect(res.status).toBe(400);
  });

  it('does NOT expose a purchase-access route over plain HTTP', async () => {
    const res = await call('GET', '/api/agent/v1/purchase-access?session_id=cs_live_x');
    expect(res.status).toBe(404);
  });
});
