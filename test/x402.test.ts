import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleX402Request } from '../src/api/x402.js';
import { catalog } from '../src/service/catalog.js';
import {
  x402Config,
  buildChallenge,
  b64Json,
  decodeTransfer,
  verifyTransfer,
  usdcAtomicAmount,
  deriveOrderAddress,
  generateOrderId,
} from '../src/service/x402.js';
import type { Env } from '../src/types.js';
import { FIXTURES } from './fixtures.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYTO = '0x00000000000000000000000000000000000000a1';
const PAYER = '0x00000000000000000000000000000000000000b2';
// secp256k1 generator point (compressed) — a valid master public key for tests.
const MASTER_PUB = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

function pad32(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}

// Real ERC-20 Transfer data/topics are always 32-byte (66-char) hex words.
const AMOUNT = 29000000n;
const AMOUNT_DATA = '0x' + AMOUNT.toString(16).padStart(64, '0');
const ONE_DATA = '0x' + '1'.padStart(64, '0');
const OVER_DATA = '0x' + (AMOUNT + 1n).toString(16).padStart(64, '0');

function env(overrides: Partial<Env> = {}): Env {
  return {
    X402_ENABLED: 'true',
    X402_PAYTO: PAYTO,
    X402_MASTER_PUB: MASTER_PUB,
    X402_NETWORK: 'eip155:8453',
    PUBLIC_BASE_URL: 'https://datanest-stores.com',
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('usdcAtomicAmount', () => {
  it('converts USD to 6-decimal atomic units', () => {
    expect(usdcAtomicAmount(29, 6)).toBe('29000000');
    expect(usdcAtomicAmount(0.01, 6)).toBe('10000');
    expect(usdcAtomicAmount(0, 6)).toBe('0');
  });
});

describe('deriveOrderAddress', () => {
  it('derives a deterministic 40-hex-char address from master pub + order id', () => {
    const a = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:8453');
    expect(a).toMatch(/^0x[0-9a-f]{40}$/);
    const b = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:8453');
    expect(a).toBe(b); // deterministic — merchant can re-derive offline to sweep
  });

  it('derives a DIFFERENT address for a different order id (replay binding)', () => {
    const a = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:8453');
    const b = deriveOrderAddress(MASTER_PUB, 'b'.repeat(32), 'store-a:widget', 'eip155:8453');
    expect(a).not.toBe(b);
  });

  it('derives a DIFFERENT address for a different product id', () => {
    const a = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:8453');
    const b = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:gizmo', 'eip155:8453');
    expect(a).not.toBe(b);
  });

  it('binds the address to the network as well', () => {
    const a = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:8453');
    const b = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:84532');
    expect(a).not.toBe(b);
  });

  it('never derives the master payTo address for a fresh order id', () => {
    const derived = deriveOrderAddress(MASTER_PUB, 'a'.repeat(32), 'store-a:widget', 'eip155:8453');
    expect(derived.toLowerCase()).not.toBe(PAYTO.toLowerCase());
  });
});

describe('generateOrderId', () => {
  it('produces 32-hex-char ids that differ between calls', () => {
    const a = generateOrderId();
    const b = generateOrderId();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('buildChallenge', () => {
  it('emits a v2 challenge with the order amount, derived payTo + secret order id', () => {
    const cfg = x402Config(env())!;
    const payTo = deriveOrderAddress(cfg.masterPub, 'a'.repeat(32), FIXTURES[0]!.product_id, cfg.network);
    const c = buildChallenge(FIXTURES[0]!, cfg, 'https://datanest-stores.com/api/x402/products/store-a:widget', '29000000', payTo, 'abc123');
    expect(c.x402Version).toBe(2);
    expect(c.accepts[0]!.scheme).toBe('exact-transfer');
    expect(c.accepts[0]!.payTo).toBe(payTo);
    expect(c.accepts[0]!.asset).toBe(USDC);
    expect(c.accepts[0]!.amount).toBe('29000000');
    expect(c.extensions.orderId).toBe('abc123');
    expect(c.resource.mimeType).toBe('application/zip');
  });

  it('round-trips through the header base64 encoding', () => {
    const cfg = x402Config(env())!;
    const payTo = deriveOrderAddress(cfg.masterPub, 'a'.repeat(32), FIXTURES[0]!.product_id, cfg.network);
    const c = buildChallenge(FIXTURES[0]!, cfg, 'https://x', '29000000', payTo, 'abc123');
    const decoded = JSON.parse(atob(b64Json(c)));
    expect(decoded.x402Version).toBe(2);
    expect(decoded.accepts[0].amount).toBe('29000000');
    expect(decoded.accepts[0].payTo).toBe(payTo);
    expect(decoded.extensions.orderId).toBe('abc123');
  });
});

describe('decodeTransfer', () => {
  const expected = BigInt(29000000);

  it('matches a USDC Transfer to payTo for the exact amount', () => {
    const receipt = {
      logs: [
        {
          address: USDC,
          topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYTO)],
          data: AMOUNT_DATA,
          removed: false,
        },
      ],
    };
    const r = decodeTransfer(receipt, USDC, PAYTO, expected);
    expect(r.matched).toBe(true);
    expect(r.payer!.toLowerCase()).toBe(PAYER);
    expect(r.value).toBe(expected);
  });

  it('rejects a transfer to a different address', () => {
    const receipt = {
      logs: [
        { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYER)], data: AMOUNT_DATA },
      ],
    };
    expect(decodeTransfer(receipt, USDC, PAYTO, expected).matched).toBe(false);
  });

  it('rejects underpayment (value below the unique amount)', () => {
    const receipt = {
      logs: [
        { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYTO)], data: ONE_DATA },
      ],
    };
    expect(decodeTransfer(receipt, USDC, PAYTO, expected).matched).toBe(false);
  });

  it('rejects overpayment (value above the unique amount)', () => {
    const receipt = {
      logs: [
        { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYTO)], data: OVER_DATA },
      ],
    };
    expect(decodeTransfer(receipt, USDC, PAYTO, expected).matched).toBe(false);
  });

  it('ignores transfers of a different token contract', () => {
    const receipt = {
      logs: [
        { address: '0xdeadbeef', topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYTO)], data: AMOUNT_DATA },
      ],
    };
    expect(decodeTransfer(receipt, USDC, PAYTO, expected).matched).toBe(false);
  });

  it('rejects a malformed data word (not 32 bytes)', () => {
    const receipt = {
      logs: [
        { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYTO)], data: '0x1ba8140' },
      ],
    };
    expect(decodeTransfer(receipt, USDC, PAYTO, expected).matched).toBe(false);
  });

  it('rejects a truncated topic', () => {
    const receipt = {
      logs: [
        { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), '0x1234'], data: AMOUNT_DATA },
      ],
    };
    expect(decodeTransfer(receipt, USDC, PAYTO, expected).matched).toBe(false);
  });
});

