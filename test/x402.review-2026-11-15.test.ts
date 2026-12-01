// Board M11 #2 — adversarial review 2026-11-15
// (findings/security/x402-adversarial-review-2026-11-15.md).
//
// Every case here is written with `it(...)`: it asserts the SECURE behaviour,
// which the current code does NOT have, so the inner assertion fails and vitest
// reports the case as passing (CI stays green while the issue is open). When a fix
// lands the inner assertion starts passing and vitest flags the case RED — at that
// point flip `it.fails` -> `it` so it becomes a permanent regression guard.
// Hermetic: fetch is a per-URL fake JSON-RPC, R2 is an in-memory map.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleX402Request } from '../src/api/x402.js';
import { catalog } from '../src/service/catalog.js';
import { x402Config, verifyTransfer, deriveOrderAddress } from '../src/service/x402.js';
import type { Env } from '../src/types.js';
import { FIXTURES } from './fixtures.js';

const TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYTO = '0x00000000000000000000000000000000000000a1';
const PAYER = '0x00000000000000000000000000000000000000b2';
const MASTER_PUB = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const TX = '0x' + 'cd'.repeat(32);
const AMOUNT = 29_000_000n;
const PRIMARY = 'https://primary.example';
const FALLBACK = 'https://fallback-1.example';
const VERIFIER = 'https://verifier.example';
const NOW_S = Math.floor(Date.now() / 1000);

const pad = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
const hex = (n: number | bigint) => '0x' + BigInt(n).toString(16);

function env(o: Partial<Env> = {}): Env {
  return {
    X402_ENABLED: 'true',
    X402_PAYTO: PAYTO,
    X402_MASTER_PUB: MASTER_PUB,
    X402_NETWORK: 'eip155:8453',
    X402_RPC_URL: PRIMARY,
    X402_RPC_URL_FALLBACK: FALLBACK,
    X402_RPC_URL_VERIFY: VERIFIER,
    X402_MIN_CONFIRMATIONS: '5',
    PUBLIC_BASE_URL: 'https://datanest-stores.com',
    ...o,
  };
}

function receipt(to = PAYTO, value = AMOUNT, block = 100) {
  return {
    status: '0x1',
    blockNumber: hex(block),
    logs: [{ address: USDC, topics: [TOPIC, pad(PAYER), pad(to)], data: '0x' + value.toString(16).padStart(64, '0'), removed: false }],
  };
}

type Handler = (method: string, params: unknown[]) => { result?: unknown; http?: number };

/** Honest Base node: chain 0x2105, tx in block 100, head 120, safe 110. */
const honest =
  (rcpt: unknown = receipt(), chainId = '0x2105'): Handler =>
  (method, params) => {
    switch (method) {
      case 'eth_chainId':
        return { result: chainId };
      case 'eth_getTransactionReceipt':
        // Honest-node fidelity (R-04): receipts carry the queried tx hash + block hash.
        return { result: rcpt && typeof rcpt === 'object' ? { transactionHash: params[0], blockHash: '0x' + '22'.repeat(32), ...(rcpt as object) } : rcpt };
      case 'eth_blockNumber':
        return { result: hex(120) };
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        if (tag === 'safe' || tag === 'finalized') return { result: { number: hex(110), timestamp: hex(NOW_S), hash: '0x' + '11'.repeat(32) } };
        return { result: { number: tag, timestamp: hex(NOW_S - 60), hash: '0x' + '22'.repeat(32) } };
      }
    }
    return { http: 500 };
  };

function fakeNet(byPrefix: Record<string, Handler>) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : String(input);
    const body = JSON.parse((init?.body as string) ?? '{}');
    calls.push({ url, method: body.method });
    const key = Object.keys(byPrefix).find((k) => url.startsWith(k));
    const h = key !== undefined ? byPrefix[key]! : honest();
    const out = h(body.method, body.params ?? []);
    if (out.http) return new Response('err', { status: out.http });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: out.result }), { status: 200 });
  });
  return calls;
}

function memR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    r2: {
      async put(key: string, value: string) {
        store.set(key, value);
      },
      async get(key: string) {
        if (!store.has(key)) return null;
        const s = store.get(key)!;
        return {
          body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(s)); c.close(); } }),
          size: s.length,
          httpMetadata: {},
          text: async () => s,
        };
      },
      async head(key: string) {
        return store.has(key) ? { key } : null;
      },
    } as unknown as Env['PRODUCTS'],
  };
}

function order(status: 'pending' | 'paid', expiresAgoSec: number) {
  const orderId = 'e'.repeat(32);
  const payTo = deriveOrderAddress(MASTER_PUB, orderId, 'store-a:widget', 'eip155:8453');
  return {
    orderId,
    payTo,
    order: {
      order_id: orderId,
      product_id: 'store-a:widget',
      store: 'store-a',
      slug: 'widget',
      price_usd: 29,
      amount_atomic: AMOUNT.toString(),
      asset: USDC,
      network: 'eip155:8453',
      pay_to: payTo,
      status,
      ...(status === 'paid' ? { tx_hash: TX, payer: PAYER, confirmations: 11, paid_at: new Date().toISOString() } : {}),
      created_at: new Date((NOW_S - expiresAgoSec - 900) * 1000).toISOString(),
      expires_at: new Date((NOW_S - expiresAgoSec) * 1000).toISOString(),
    },
  };
}

