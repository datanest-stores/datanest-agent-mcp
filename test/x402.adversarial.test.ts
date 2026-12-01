// x402 adversarial suite (hardening plan 2026-10-07 §3a: X4, X8, X11, X15, X20).
// Hermetic: globalThis.fetch is a programmable per-URL fake JSON-RPC; R2 is an
// in-memory map. Each test reproduces a pre-fix weakness (RED on c56847e8) and
// pins the hardened behaviour (GREEN).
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
const TX = '0x' + 'ab'.repeat(32);
const AMOUNT = 29_000_000n;
const PRIMARY = 'https://primary.example';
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
    X402_RPC_URL_FALLBACK: 'https://fallback-1.example,https://fallback-2.example',
    X402_RPC_URL_VERIFY: VERIFIER,
    X402_MIN_CONFIRMATIONS: '5',
    PUBLIC_BASE_URL: 'https://datanest-stores.com',
    ...o,
  };
}

interface ChainView {
  chainId?: string;
  receipt?: unknown; // null = not found
  latest?: number;
  safe?: number;
  blockTs?: number; // timestamp of the tx block
  down?: boolean; // HTTP 503 for everything
}

function receipt(to = PAYTO, value = AMOUNT, block = 100) {
  return {
    status: '0x1',
    blockNumber: hex(block),
    logs: [{ address: USDC, topics: [TOPIC, pad(PAYER), pad(to)], data: '0x' + value.toString(16).padStart(64, '0'), removed: false }],
  };
}

const HONEST: ChainView = { chainId: '0x2105', receipt: receipt(), latest: 120, safe: 110, blockTs: NOW_S - 60 };

/** Per-URL-prefix fake chain; unknown URLs are honest. Records calls. */
function fakeNet(views: Record<string, ChainView>) {
  const calls: Array<{ url: string; method: string }> = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : String(input);
    const body = JSON.parse((init?.body as string) ?? '{}');
    calls.push({ url, method: body.method });
    const key = Object.keys(views).find((k) => url.startsWith(k));
    const v: ChainView = { ...HONEST, ...(key !== undefined ? views[key] : {}) };
    if (v.down) return new Response('unavailable', { status: 503 });
    let result: unknown;
    switch (body.method) {
      case 'eth_chainId':
        result = v.chainId;
        break;
      case 'eth_getTransactionReceipt':
        // Honest-node fidelity (R-04): receipts carry the queried tx hash + their block hash.
        result = v.receipt && typeof v.receipt === 'object'
          ? { transactionHash: body.params?.[0], blockHash: '0x' + '22'.repeat(32), ...(v.receipt as object) }
          : v.receipt;
        break;
      case 'eth_blockNumber':
        result = hex(v.latest!);
        break;
      case 'eth_getBlockByNumber': {
        const tag = body.params?.[0];
        if (tag === 'safe' || tag === 'finalized') result = { number: hex(v.safe!), timestamp: hex(NOW_S), hash: '0x' + '11'.repeat(32) };
        else result = { number: tag, timestamp: hex(v.blockTs!), hash: '0x' + '22'.repeat(32) };
        break;
      }
      default:
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'nope' } }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  });
  return { spy, calls };
}

afterEach(() => vi.restoreAllMocks());