// Hardening (2026-10-07): every verify now also asks eth_chainId and the
// finality-tag / tx block. Honest Base defaults for those, overridable per test.
function withChainDefaults(handlers: Record<string, (params: unknown[]) => unknown>) {
  return {
    eth_chainId: () => '0x2105',
    eth_getBlockByNumber: (params: unknown[]) => {
      const tag = params[0];
      if (tag === 'safe' || tag === 'finalized') {
        const head = handlers.eth_blockNumber ? handlers.eth_blockNumber([]) : '0xffff';
        return { number: head, timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16), hash: '0x' + '11'.repeat(32) };
      }
      return { number: tag, timestamp: '0x' + (Math.floor(Date.now() / 1000) - 30).toString(16), hash: '0x' + '22'.repeat(32) };
    },
    ...handlers,
  } as Record<string, (params: unknown[]) => unknown>;
}

// Honest node fidelity (R-04): a real eth_getTransactionReceipt always carries the
// queried transactionHash and the blockHash of its block (fixtures use 0x22.. for
// numbered blocks). Explicit fields in a fixture override these defaults.
function bindReceipt(r: unknown, params: unknown[] | undefined): unknown {
  if (!r || typeof r !== 'object') return r;
  return { transactionHash: params?.[0], blockHash: '0x' + '22'.repeat(32), ...(r as object) };
}