function verifyReq(orderId: string, ip: string) {
  return new Request('https://x/api/x402/products/store-a:widget', {
    headers: { 'PAYMENT-SIGNATURE': TX, 'X402-Order-Id': orderId, 'cf-connecting-ip': ip },
  });
}

afterEach(() => vi.restoreAllMocks());

// -------------------------------------------------------------------- R-03 (MED)
describe('R-03 provider view is stitched from several RPC hosts; chainId is asserted on only one', () => {
  it('a fallback on the WRONG chain (0x1) that serves the receipt must not be trusted', async () => {
    const cfg = x402Config(env())!;
    const calls = fakeNet({
      // primary answers eth_chainId correctly, then rate-limits everything else
      [PRIMARY]: (m) => (m === 'eth_chainId' ? { result: '0x2105' } : { http: 429 }),
      // fallback is an Ethereum-L1 node: never asked for its chainId
      [FALLBACK]: honest(receipt(), '0x1'),
      [VERIFIER]: honest(),
    });
    let ok = false;
    try {
      ok = (await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC)).ok;
    } catch {
      ok = false;
    }
    // Secure behaviour: every host that contributes data to a view had its chainId
    // asserted (or the view is pinned to one host). Today: the fallback's data is
    // used without any eth_chainId call to it, and the verify succeeds.
    const fallbackChainChecked = calls.some((c) => c.url.startsWith(FALLBACK) && c.method === 'eth_chainId');
    expect(fallbackChainChecked || !ok).toBe(true);
  });
});

// -------------------------------------------------------------------- R-05 (LOW)
describe('R-05 config accepts unsafe network/asset/decimals combinations (fail-open defaults)', () => {
  it('an unsupported network (eip155:1) must disable x402, not default to the Base USDC address', () => {
    expect(x402Config(env({ X402_NETWORK: 'eip155:1' }))).toBeNull();
  });
  it('X402_ASSET must be a 0x40-hex address (spoofed/garbage asset rejected)', () => {
    expect(x402Config(env({ X402_ASSET: 'not-an-address' }))).toBeNull();
  });
  it('canonical Circle USDC with X402_ASSET_DECIMALS=18 must be rejected (10^12 price error)', () => {
    expect(x402Config(env({ X402_ASSET_DECIMALS: '18' }))).toBeNull();
  });
});

// -------------------------------------------------------------------- R-06 (LOW)
describe('R-06 paid re-download bypasses the x402 rate limiter (bearer link, unlimited egress)', () => {
  it('more than LIMITS.x402 (30/min) re-downloads from one IP are throttled', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const { orderId, order: o } = order('paid', -600);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(o) });
    fakeNet({});
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) {
      const req = verifyReq(orderId, '198.51.100.77');
      const res = await handleX402Request(req, env({ PRODUCTS: r2 }), new URL(req.url));
      statuses.push(res!.status);
    }
    expect(statuses).toContain(429);
  });
});

// -------------------------------------------------------------------- R-07 (LOW)
describe('R-07 paid-ledger write failure + expiry grace strands a paying buyer', () => {
  it('a valid paid tx (mined in-window) still re-delivers after the 24h grace when the paid write had failed', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    // Ledger still says pending (X20 write failure), order expired 3 days ago,
    // but the tx was mined well before expiry.
    const { orderId, payTo, order: o } = order('pending', 3 * 86_400);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(o) });
    const rcpt = receipt(payTo);
    fakeNet({
      '': (m, p) =>
        m === 'eth_getBlockByNumber' && p[0] !== 'safe' && p[0] !== 'finalized'
          ? { result: { number: p[0], timestamp: hex(NOW_S - 3 * 86_400 - 600), hash: '0x' + '22'.repeat(32) } }
          : honest(rcpt)(m, p),
    });
    const req = verifyReq(orderId, '198.51.100.78');
    const res = await handleX402Request(req, env({ PRODUCTS: r2 }), new URL(req.url));
    expect(res!.status).toBe(200);
  });
});

// ------------------------------------------------------- additional fix guards
describe('R-03 fix: each provider view is pinned to one host', () => {
  it('a mid-view failure restarts the WHOLE view on the next host (chainId re-asserted there)', async () => {
    const cfg = x402Config(env())!;
    const calls = fakeNet({
      [PRIMARY]: (m) => (m === 'eth_chainId' ? { result: '0x2105' } : { http: 429 }),
      [FALLBACK]: honest(),
      [VERIFIER]: honest(),
    });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.ok).toBe(true);
    const fb = calls.filter((c) => c.url.startsWith(FALLBACK)).map((c) => c.method);
    expect(fb[0]).toBe('eth_chainId');
    expect(fb).toContain('eth_getTransactionReceipt');
    // the primary contributed nothing beyond its chainId + the failed receipt read
    expect(calls.filter((c) => c.url.startsWith(PRIMARY) && c.method !== 'eth_chainId' && c.method !== 'eth_getTransactionReceipt')).toHaveLength(0);
  });
});

