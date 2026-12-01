// @ts-nocheck — Node-only harness (child_process/http); the Worker tsconfig has no Node types.
// Tier-2 x402 fork harness (hardening plan §3b) — Base mainnet fork on anvil.
// Zero real money: everything happens on a local fork; balances are minted with
// anvil_setStorageAt. Skipped unless X402_FORK=1 (CI runs Tier 1 only).
//
//   X402_FORK=1 npx vitest run test/fork            # spawns ~/.foundry/bin/anvil
//   env: ANVIL_BIN, X402_FORK_RPC (default https://mainnet.base.org),
//        X402_FORK_BLOCK (pin for determinism), X402_FORK_PORT (default 18546)
// (Run it from your own CI if you want a scheduled fork check.)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { x402Config, verifyTransfer, deriveOrderAddress } from '../../src/service/x402.js';
import type { Env } from '../../src/types.js';

const ENABLED = process.env.X402_FORK === '1';
const PORT = Number(process.env.X402_FORK_PORT ?? 18546);
const PROXY_PORT = PORT + 1;
const ANVIL = `http://127.0.0.1:${PORT}`;
const ANVIL_ALT_HOST = `http://localhost:${PORT}`; // same node, different host string
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const USDC_BALANCE_SLOT = 9n; // FiatTokenV2 `balances` mapping slot
const MASTER_PUB = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const NET = 'eip155:8453';
const PAYER = '0x000000000000000000000000000000000000b0b0';
const PRICE = 29_000_000n;

const hex = (n: bigint | number) => '0x' + BigInt(n).toString(16);
const pad = (h: string) => h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

async function rpc(url: string, method: string, params: unknown[] = []): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const d = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (d.error) throw new Error(`${method}: ${d.error.message}`);
  return d.result;
}

function env(o: Partial<Env> = {}): Env {
  return {
    X402_ENABLED: 'true',
    X402_PAYTO: '0x00000000000000000000000000000000000000a1',
    X402_MASTER_PUB: MASTER_PUB,
    X402_NETWORK: NET,
    X402_RPC_URL: ANVIL,
    X402_RPC_URL_FALLBACK: ANVIL,
    X402_RPC_URL_VERIFY: ANVIL_ALT_HOST,
    X402_MIN_CONFIRMATIONS: '5',
    ...o,
  };
}

function orderAddr(tag: string): { orderId: string; payTo: string } {
  const orderId = toHex(keccak_256(new TextEncoder().encode(tag + Date.now()))).slice(0, 32);
  return { orderId, payTo: deriveOrderAddress(MASTER_PUB, orderId, 'store-a:widget', NET) };
}

async function usdcBalance(addr: string): Promise<bigint> {
  return BigInt(await rpc(ANVIL, 'eth_call', [{ to: USDC, data: '0x70a08231' + pad(addr) }, 'latest']));
}

async function pay(to: string, amount: bigint): Promise<string> {
  const data = '0xa9059cbb' + pad(to) + pad(hex(amount));
  const tx = await rpc(ANVIL, 'eth_sendTransaction', [{ from: PAYER, to: USDC, data, gas: hex(200_000) }]);
  return String(tx).toLowerCase();
}

const mine = (n: number) => rpc(ANVIL, 'anvil_mine', [hex(n)]);

/** Mine until paid or `maxBlocks` mined (safe-tag lag on anvil varies by version). */
async function verifyUntilSettled(cfg: ReturnType<typeof x402Config>, tx: string, payTo: string, amount = PRICE, maxBlocks = 400) {
  let r = await verifyTransfer(cfg!, tx, amount.toString(), payTo, USDC);
  for (let mined = 0; r.status === 'pending' && mined < maxBlocks; mined += 20) {
    await mine(20);
    r = await verifyTransfer(cfg!, tx, amount.toString(), payTo, USDC);
  }
  return r;
}

let anvil: ChildProcess | null = null;
let proxy: http.Server | null = null;
let proxyMode: 'forge_receipt' | 'wrong_chain' = 'forge_receipt';
let forgedPayTo = '';