function mockRpc(rawHandlers: Record<string, (params: unknown[]) => unknown>) {
  const handlers = withChainDefaults(rawHandlers);
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const body = JSON.parse((init?.body as string) ?? '{}');
    const method = body.method as string;
    const fn = handlers[method];
    if (!fn) throw new Error('unexpected rpc method: ' + method);
    const out = fn(body.params);
    const result = method === 'eth_getTransactionReceipt' ? bindReceipt(out, body.params) : out;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

function paidReceipt() {
  return {
    status: '0x1',
    blockNumber: '0x10',
    to: USDC,
    logs: [
      { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(PAYTO)], data: AMOUNT_DATA, removed: false },
    ],
  };
}

function okRpc(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function chainDefaultRpc(body: { method?: string; params?: unknown[] }): Response | null {
  if (body.method === 'eth_chainId') return okRpc('0x2105');
  if (body.method === 'eth_getBlockByNumber') {
    const tag = body.params?.[0];
    const now = Math.floor(Date.now() / 1000);
    if (tag === 'safe' || tag === 'finalized') return okRpc({ number: '0x11', timestamp: '0x' + now.toString(16), hash: '0x' + '11'.repeat(32) });
    return okRpc({ number: tag, timestamp: '0x' + (now - 30).toString(16), hash: '0x' + '22'.repeat(32) });
  }
  return null;
}

describe('verifyTransfer', () => {
  // Amount/receipt-matching is orthogonal to confirmation depth (which has its own
  // test below), so pin minConfirmations=1 here and let the mocks use 2 blocks.
  const cfg = x402Config(env({ X402_MIN_CONFIRMATIONS: '1' }))!;
  const tx = '0x' + 'ab'.repeat(32);

  it('accepts a confirmed, exactly-amounted transfer', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => paidReceipt(),
      eth_blockNumber: () => '0x11',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.ok).toBe(true);
    expect(r.status).toBe('paid');
    expect(r.confirmations).toBe(2);
  });

  it('reports pending when the receipt is not found', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => null,
      eth_blockNumber: () => '0x11',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.status).toBe('pending');
    expect(r.ok).toBe(false);
  });

  it('reports failed on a reverted transaction', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => ({ ...paidReceipt(), status: '0x0' }),
      eth_blockNumber: () => '0x11',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.status).toBe('failed');
  });

  it('reports wrong_payment when nothing was paid to the merchant', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => ({ ...paidReceipt(), logs: [] }),
      eth_blockNumber: () => '0x11',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.status).toBe('wrong_payment');
  });

  it('reports pending when confirmations are below the minimum', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => paidReceipt(),
      eth_blockNumber: () => '0x10',
    });
    const strict = x402Config(env({ X402_MIN_CONFIRMATIONS: '2' }))!;
    const r = await verifyTransfer(strict, tx, '29000000', PAYTO, USDC);
    expect(r.status).toBe('pending');
    expect(r.message).toMatch(/1\/2/);
  });

  it('rejects a malformed tx hash without calling RPC', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const r = await verifyTransfer(cfg, 'not-a-hash', '29000000', PAYTO, USDC);
    expect(r.status).toBe('failed');
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports failed when the receipt has no valid block number', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => ({ ...paidReceipt(), blockNumber: undefined }),
      eth_blockNumber: () => '0x11',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.status).toBe('failed');
    expect(r.ok).toBe(false);
  });

  it('reports failed when the RPC returns a malformed latest block', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => paidReceipt(),
      eth_blockNumber: () => 'not-a-quantity',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.status).toBe('failed');
  });

  it('accepts a transfer initiated via a smart account (top-level to != asset)', async () => {
    mockRpc({
      eth_getTransactionReceipt: () => ({ ...paidReceipt(), to: '0x1234router' }),
      eth_blockNumber: () => '0x11',
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.ok).toBe(true);
    expect(r.status).toBe('paid');
  });

  it('fails over to the fallback RPC when the primary is rate-limited', async () => {
    let primaryHits = 0;
    let fallbackHits = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      const body = JSON.parse((init?.body as string) ?? '{}');
      const method = body.method as string;
      if (url.includes('mainnet.base.org')) {
        primaryHits += 1;
        return new Response('rate limited', { status: 429 });
      }
      const dflt = chainDefaultRpc(body);
      if (dflt) return dflt;
      fallbackHits += 1;
      if (method === 'eth_getTransactionReceipt') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: bindReceipt(paidReceipt(), body.params) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x11' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const r = await verifyTransfer(cfg, tx, '29000000', PAYTO, USDC);
    expect(r.ok).toBe(true);
    expect(primaryHits).toBeGreaterThan(0);
    expect(fallbackHits).toBeGreaterThan(0);
  });

  it('fails closed when a configured second provider disagrees (finding #3)', async () => {
    const cfg2 = x402Config(env({ X402_MIN_CONFIRMATIONS: '1', X402_RPC_URL_VERIFY: 'https://verify.example.com' }))!;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      const body = JSON.parse((init?.body as string) ?? '{}');
      const method = body.method as string;
      const dflt = chainDefaultRpc(body);
      if (dflt) return dflt;
      if (method === 'eth_blockNumber') return okRpc('0x11');
      if (url.includes('verify.example.com')) {
        // second provider returns a DIFFERENT receipt for the same tx
        return okRpc({ status: '0x1', blockNumber: '0x99', logs: [] });
      }
      return okRpc(bindReceipt(paidReceipt(), body.params));
    });
    const r = await verifyTransfer(cfg2, tx, '29000000', PAYTO, USDC);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('failed');
  });

  it('accepts when a configured second provider agrees', async () => {
    const cfg2 = x402Config(env({ X402_MIN_CONFIRMATIONS: '1', X402_RPC_URL_VERIFY: 'https://verify.example.com' }))!;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse((init?.body as string) ?? '{}');
      const method = body.method as string;
      const dflt = chainDefaultRpc(body);
      if (dflt) return dflt;
      if (method === 'eth_blockNumber') return okRpc('0x11');
      return okRpc(bindReceipt(paidReceipt(), body.params));
    });
    const r = await verifyTransfer(cfg2, tx, '29000000', PAYTO, USDC);
    expect(r.ok).toBe(true);
    expect(r.status).toBe('paid');
  });

  it('fails closed (disabled) when X402_RPC_URL_VERIFY is misconfigured', () => {
    expect(x402Config(env({ X402_RPC_URL_VERIFY: 'not-a-url' }))).toBeNull();
  });
});