describe('X11 RPC trust: a second independent provider is mandatory and fails closed', () => {
  it('mainnet config always has a verifier distinct from the primary, even when unset', () => {
    const cfg = x402Config(env({ X402_RPC_URL_VERIFY: undefined }));
    expect(cfg).not.toBeNull();
    expect(cfg!.verifyUrl).not.toBe('');
    expect(new URL(cfg!.verifyUrl).host).not.toBe(new URL(cfg!.rpcUrl).host);
  });

  it('a verifier on the same host as the primary is rejected (not independent)', () => {
    expect(x402Config(env({ X402_RPC_URL_VERIFY: PRIMARY + '/other' }))).toBeNull();
  });

  it('the verifier is never also used as a primary fallback', () => {
    const cfg = x402Config(env({ X402_RPC_URL_FALLBACK: `https://fallback-1.example,${VERIFIER}` }))!;
    expect(cfg.rpcFallbackUrls.some((u) => u.startsWith(VERIFIER))).toBe(false);
  });

  it('forged receipt from a public fallback (primary down) is NOT accepted when the verifier has no such tx', async () => {
    const cfg = x402Config(env({ X402_RPC_URL_VERIFY: undefined, X402_RPC_URL: PRIMARY, X402_RPC_URL_FALLBACK: 'https://evil-fallback.example' }))!;
    fakeNet({
      [PRIMARY]: { down: true },
      'https://evil-fallback.example': { receipt: receipt() },
      // every other host (incl. the default verifier) sees no such transaction
      '': { receipt: null },
    });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC).catch((e) => ({ ok: false, status: 'error', e }));
    expect(r.ok).toBe(false);
  });

  it('verifier unavailable -> fails closed (502 upstream), never paid', async () => {
    const cfg = x402Config(env())!;
    fakeNet({ [VERIFIER]: { down: true } });
    await expect(verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC)).rejects.toMatchObject({ status: 502 });
  });

  it('verifier pool: first verifier rate-limited (Worker egress 429) -> next independent verifier is used', async () => {
    const cfg = x402Config(env({ X402_RPC_URL_VERIFY: `${VERIFIER},https://verifier-2.example` }))!;
    expect(cfg.verifyUrls.length).toBe(2);
    fakeNet({ [VERIFIER]: { down: true } });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.status).toBe('paid');
  });

  it('verifier pool: ALL verifiers down -> fails closed', async () => {
    const cfg = x402Config(env({ X402_RPC_URL_VERIFY: `${VERIFIER},https://verifier-2.example` }))!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeNet({ [VERIFIER]: { down: true }, 'https://verifier-2.example': { down: true } });
    await expect(verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC)).rejects.toMatchObject({ status: 502 });
  });

  it('verifier pool: any entry sharing the primary host disables x402', () => {
    expect(x402Config(env({ X402_RPC_URL_VERIFY: `${VERIFIER},${PRIMARY}/x` }))).toBeNull();
  });

  it('default mainnet verifiers are Worker-reachable providers, not the 429/403 ones', () => {
    const cfg = x402Config(env({ X402_RPC_URL_VERIFY: undefined }))!;
    for (const u of cfg.verifyUrls) expect(u).not.toMatch(/publicnode|mainnet\.base\.org|drpc|meowrpc|1rpc/);
  });

  it('verifier disagreement emits a structured x402.rpc_disagreement alert', async () => {
    const cfg = x402Config(env())!;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeNet({ [VERIFIER]: { receipt: receipt(PAYTO, AMOUNT - 1n) } });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.ok).toBe(false);
    expect(err.mock.calls.map((c) => JSON.parse(String(c[0])).event)).toContain('x402.rpc_disagreement');
  });
});

describe('X4 chain id', () => {
  it('primary on the wrong chain (Ethereum 0x1) fails closed with an alert', async () => {
    const cfg = x402Config(env())!;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeNet({ [PRIMARY]: { chainId: '0x1' } });
    await expect(verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC)).rejects.toMatchObject({ status: 502 });
    expect(err.mock.calls.map((c) => JSON.parse(String(c[0])).event)).toContain('x402.chain_id_mismatch');
  });

  it('verifier on the wrong chain fails closed too', async () => {
    const cfg = x402Config(env())!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeNet({ [VERIFIER]: { chainId: '0x14a34' } });
    await expect(verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC)).rejects.toMatchObject({ status: 502 });
  });
});

describe('X8 finality: only safe blocks count', () => {
  it('>= min confirmations on latest but not yet in a safe block -> pending', async () => {
    const cfg = x402Config(env())!;
    fakeNet({ '': { latest: 120, safe: 99 } });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('pending');
  });

  it('confirmations are counted against the LOWER of the two providers heads', async () => {
    const cfg = x402Config(env())!;
    fakeNet({ [PRIMARY]: { latest: 200, safe: 150 }, [VERIFIER]: { latest: 102, safe: 101 } });
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.status).toBe('pending');
    expect(r.confirmations).toBe(3);
  });

  it('safe + deep enough on both providers -> paid', async () => {
    const cfg = x402Config(env())!;
    fakeNet({});
    const r = await verifyTransfer(cfg, TX, AMOUNT.toString(), PAYTO, USDC);
    expect(r.ok).toBe(true);
    expect(r.status).toBe('paid');
  });
});

