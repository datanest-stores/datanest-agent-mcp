import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleR2Download, handleFulfillmentStatus } from '../src/service/r2download.js';
import type { Env } from '../src/types.js';

afterEach(() => vi.restoreAllMocks());

function fakeBucket(present: Record<string, string>): any {
  const store: Record<string, string> = { ...present };
  return {
    async get(key: string) {
      if (!(key in store)) return null;
      const bytes = new TextEncoder().encode(store[key]);
      return { body: bytes, size: bytes.byteLength };
    },
    async put(key: string, value: string) {
      store[key] = typeof value === 'string' ? value : '';
      return { key };
    },
    async head(key: string) {
      return key in store ? { key } : null;
    },
    _store: store,
  };
}

function stripeSession(obj: Record<string, unknown>, status = 200) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(obj), { status }) as any,
  );
}

const baseEnv = (bucket: any): Env => ({
  STRIPE_SECRET_KEY: 'test-stripe-key',
  PRODUCTS: bucket,
});

async function call(env: Env, session: string): Promise<Response> {
  const url = new URL(`https://datanest-stores.com/api/download?session_id=${session}`);
  return handleR2Download(new Request(url.toString()), env, url);
}

describe('R2 download failover', () => {
  it('rejects a malformed session id', async () => {
    const res = await call(baseEnv(fakeBucket({})), 'not-a-session');
    expect(res.status).toBe(400);
  });

  it('rejects an unpaid session', async () => {
    stripeSession({ payment_status: 'unpaid', status: 'open', metadata: { product_slug: 'x', niche_key: 'y' } });
    const res = await call(baseEnv(fakeBucket({})), 'cs_live_abc123');
    expect(res.status).toBe(402);
  });

  it('serves the store-scoped zip for a paid session (from session metadata)', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: { product_slug: 'pro-bundle', niche_key: 'coverage-vault' },
    });
    const bucket = fakeBucket({
      'coverage-vault/pro-bundle.zip': 'COVERAGE',
      'web-templates/pro-bundle.zip': 'WEBTEMPLATES',
    });
    const res = await call(baseEnv(bucket), 'cs_live_abc123');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('pro-bundle.zip');
    expect(await res.text()).toBe('COVERAGE'); // NOT the colliding web-templates one
  });

  it('applies the data-pipeline -> data-engineering remap', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: { product_slug: 'spark-etl-framework', niche_key: 'data-pipeline' },
    });
    const bucket = fakeBucket({ 'data-engineering/spark-etl-framework.zip': 'DE' });
    const res = await call(baseEnv(bucket), 'cs_live_abc123');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('DE');
  });

  it('falls back to line-item product metadata when session metadata is empty', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: {},
      line_items: { data: [{ price: { product: { metadata: { slug: 'agent-eval-harness', store: 'ai-llm-toolkit' } } } }] },
    });
    const bucket = fakeBucket({ 'ai-llm-toolkit/agent-eval-harness.zip': 'AILLM' });
    const res = await call(baseEnv(bucket), 'cs_live_abc123');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('AILLM');
  });

  it('404s a paid cross-empire session with no product identity (e.g. precisioncalc)', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: { app: 'precisioncalc', plan: 'starter' },
      line_items: { data: [] },
    });
    const res = await call(baseEnv(fakeBucket({})), 'cs_live_abc123');
    expect(res.status).toBe(404);
  });

  it('404s when the resolved object is absent from R2', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: { product_slug: 'ghost', niche_key: 'nowhere' },
    });
    const res = await call(baseEnv(fakeBucket({})), 'cs_live_abc123');
    expect(res.status).toBe(404);
  });

  it('answers an OPTIONS preflight for the storefront origin', async () => {
    const url = new URL('https://datanest-stores.com/api/download?session_id=cs_live_x');
    const res = await handleR2Download(
      new Request(url.toString(), { method: 'OPTIONS', headers: { origin: 'https://datanest-stores.com' } }),
      baseEnv(fakeBucket({})),
      url,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://datanest-stores.com');
    expect(res.headers.get('access-control-allow-methods')).toContain('GET');
  });

  it('does not echo a non-allowlisted Origin', async () => {
    const url = new URL('https://datanest-stores.com/api/download?session_id=cs_live_x');
    const res = await handleR2Download(
      new Request(url.toString(), { method: 'OPTIONS', headers: { origin: 'https://evil.example.com' } }),
      baseEnv(fakeBucket({})),
      url,
    );
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('writes a durable fulfillment marker after serving from R2', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      amount_total: 4900,
      customer_details: { email: 'buyer@example.com' },
      metadata: { product_slug: 'pro-bundle', niche_key: 'coverage-vault' },
    });
    const bucket = fakeBucket({ 'coverage-vault/pro-bundle.zip': 'COVERAGE' });
    const res = await call(baseEnv(bucket), 'cs_live_marker1');
    expect(res.status).toBe(200);
    const marker = bucket._store['fulfillments/cs_live_marker1.json'];
    expect(marker).toBeDefined();
    const parsed = JSON.parse(marker);
    expect(parsed).toMatchObject({
      session_id: 'cs_live_marker1',
      store: 'coverage-vault',
      slug: 'pro-bundle',
      source: 'r2-failover',
    });
  });

  it('stores only a SHA-256 hash of the email, never plaintext PII (finding #5)', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      customer_details: { email: 'buyer@example.com' },
      metadata: { product_slug: 'pro-bundle', niche_key: 'coverage-vault' },
    });
    const bucket = fakeBucket({ 'coverage-vault/pro-bundle.zip': 'COVERAGE' });
    const res = await call(baseEnv(bucket), 'cs_live_marker2');
    expect(res.status).toBe(200);
    const parsed = JSON.parse(bucket._store['fulfillments/cs_live_marker2.json']);
    expect(parsed.email).toBeUndefined(); // no plaintext email
    expect(parsed.email_sha256).toMatch(/^[0-9a-f]{64}$/); // 32-byte SHA-256 hex
    expect(parsed.email_sha256).not.toContain('buyer@example.com');
  });

  it('writes the marker to the private fulfillment bucket when bound', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: { product_slug: 'pro-bundle', niche_key: 'coverage-vault' },
    });
    const zipBucket = fakeBucket({ 'coverage-vault/pro-bundle.zip': 'COVERAGE' });
    const privateBucket = fakeBucket({});
    const env = { ...baseEnv(zipBucket), X402_FULFILLMENTS_R2: privateBucket };
    const res = await call(env, 'cs_live_marker3');
    expect(res.status).toBe(200);
    // marker is in the PRIVATE bucket, not the shared zip bucket
    expect(privateBucket._store['fulfillments/cs_live_marker3.json']).toBeDefined();
    expect(zipBucket._store['fulfillments/cs_live_marker3.json']).toBeUndefined();
  });

  it('still delivers when the marker write fails (best-effort)', async () => {
    stripeSession({
      payment_status: 'paid',
      status: 'complete',
      metadata: { product_slug: 'pro-bundle', niche_key: 'coverage-vault' },
    });
    const bucket = fakeBucket({ 'coverage-vault/pro-bundle.zip': 'COVERAGE' });
    bucket.put = async () => { throw new Error('R2 write failed'); };
    const res = await call(baseEnv(bucket), 'cs_live_abc123');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('COVERAGE');
  });
});

async function fulfilled(env: Env, session: string): Promise<Response> {
  const url = new URL(`https://datanest-stores.com/api/fulfilled?session_id=${session}`);
  return handleFulfillmentStatus(new Request(url.toString()), env, url);
}

describe('R2 fulfillment status probe', () => {
  it('rejects a malformed session id', async () => {
    const res = await fulfilled(baseEnv(fakeBucket({})), 'not-a-session');
    expect(res.status).toBe(400);
  });

  it('reports fulfilled=false when no marker exists', async () => {
    const res = await fulfilled(baseEnv(fakeBucket({})), 'cs_live_none');
    expect(res.status).toBe(200);
    expect((await res.json() as any).fulfilled).toBe(false);
  });

  it('reports fulfilled=true once a marker has been written', async () => {
    const bucket = fakeBucket({ 'fulfillments/cs_live_done.json': '{"source":"r2-failover"}' });
    const res = await fulfilled(baseEnv(bucket), 'cs_live_done');
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.fulfilled).toBe(true);
    expect(body.source).toBe('r2-failover');
  });
});