// In-memory R2 stand-in for the order ledger + product zips.
function memR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const r2 = {
    async put(key: string, value: string | ArrayBuffer | ReadableStream | Blob) {
      if (typeof value === 'string') store.set(key, value);
      return undefined;
    },
    async get(key: string) {
      if (!store.has(key)) return null;
      const s = store.get(key)!;
      return {
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(s));
            c.close();
          },
        }),
        size: s.length,
        httpMetadata: {},
        text: async () => s,
      };
    },
    async head(key: string) {
      return store.has(key) ? { key } : null;
    },
  };
  return r2 as unknown as Env['PRODUCTS'];
}

describe('handleX402Request', () => {
  it('returns 503 when x402 is disabled', async () => {
    const res = await handleX402Request(
      new Request('https://x/api/x402/products/foo'),
      {},
      new URL('https://x/api/x402/products/foo'),
    );
    expect(res!.status).toBe(503);
  });

  it('exposes a public capability document at /api/x402', async () => {
    const res = await handleX402Request(
      new Request('https://x/api/x402'),
      env(),
      new URL('https://x/api/x402'),
    );
    expect(res!.status).toBe(200);
    const body = (await res!.json()) as { enabled: boolean; pay_to: string; order_header: string };
    expect(body.enabled).toBe(true);
    expect(body.pay_to).toBe(PAYTO);
    expect(body.order_header).toBe('X402-Order-Id');
  });

  it('mints an order and returns a 402 challenge with a derived address + order id', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    const req = new Request('https://x/api/x402/products/store-a:widget');
    const res = await handleX402Request(req, env({ PRODUCTS: products }), new URL(req.url));
    expect(res!.status).toBe(402);
    expect(res!.headers.get('PAYMENT-REQUIRED')).toBeTruthy();
    const orderId = res!.headers.get('X402-Order-Id')!;
    expect(orderId).toMatch(/^[0-9a-f]{32}$/);
    const body = (await res!.json()) as { accepts: Array<{ amount: string; payTo: string }>; order_id: string; extensions: { orderId: string } };
    expect(body.accepts[0]!.amount).toBe('29000000'); // exact price — no nonce
    expect(body.accepts[0]!.payTo).toMatch(/^0x[0-9a-f]{40}$/); // derived per-order address
    expect(body.accepts[0]!.payTo.toLowerCase()).not.toBe(PAYTO.toLowerCase());
    expect(body.order_id).toBe(orderId);
    expect(body.extensions.orderId).toBe(orderId);
  });

  it('fails closed (503) when the master public key is missing', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const req = new Request('https://x/api/x402/products/store-a:widget');
    const res = await handleX402Request(
      req,
      env({ X402_MASTER_PUB: undefined, PRODUCTS: memR2({ 'store-a/widget.zip': 'fake-zip-bytes' }) }),
      new URL(req.url),
    );
    expect(res!.status).toBe(503);
  });

  it('delivers the product zip after a payment to the derived address (full two-step flow)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    const e = env({ PRODUCTS: products, X402_MIN_CONFIRMATIONS: '1' });

    // 1) challenge
    const cReq = new Request('https://x/api/x402/products/store-a:widget');
    const cRes = await handleX402Request(cReq, e, new URL(cReq.url));
    const orderId = cRes!.headers.get('X402-Order-Id')!;
    const cBody = (await cRes!.clone().json()) as { accepts: Array<{ amount: string; payTo: string }> };
    const amount = cBody.accepts[0]!.amount;
    const payTo = cBody.accepts[0]!.payTo;

    // 2) pay: transfer EXACTLY the price to the order's derived address, then retry.
    const tx = '0x' + 'cd'.repeat(32);
    mockRpc({
      eth_getTransactionReceipt: () => ({
        status: '0x1',
        blockNumber: '0x10',
        to: USDC,
        logs: [
          { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(payTo)], data: '0x' + BigInt(amount).toString(16).padStart(64, '0'), removed: false },
        ],
      }),
      eth_blockNumber: () => '0x11',
    });
    const vReq = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': tx, 'X402-Order-Id': orderId },
    });
    const vRes = await handleX402Request(vReq, e, new URL(vReq.url));
    expect(vRes!.status).toBe(200);
    expect(vRes!.headers.get('Content-Type')).toBe('application/zip');
    expect(vRes!.headers.get('PAYMENT-RESPONSE')).toBeTruthy();
  });

  it('does NOT replay a paid tx against a second order of the same product', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    const e = env({ PRODUCTS: products });

    // Two challenges for the SAME product must yield different recipient addresses.
    const aReq = new Request('https://x/api/x402/products/store-a:widget');
    const aRes = await handleX402Request(aReq, e, new URL(aReq.url));
    const aId = aRes!.headers.get('X402-Order-Id')!;
    const aBody = (await aRes!.clone().json()) as { accepts: Array<{ amount: string; payTo: string }> };
    const aPayTo = aBody.accepts[0]!.payTo;
    const aAmount = aBody.accepts[0]!.amount;

    const bReq = new Request('https://x/api/x402/products/store-a:widget');
    const bRes = await handleX402Request(bReq, e, new URL(bReq.url));
    const bId = bRes!.headers.get('X402-Order-Id')!;
    const bBody = (await bRes!.clone().json()) as { accepts: Array<{ amount: string; payTo: string }> };
    const bPayTo = bBody.accepts[0]!.payTo;

    expect(aId).not.toBe(bId);
    expect(aPayTo).not.toBe(bPayTo); // the whole point of the fix: unique addresses

    // The payer legitimately pays order A (transfer to aPayTo). They then submit
    // that SAME tx hash against order B. The transfer went to aPayTo, not bPayTo,
    // so verification must NOT deliver order B.
    const tx = '0x' + 'ef'.repeat(32);
    mockRpc({
      eth_getTransactionReceipt: () => ({
        status: '0x1',
        blockNumber: '0x10',
        to: USDC,
        logs: [
          { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(aPayTo)], data: '0x' + BigInt(aAmount).toString(16).padStart(64, '0'), removed: false },
        ],
      }),
      eth_blockNumber: () => '0x11',
    });
    const replayReq = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': tx, 'X402-Order-Id': bId },
    });
    const replayRes = await handleX402Request(replayReq, e, new URL(replayReq.url));
    expect(replayRes!.status).toBe(402); // re-issued challenge, NOT a delivery
    expect(replayRes!.headers.get('Content-Type')).not.toBe('application/zip');
  });

  it('returns 400 for a proof without an order id', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const req = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': '0x' + 'ab'.repeat(32) },
    });
    const res = await handleX402Request(req, env({ PRODUCTS: memR2() }), new URL(req.url));
    expect(res!.status).toBe(400);
  });

  it('returns 404 for an unknown order id', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const req = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': '0x' + 'ab'.repeat(32), 'X402-Order-Id': 'f'.repeat(32) },
    });
    const res = await handleX402Request(req, env({ PRODUCTS: memR2() }), new URL(req.url));
    expect(res!.status).toBe(404);
  });

  it('returns 400 for malformed percent-encoding in the product id', async () => {
    const req = new Request('https://x/api/x402/products/%zz');
    const res = await handleX402Request(req, env(), new URL(req.url));
    expect(res!.status).toBe(400);
  });

  it('returns 503 when the product zip is missing (inventory guard)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2(); // empty -> zip missing
    const req = new Request('https://x/api/x402/products/store-a:widget');
    const res = await handleX402Request(req, env({ PRODUCTS: products }), new URL(req.url));
    expect(res!.status).toBe(503);
  });

  it('fails closed (503) before creating an order when delivery storage is absent', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const req = new Request('https://x/api/x402/products/store-a:widget');
    const res = await handleX402Request(req, env({}), new URL(req.url));
    expect(res!.status).toBe(503);
    expect((await res!.json() as { code: string }).code).toBe('product_unavailable');
    expect(res!.headers.has('PAYMENT-REQUIRED')).toBe(false);
    expect(res!.headers.has('X402-Order-Id')).toBe(false);
  });

  it.each(['missing binding', 'head error', 'missing ZIP'] as const)(
    'issues no payment challenge or order when inventory cannot be verified: %s',
    async (failure) => {
      vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
      const ledger = memR2()!;
      const put = vi.spyOn(ledger, 'put');
      const products = failure === 'missing binding' ? undefined : memR2()!;
      if (failure === 'head error') {
        vi.spyOn(products!, 'head').mockRejectedValue(new Error('storage unavailable'));
      }
      const rpc = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected RPC'));
      const req = new Request('https://x/api/x402/products/store-a:widget');
      const res = await handleX402Request(
        req,
        env({ PRODUCTS: products, X402_ORDERS_R2: ledger }),
        new URL(req.url),
      );
      expect(res!.status).toBe(503);
      expect((await res!.json() as { code: string }).code).toBe('product_unavailable');
      expect(res!.headers.has('PAYMENT-REQUIRED')).toBe(false);
      expect(res!.headers.has('X402-Order-Id')).toBe(false);
      expect(put).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('redownloads a paid order when HEAD fails but product GET still works', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const orderId = 'b'.repeat(32);
    const tx = '0x' + 'ab'.repeat(32);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' })!;
    const head = vi.spyOn(products, 'head').mockRejectedValue(new Error('HEAD unavailable'));
    const ledger = memR2({
      [`x402-orders/${orderId}.json`]: JSON.stringify({
        order_id: orderId,
        product_id: 'store-a:widget',
        store: 'store-a',
        slug: 'widget',
        price_usd: 29,
        amount_atomic: '29000000',
        asset: USDC,
        network: 'eip155:8453',
        pay_to: PAYTO,
        status: 'paid',
        tx_hash: tx,
        created_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
        expires_at: new Date(Date.now() - 47 * 3600_000).toISOString(),
      }),
    });
    const rpc = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected RPC'));
    const req = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': tx, 'X402-Order-Id': orderId },
    });
    const res = await handleX402Request(req, env({ PRODUCTS: products, X402_ORDERS_R2: ledger }), new URL(req.url));
    expect(res!.status).toBe(200);
    expect(res!.headers.get('Content-Type')).toBe('application/zip');
    expect(await res!.text()).toBe('fake-zip-bytes');
    expect(res!.headers.get('PAYMENT-RESPONSE')).toBeTruthy();
    expect(head).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('fails closed (503) when the order write throws (R2 outage)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    (products as unknown as { put: () => Promise<void> }).put = async () => { throw new Error('boom'); };
    const req = new Request('https://x/api/x402/products/store-a:widget');
    const res = await handleX402Request(req, env({ PRODUCTS: products }), new URL(req.url));
    expect(res!.status).toBe(503);
    expect((await res!.json() as { code: string }).code).toBe('order_write_failed');
  });

  it('rejects a pending order past its expiry (finding #8)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const orderId = 'a'.repeat(32);
    const products = memR2({
      'store-a/widget.zip': 'fake-zip-bytes',
      [`x402-orders/${orderId}.json`]: JSON.stringify({
        order_id: orderId,
        product_id: 'store-a:widget',
        store: 'store-a',
        slug: 'widget',
        price_usd: 29,
        amount_atomic: '29000000',
        asset: USDC,
        network: 'eip155:8453',
        pay_to: PAYTO,
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() - 25 * 3600_000).toISOString(), // beyond the X15 grace window
      }),
    });
    const req = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': '0x' + 'ab'.repeat(32), 'X402-Order-Id': orderId },
    });
    const res = await handleX402Request(req, env({ PRODUCTS: products }), new URL(req.url));
    expect(res!.status).toBe(410);
    expect((await res!.json() as { code: string }).code).toBe('order_expired');
  });

  it('rejects a malformed X402-Payer header (finding #12)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    const req = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'X402-Payer': 'not-an-address' },
    });
    const res = await handleX402Request(req, env({ PRODUCTS: products }), new URL(req.url));
    expect(res!.status).toBe(400);
  });

  it('rejects a payment whose sender differs from the declared payer (finding #12)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    const e = env({ PRODUCTS: products, X402_MIN_CONFIRMATIONS: '1' });

    const cReq = new Request('https://x/api/x402/products/store-a:widget', { headers: { 'X402-Payer': PAYER } });
    const cRes = await handleX402Request(cReq, e, new URL(cReq.url));
    const orderId = cRes!.headers.get('X402-Order-Id')!;
    const cBody = (await cRes!.clone().json()) as { accepts: Array<{ amount: string; payTo: string }> };
    const amount = cBody.accepts[0]!.amount;
    const payTo = cBody.accepts[0]!.payTo;

    const OTHER = '0x00000000000000000000000000000000000000c3';
    const tx = '0x' + 'cd'.repeat(32);
    mockRpc({
      eth_getTransactionReceipt: () => ({
        status: '0x1',
        blockNumber: '0x10',
        to: USDC,
        logs: [
          { address: USDC, topics: [TRANSFER_TOPIC, pad32(OTHER), pad32(payTo)], data: '0x' + BigInt(amount).toString(16).padStart(64, '0'), removed: false },
        ],
      }),
      eth_blockNumber: () => '0x11',
    });
    const vReq = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': tx, 'X402-Order-Id': orderId },
    });
    const vRes = await handleX402Request(vReq, e, new URL(vReq.url));
    expect(vRes!.status).toBe(409);
    expect((await vRes!.json() as { code: string }).code).toBe('payer_mismatch');
  });

  it('delivers when the sender matches the declared payer (finding #12)', async () => {
    vi.spyOn(catalog, 'resolve').mockReturnValue(FIXTURES[0]!);
    const products = memR2({ 'store-a/widget.zip': 'fake-zip-bytes' });
    const e = env({ PRODUCTS: products, X402_MIN_CONFIRMATIONS: '1' });

    const cReq = new Request('https://x/api/x402/products/store-a:widget', { headers: { 'X402-Payer': PAYER } });
    const cRes = await handleX402Request(cReq, e, new URL(cReq.url));
    const orderId = cRes!.headers.get('X402-Order-Id')!;
    const cBody = (await cRes!.clone().json()) as { accepts: Array<{ amount: string; payTo: string }> };
    const amount = cBody.accepts[0]!.amount;
    const payTo = cBody.accepts[0]!.payTo;

    const tx = '0x' + 'cd'.repeat(32);
    mockRpc({
      eth_getTransactionReceipt: () => ({
        status: '0x1',
        blockNumber: '0x10',
        to: USDC,
        logs: [
          { address: USDC, topics: [TRANSFER_TOPIC, pad32(PAYER), pad32(payTo)], data: '0x' + BigInt(amount).toString(16).padStart(64, '0'), removed: false },
        ],
      }),
      eth_blockNumber: () => '0x11',
    });
    const vReq = new Request('https://x/api/x402/products/store-a:widget', {
      headers: { 'PAYMENT-SIGNATURE': tx, 'X402-Order-Id': orderId },
    });
    const vRes = await handleX402Request(vReq, e, new URL(vReq.url));
    expect(vRes!.status).toBe(200);
    expect(vRes!.headers.get('Content-Type')).toBe('application/zip');
  });
});