// ---------------------------------------------------------------- X15 expiry by block time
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

function expiredOrder(expiresAgoSec: number) {
  const orderId = 'c'.repeat(32);
  const payTo = deriveOrderAddress(MASTER_PUB.toLowerCase(), orderId, 'store-a:widget', 'eip155:8453');
  const order = {
    order_id: orderId,
    product_id: 'store-a:widget',
    store: 'store-a',
    slug: 'widget',
    price_usd: 29,
    amount_atomic: AMOUNT.toString(),
    asset: USDC,
    network: 'eip155:8453',
    pay_to: payTo,
    status: 'pending',
    created_at: new Date((NOW_S - expiresAgoSec - 900) * 1000).toISOString(),
    expires_at: new Date((NOW_S - expiresAgoSec) * 1000).toISOString(),
  };
  return { orderId, payTo, order };
}

async function callVerify(orderId: string, products: Env['PRODUCTS'], kv?: unknown) {
  const req = new Request('https://x/api/x402/products/store-a:widget', {
    headers: { 'PAYMENT-SIGNATURE': TX, 'X402-Order-Id': orderId },
  });
  return handleX402Request(req, env({ PRODUCTS: products, ...(kv ? { RATE_LIMIT: kv } : {}) } as Partial<Env>), new URL(req.url));
}

describe('X15 expiry is judged by the tx block time, not verify time', () => {
  it('paid inside the window but verified after expiry -> delivered', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const { orderId, payTo, order } = expiredOrder(300);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(order) });
    fakeNet({ '': { receipt: receipt(payTo), blockTs: NOW_S - 400 } });
    const res = await callVerify(orderId, r2);
    expect(res!.status).toBe(200);
  });

  it('paid AFTER expiry -> 410 paid_after_expiry + x402.paid_after_expiry alert', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { orderId, payTo, order } = expiredOrder(300);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(order) });
    fakeNet({ '': { receipt: receipt(payTo), blockTs: NOW_S - 100 } });
    const res = await callVerify(orderId, r2);
    expect(res!.status).toBe(410);
    expect(((await res!.json()) as { code: string }).code).toBe('paid_after_expiry');
    expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])).event)).toContain('x402.paid_after_expiry');
  });

  // R-07 (review 2026-11-15) supersedes the old "no RPC call" rule: beyond the
  // grace window a proof is still verified (tightly rate-limited) so a buyer whose
  // paid-ledger write failed is not stranded — but anything that is not a valid
  // in-window payment to THIS order's address is still 410.
  it('far past expiry (beyond the grace window), no valid payment -> 410', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const { orderId, order } = expiredOrder(3 * 86_400);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(order) });
    fakeNet({}); // honest chain, but the receipt pays PAYTO, not the order's derived address
    const res = await callVerify(orderId, r2);
    expect(res!.status).toBe(410);
    expect(((await res!.json()) as { code: string }).code).toBe('order_expired');
  });

  it('far past expiry with a malformed proof -> 410 with NO RPC call', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const { orderId, order } = expiredOrder(3 * 86_400);
    const { r2 } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(order) });
    const { calls } = fakeNet({});
    const req = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': 'garbage', 'X402-Order-Id': orderId, 'cf-connecting-ip': '203.0.113.250' },
    });
    const res = await handleX402Request(req, env({ PRODUCTS: r2 }), new URL(req.url));
    expect(res!.status).toBe(410);
    expect(calls.length).toBe(0);
  });
});

describe('X20 paid-order write failure is alerted, delivery still happens', () => {
  it('logs x402.order_paid_write_failed', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { orderId, payTo, order } = expiredOrder(-600); // not expired
    const { r2, store } = memR2({ 'store-a/widget.zip': 'zip', [`x402-orders/${orderId}.json`]: JSON.stringify(order) });
    (r2 as unknown as { put: unknown }).put = async () => {
      throw new Error('R2 down');
    };
    fakeNet({ '': { receipt: receipt(payTo) } });
    const res = await callVerify(orderId, r2);
    expect(res!.status).toBe(200);
    expect(store.size).toBeGreaterThan(0);
    expect(err.mock.calls.map((c) => JSON.parse(String(c[0])).event)).toContain('x402.order_paid_write_failed');
  });
});