describe('R-04 fix: receipt must be bound to the tx hash and the block hash', () => {
  it('receipt with a different transactionHash fails closed', async () => {
    const cfg = x402Config(env())!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeNet({ [VERIFIER]: honest({ ...receipt(), transactionHash: '0x' + 'ef'.repeat(32) }) });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('failed');
  });
  it('receipt.blockHash != hash of the block at that height (reorg race) fails closed', async () => {
    const cfg = x402Config(env())!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeNet({ [PRIMARY]: honest({ ...receipt(), blockHash: '0x' + '33'.repeat(32) }) });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('failed');
  });
  it('honest bound receipts on both sides still verify', async () => {
    const cfg = x402Config(env())!;
    fakeNet({ [PRIMARY]: honest(), [VERIFIER]: honest() });
    expect((await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC)).ok).toBe(true);
  });
});

describe('R-05 fix: strict config', () => {
  it('canonical checksummed USDC + decimals 6 is accepted', () => {
    const c = x402Config(env({ X402_ASSET: USDC, X402_ASSET_DECIMALS: '6' }))!;
    expect(c.asset).toBe(USDC);
    expect(c.decimals).toBe(6);
    expect(c.chainIdHex).toBe('0x2105');
  });
  it('a lowercase (non-checksummed) address is rejected', () => {
    expect(x402Config(env({ X402_ASSET: USDC.toLowerCase() }))).toBeNull();
  });
  it('Sepolia USDC on mainnet (wrong network asset) is rejected without override', () => {
    expect(x402Config(env({ X402_ASSET: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }))).toBeNull();
  });
  it('X402_ASSET_DECIMALS=2 for USDC is rejected (1/10000 price)', () => {
    expect(x402Config(env({ X402_ASSET_DECIMALS: '2' }))).toBeNull();
  });
  it('explicit override allows another checksummed token only with explicit decimals', () => {
    const other = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
    expect(x402Config(env({ X402_ASSET: other, X402_ASSET_OVERRIDE: 'true' }))).toBeNull();
    expect(x402Config(env({ X402_ASSET: other, X402_ASSET_OVERRIDE: 'true', X402_ASSET_DECIMALS: '6' }))?.asset).toBe(other);
  });
  it('Sepolia defaults to Sepolia USDC + chain 0x14a34', () => {
    const c = x402Config(env({ X402_NETWORK: 'eip155:84532', X402_RPC_URL: undefined, X402_RPC_URL_FALLBACK: undefined, X402_RPC_URL_VERIFY: undefined }))!;
    expect(c.asset).toBe('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
    expect(c.chainIdHex).toBe('0x14a34');
  });
});

describe('R-06 fix: per-order re-download cap + window', () => {
  it('after X402_MAX_REDOWNLOADS the order returns 410 redownload_limit', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const { orderId, order: o } = order('paid', -600);
    const { r2, store } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(o) });
    fakeNet({});
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const req = verifyReq(orderId, `198.51.100.${100 + i}`); // distinct IPs: isolate the cap from the rate limit
      statuses.push((await handleX402Request(req, env({ PRODUCTS: r2 }), new URL(req.url)))!.status);
    }
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses[5]).toBe(410);
    expect(JSON.parse(store.get(`x402-orders/${orderId}.json`)!).redownloads).toBe(5);
  });
  it('re-download older than 30 days after payment -> 410 redownload_expired', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const { orderId, order: o } = order('paid', -600);
    const old = { ...o, paid_at: new Date(Date.now() - 31 * 86_400_000).toISOString() };
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(old) });
    fakeNet({});
    const req = verifyReq(orderId, '198.51.100.200');
    const res = await handleX402Request(req, env({ PRODUCTS: r2 }), new URL(req.url));
    expect(res!.status).toBe(410);
    expect(((await res!.json()) as { code: string }).code).toBe('redownload_expired');
  });
});

describe('R-07 fix: late re-verify still refuses txs mined after expiry', () => {
  it('beyond grace, tx mined AFTER expires_at -> 410 (no delivery)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { orderId, payTo, order: o } = order('pending', 3 * 86_400);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(o) });
    fakeNet({ '': honest(receipt(payTo)) }); // block ts = now-60, i.e. ~3 days after expiry
    const req = verifyReq(orderId, '198.51.100.201');
    const res = await handleX402Request(req, env({ PRODUCTS: r2 }), new URL(req.url));
    expect(res!.status).toBe(410);
  });
});