describe.skipIf(!ENABLED)('x402 on a Base mainnet fork (anvil)', () => {
  beforeAll(async () => {
    const bin = process.env.ANVIL_BIN ?? `${os.homedir()}/.foundry/bin/anvil`;
    const args = ['--fork-url', process.env.X402_FORK_RPC ?? 'https://mainnet.base.org', '--chain-id', '8453', '--port', String(PORT), '--silent'];
    if (process.env.X402_FORK_BLOCK) args.push('--fork-block-number', process.env.X402_FORK_BLOCK);
    anvil = spawn(bin, args, { stdio: 'ignore' });
    for (let i = 0; i < 60; i++) {
      try {
        if ((await rpc(ANVIL, 'eth_chainId')) === '0x2105') break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // Mint test USDC to the payer via the balances slot; gas money; impersonate.
    const slot = '0x' + toHex(keccak_256(fromHex(pad(PAYER) + pad(hex(USDC_BALANCE_SLOT)))));
    await rpc(ANVIL, 'anvil_setStorageAt', [USDC, slot, '0x' + pad(hex(PRICE * 100n))]);
    await rpc(ANVIL, 'anvil_setBalance', [PAYER, hex(10n ** 18n)]);
    await rpc(ANVIL, 'anvil_impersonateAccount', [PAYER]);
    expect(await usdcBalance(PAYER)).toBe(PRICE * 100n);

    // Malicious RPC proxy (F8): forwards to anvil but rewrites answers.
    proxy = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        const j = JSON.parse(body);
        const upstream = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const out = (await upstream.json()) as { result?: any };
        if (proxyMode === 'wrong_chain' && j.method === 'eth_chainId') out.result = '0x1';
        if (proxyMode === 'forge_receipt' && j.method === 'eth_getTransactionReceipt' && out.result) {
          out.result.logs = [
            ...(out.result.logs ?? []),
            { address: USDC, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + pad(PAYER), '0x' + pad(forgedPayTo)], data: '0x' + pad(hex(PRICE)), removed: false },
          ];
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((r) => proxy!.listen(PROXY_PORT, '127.0.0.1', () => r()));
  }, 60_000);

  afterAll(() => {
    proxy?.close();
    anvil?.kill('SIGTERM');
  });

  it('F1 happy path: exact payment -> pending until deep + safe on both providers -> paid', async () => {
    const cfg = x402Config(env());
    const { payTo } = orderAddr('f1');
    const tx = await pay(payTo, PRICE);
    const first = await verifyTransfer(cfg!, tx, PRICE.toString(), payTo, USDC);
    expect(first.status).toBe('pending');
    const r = await verifyUntilSettled(cfg, tx, payTo);
    expect(r.status).toBe('paid');
    expect(r.confirmations).toBeGreaterThanOrEqual(5);
    expect(await usdcBalance(payTo)).toBe(PRICE);
  }, 120_000);

  it('F3 cross-order: a real paid tx does not satisfy a different order', async () => {
    const cfg = x402Config(env());
    const a = orderAddr('f3a');
    const b = orderAddr('f3b');
    const tx = await pay(a.payTo, PRICE);
    await mine(50);
    const r = await verifyUntilSettled(cfg, tx, b.payTo);
    expect(r.status).toBe('wrong_payment');
  }, 120_000);

  it('F4 over/under by 1 atomic unit -> wrong_payment; funds stay at the child address', async () => {
    const cfg = x402Config(env());
    for (const amt of [PRICE + 1n, PRICE - 1n]) {
      const { payTo } = orderAddr('f4' + amt);
      const tx = await pay(payTo, amt);
      const r = await verifyUntilSettled(cfg, tx, payTo);
      expect(r.status).toBe('wrong_payment');
      expect(await usdcBalance(payTo)).toBe(amt);
    }
  }, 120_000);

  it('F6 reorg: a payment reorged out before settlement never becomes paid', async () => {
    const cfg = x402Config(env());
    const { payTo } = orderAddr('f6');
    const snap = await rpc(ANVIL, 'evm_snapshot');
    const tx = await pay(payTo, PRICE);
    await mine(2);
    expect((await verifyTransfer(cfg!, tx, PRICE.toString(), payTo, USDC)).status).toBe('pending');
    await rpc(ANVIL, 'evm_revert', [snap]);
    await mine(30);
    const r = await verifyTransfer(cfg!, tx, PRICE.toString(), payTo, USDC);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('pending');
  }, 120_000);

  it('F8 spoofed primary RPC (forged Transfer log) is caught by the independent verifier', async () => {
    proxyMode = 'forge_receipt';
    const victim = orderAddr('f8');
    forgedPayTo = victim.payTo;
    const other = orderAddr('f8-decoy');
    const tx = await pay(other.payTo, PRICE); // real tx, pays someone else
    await mine(50);
    const cfg = x402Config(env({ X402_RPC_URL: PROXY, X402_RPC_URL_FALLBACK: PROXY, X402_RPC_URL_VERIFY: ANVIL }));
    const r = await verifyUntilSettled(cfg, tx, victim.payTo);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('failed');
  }, 120_000);

  it('F9 primary on the wrong chain -> fails closed (upstream error), never paid', async () => {
    proxyMode = 'wrong_chain';
    const { payTo } = orderAddr('f9');
    const tx = await pay(payTo, PRICE);
    await mine(50);
    const cfg = x402Config(env({ X402_RPC_URL: PROXY, X402_RPC_URL_FALLBACK: PROXY, X402_RPC_URL_VERIFY: ANVIL }));
    await expect(verifyTransfer(cfg!, tx, PRICE.toString(), payTo, USDC)).rejects.toMatchObject({ status: 502 });
  }, 120_000);
});
