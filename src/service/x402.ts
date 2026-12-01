// x402 self-custody machine payments (Option A — on-chain USDC transfer, no
// Stripe, no facilitator). See docs/x402-payment-flow.md for the design.
//
// Flow:
//   GET /api/x402/products/:id   -> 402 + PAYMENT-REQUIRED header (v2 challenge)
//   client transfers USDC to a PER-ORDER derived recipient address on-chain
//   GET /api/x402/products/:id with PAYMENT-SIGNATURE: <tx-hash>
//                                 -> verify Transfer -> deliver product zip
//                                    + PAYMENT-RESPONSE header
//
// Replay protection: each order is assigned its own recipient address derived
// deterministically from the merchant master PUBLIC key + the 128-bit secret
// order id (non-hardened child: address = master + keccak(orderId‖product‖net)*G).
// The amount is the EXACT price. A transfer pays that unique address, so a paid
// tx for one order can never satisfy another order (address collision is ~2^128,
// vs the old 10^4 amount-nonce space). The Worker is READ-ONLY against the chain:
// it holds the merchant master PUBLIC key (X402_MASTER_PUB) + ADDRESS (X402_PAYTO)
// only. The private key stays offline and is used solely to sweep the master
// address AND each derived child (child_sk = master_sk + tweak mod n) to the
// off-ramp (crypto.com). No signing key is in prod.

import type { CatalogProduct, Env } from '../types.js';
import { notFound, upstream } from './errors.js';
import { logError, logWarn } from './logging.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

// ERC-20 Transfer(address,address,uint256) event signature hash.
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// Circle-issued USDC (verified addresses — see Circle docs / BaseScan).
const USDC_BASE_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_BASE_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

const NET_MAINNET = 'eip155:8453';
const NET_SEPOLIA = 'eip155:84532';

const RPC_MAINNET = 'https://mainnet.base.org';
const RPC_SEPOLIA = 'https://sepolia.base.org';
// Keyless public fallbacks for Base mainnet. Public RPCs rate-limit Worker egress,
// so we fail over across several before giving up. Production should use a
// dedicated API key (Alchemy/QuickNode/Infura/CDP) as the primary.
// Default INDEPENDENT second providers used for the mandatory cross-check when
// X402_RPC_URL_VERIFY is unset. The first one whose host differs from the
// primary's host is used (hardening plan X11).
// Measured 2026-10-07 FROM CLOUDFLARE WORKER EGRESS: mainnet.base.org, drpc,
// meowrpc -> 429; publicnode -> 403 on eth_getTransactionReceipt; 1rpc -> -32001.
// Tenderly gateway + Blast API answered every method. A keyed provider via
// X402_RPC_URL_VERIFY is still strongly recommended.
const RPC_VERIFY_DEFAULTS: Record<string, string[]> = {
  [NET_MAINNET]: ['https://base.gateway.tenderly.co', 'https://base-mainnet.public.blastapi.io'],
  [NET_SEPOLIA]: ['https://base-sepolia-rpc.publicnode.com', 'https://base-sepolia.drpc.org'],
};
/** Grace after expires_at during which a late VERIFY is still honoured when the
 *  tx itself was mined before expiry (X15). Beyond it: 410 without RPC work. */
export const X402_EXPIRY_GRACE_SECONDS = 24 * 60 * 60;
/** R-06: paid-order re-download cap (after the initial delivery) and window,
 *  in line with the 3-download/30-day Stripe/crypto delivery policy. */
export const X402_MAX_REDOWNLOADS = 5;
export const X402_REDOWNLOAD_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const RPC_FALLBACK_MAINNET = [
  'https://base-rpc.publicnode.com',
  'https://1rpc.io/base',
  'https://base.drpc.org',
  'https://base.meowrpc.com',
];

/** R-05 network allowlist: the ONLY networks x402 may run on, with their canonical
 *  Circle USDC address (EIP-55), decimals, chain id and default RPC. Anything else
 *  disables x402 (fail closed). */
interface NetworkSpec {
  usdc: string;
  decimals: number;
  chainId: number;
  rpc: string;
}
const NETWORKS: Record<string, NetworkSpec> = {
  [NET_MAINNET]: { usdc: USDC_BASE_MAINNET, decimals: 6, chainId: 8453, rpc: RPC_MAINNET },
  [NET_SEPOLIA]: { usdc: USDC_BASE_SEPOLIA, decimals: 6, chainId: 84532, rpc: RPC_SEPOLIA },
};

/** EIP-55 checksum encoding of a 20-byte hex address (input any case). */
export function toChecksumAddress(addr: string): string {
  const lower = addr.toLowerCase().replace(/^0x/, '');
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(lower)));
  let out = '0x';
  for (let i = 0; i < lower.length; i++) {
    out += parseInt(hash[i]!, 16) >= 8 ? lower[i]!.toUpperCase() : lower[i]!;
  }
  return out;
}

/** True when `addr` is 0x+40 hex AND carries a correct EIP-55 checksum. */
export function isChecksummedAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr) && toChecksumAddress(addr) === addr;
}

export interface X402Config {
  enabled: boolean;
  payTo: string;
  /** Merchant master public key (hex) used to derive per-order addresses. */
  masterPub: string;
  network: string;
  asset: string;
  rpcUrl: string;
  rpcFallbackUrls: string[];
  /** Optional independent second provider for cross-check ('' = disabled). */
  /** MANDATORY independent second provider (different host from rpcUrl); first of verifyUrls. */
  verifyUrl: string;
  /** Verifier pool (all on hosts distinct from every primary-side URL), tried in order. */
  verifyUrls: string[];
  /** Block tag a tx block must be at or below to count as final ('safe' | 'finalized'). */
  finalityTag: 'safe' | 'finalized';
  /** Expected eth_chainId (hex) for `network`. */
  chainIdHex: string;
  minConfirmations: number;
  decimals: number;
  /** Seconds until a pending order expires (advertised as maxTimeoutSeconds). */
  orderTtlSeconds: number;
}

/** Resolve x402 config from env, or null when not configured/disabled. */
export function x402Config(env: Env): X402Config | null {
  if (env.X402_ENABLED !== 'true') return null;
  const network = env.X402_NETWORK?.trim() || NET_MAINNET;
  // R-05: strict allowlist — unknown networks disable x402 instead of silently
  // inheriting Base-mainnet asset/RPC defaults.
  const spec = NETWORKS[network];
  if (!spec) {
    logError({ event: 'x402.config_invalid_network' });
    return null;
  }
  const payTo = env.X402_PAYTO?.trim() ?? '';
  if (!payTo) return null;
  // Fail closed: without a valid master public key we cannot derive the per-order
  // addresses that make replay infeasible, so x402 must not issue challenges.
  const masterPub = normalizeMasterPub(env.X402_MASTER_PUB);
  if (!masterPub) return null;
  // R-05: X402_ASSET must be an EIP-55-checksummed address equal to the network's
  // canonical USDC, unless X402_ASSET_OVERRIDE=true explicitly allows another token.
  const assetRaw = env.X402_ASSET?.trim() || '';
  const assetOverride = env.X402_ASSET_OVERRIDE?.trim() === 'true';
  let asset = spec.usdc;
  if (assetRaw) {
    if (!isChecksummedAddress(assetRaw)) {
      logError({ event: 'x402.config_invalid_asset', network });
      return null;
    }
    if (assetRaw.toLowerCase() !== spec.usdc.toLowerCase() && !assetOverride) {
      logError({ event: 'x402.config_asset_not_canonical_usdc', network });
      return null;
    }
    asset = assetRaw;
  }
  const isUsdc = asset.toLowerCase() === spec.usdc.toLowerCase();
  // Decimals: canonical USDC MUST be 6. An explicitly overridden token must state
  // its decimals explicitly (integer 0..36). Anything else fails closed.
  const decRaw = env.X402_ASSET_DECIMALS?.trim();
  let decimals: number;
  if (isUsdc) {
    if (decRaw !== undefined && decRaw !== '' && decRaw !== String(spec.decimals)) {
      logError({ event: 'x402.config_invalid_decimals', network });
      return null;
    }
    decimals = spec.decimals;
  } else {
    if (!decRaw || !/^\d{1,2}$/.test(decRaw) || Number(decRaw) > 36) {
      logError({ event: 'x402.config_invalid_decimals', network });
      return null;
    }
    decimals = Number(decRaw);
  }
  const rpcUrl = env.X402_RPC_URL?.trim() || spec.rpc;
  const chainIdNum = spec.chainId;
  const primaryHost = hostOf(rpcUrl);
  if (!primaryHost) {
    logError({ event: 'x402.config_invalid_rpc_url' });
    return null;
  }
  // Second independent provider (X11) is MANDATORY. Explicit X402_RPC_URL_VERIFY
  // wins; otherwise the first default verifier on a different host. Fail closed
  // (x402 disabled) when it is invalid, missing, or shares the primary's host.
  // X402_RPC_URL_VERIFY may be a comma-separated pool; every entry must be valid
  // and on a host different from the primary.
  let verifyUrls: string[] = [];
  const verifyRaw = env.X402_RPC_URL_VERIFY?.trim() || '';
  if (verifyRaw) {
    for (const part of verifyRaw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const normalized = parseVerifyUrl(part);
      if (!normalized || hostOf(normalized) === primaryHost) {
        logError({ event: normalized ? 'x402.config_missing_independent_verifier' : 'x402.config_invalid_verify_url', network });
        return null;
      }
      verifyUrls.push(normalized);
    }
  } else {
    verifyUrls = (RPC_VERIFY_DEFAULTS[network] ?? []).filter((u) => hostOf(u) !== primaryHost);
  }
  if (verifyUrls.length === 0) {
    logError({ event: 'x402.config_missing_independent_verifier', network });
    return null;
  }
  const verifyUrl = verifyUrls[0]!;
  const verifyHosts = new Set(verifyUrls.map(hostOf));
  const fallbackRaw =
    env.X402_RPC_URL_FALLBACK?.trim() || (network === NET_SEPOLIA ? '' : RPC_FALLBACK_MAINNET.join(','));
  // The verifier must never also act as a primary fallback, or one provider could
  // answer both sides of the cross-check.
  const rpcFallbackUrls = fallbackRaw
    .split(',')
    .map((s) => s.trim())
    .filter((u) => !!u && !verifyHosts.has(hostOf(u)));
  const finalityTag = env.X402_FINALITY_TAG?.trim() === 'finalized' ? 'finalized' : 'safe';
  const minConfirmations = Math.max(0, parseInt(env.X402_MIN_CONFIRMATIONS ?? '5', 10) || 5);
  const orderTtlSeconds = Math.max(30, parseInt(env.X402_ORDER_TTL_SECONDS ?? '900', 10) || 900);
  return {
    enabled: true,
    payTo,
    masterPub,
    network,
    asset,
    rpcUrl,
    rpcFallbackUrls,
    verifyUrl,
    verifyUrls,
    finalityTag,
    chainIdHex: '0x' + chainIdNum.toString(16),
    minConfirmations,
    decimals,
    orderTtlSeconds,
  };
}

function hostOf(u: string): string {
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return '';
  }
}

/** Validate a cross-check RPC URL. Returns the normalized URL string, or null when
 *  invalid (non-http(s) or unparseable). The caller fails closed on null. */
function parseVerifyUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Convert a USD price to atomic units (6-decimal USDC => *1e6). */
export function usdcAtomicAmount(priceUsd: number, decimals: number): string {
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return '0';
  return BigInt(Math.round(priceUsd * 10 ** decimals)).toString();
}

export interface X402Challenge {
  x402Version: number;
  resource: { url: string; description: string; mimeType: string };
  accepts: Array<{
    // Custom scheme name (NOT the standard "exact"): this implementation carries
    // the on-chain tx hash as the payment proof rather than the EIP-712/EIP-3009
    // authorization the standard "exact" scheme defines. Named honestly so real
    // x402 SDK clients do not mistake us for a spec-compliant "exact" endpoint.
    scheme: 'exact-transfer';
    network: string;
    asset: string;
    amount: string;
    payTo: string;
    maxTimeoutSeconds: number;
    extra: { name: string; decimals: number; chainId: number };
  }>;
  extensions: Record<string, unknown>;
}

function chainIdFor(network: string): number {
  return NETWORKS[network]?.chainId ?? 0;
}

/**
 * Build the v2 PaymentRequired challenge for a product, for a specific order.
 * `payTo` is the order's OWN derived recipient address and `amount` is the exact
 * price — the unique address (not a nonce-inflated amount) is what binds a
 * payment to this order and makes cross-order replay infeasible.
 */
export function buildChallenge(
  p: CatalogProduct,
  cfg: X402Config,
  resourceUrl: string,
  amount: string,
  payTo: string,
  orderId: string,
): X402Challenge {
  return {
    x402Version: 2,
    resource: {
      url: resourceUrl,
      description: p.title,
      mimeType: 'application/zip',
    },
    accepts: [
      {
        scheme: 'exact-transfer',
        network: cfg.network,
        asset: cfg.asset,
        amount,
        payTo,
        maxTimeoutSeconds: cfg.orderTtlSeconds,
        extra: { name: 'USD Coin', decimals: cfg.decimals, chainId: chainIdFor(cfg.network) },
      },
    ],
    extensions: { orderId },
  };
}

/** Cryptographically-random order id (128 bits). Not written on-chain — it seeds
 *  the per-order address derivation (see deriveOrderAddress). */
export function generateOrderId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// secp256k1 curve order n — used to reduce the per-order tweak scalar.
const SECP256K1_ORDER = secp256k1.Point.Fn.ORDER;
// Domain separation prefix for the per-order address derivation.
const DERIVATION_DOMAIN = 'x402-order-v1';

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Normalize a master public key hex to raw (0x-stripped, lowercase) form, or null
 *  when it is not a valid secp256k1 point (wrong length / not on curve). */
function normalizeMasterPub(raw: string | undefined): string | null {
  if (!raw) return null;
  const hex = raw.trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{66}$/.test(hex) && !/^[0-9a-f]{130}$/.test(hex)) return null;
  try {
    secp256k1.Point.fromHex(hex).assertValidity();
  } catch {
    return null;
  }
  return hex;
}

/**
 * Derive a fresh, per-order recipient address from the merchant master PUBLIC key
 * + the 128-bit secret order id. Non-hardened child derivation:
 *
 *   tweak     = keccak256("x402-order-v1" ‖ orderId ‖ productId ‖ network) mod n
 *   child_pub = master_pub + tweak·G
 *   address   = last 20 bytes of keccak256(uncompressed child_pub)
 *
 * The worker never sees the master private key; it only needs the public key.
 * The merchant sweeps a child offline with child_sk = (master_sk + tweak) mod n,
 * so funds sent to any derived address are recoverable. Because the address is
 * seeded by the 128-bit order id, a paid tx for one order can never satisfy
 * another order (collision ~2^128), which closes the old price+4-digit-nonce hole.
 */
export function deriveOrderAddress(
  masterPubHex: string,
  orderId: string,
  productId: string,
  network: string,
): string {
  const seed = new TextEncoder().encode(
    `${DERIVATION_DOMAIN}\n${orderId}\n${productId}\n${network}`,
  );
  const tweak = BigInt('0x' + bytesToHex(keccak_256(seed))) % SECP256K1_ORDER;
  const child = secp256k1.Point.fromHex(masterPubHex).add(secp256k1.Point.BASE.multiply(tweak));
  const childPub = child.toBytes(false); // uncompressed: 0x04 ‖ x ‖ y
  return '0x' + bytesToHex(keccak_256(childPub.slice(1)).slice(-20));
}

/** UTF-8-safe base64 encode (the PAYMENT-REQUIRED header value). */
export function b64Json(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

interface JsonRpcReceipt {
  status?: string;
  blockNumber?: string;
  blockHash?: string;
  transactionHash?: string;
  to?: string | null;
  logs?: Array<{
    address?: string;
    topics?: string[];
    data?: string;
    removed?: boolean;
  }>;
}

interface TransferDecode {
  matched: boolean;
  value: bigint;
  payer: string | null;
}

/** Strict 32-byte (66-char) hex word, as an ERC-20 Transfer topic/data word must be. */
const WORD = /^0x[0-9a-fA-F]{64}$/;

function isWord(x: unknown): x is string {
  return typeof x === 'string' && WORD.test(x);
}

/** Decode a Transfer event from a receipt and require it pays EXACTLY the expected
 *  amount to the given payTo address. Exact match (not >=) is deliberate. The
 *  binding is the per-order recipient address: payTo is the order's own derived
 *  address, so a matching transfer can only have been made for that order. */
export function decodeTransfer(
  receipt: JsonRpcReceipt,
  asset: string,
  payTo: string,
  expectedAmount: bigint,
): TransferDecode {
  const logs = receipt.logs ?? [];
  for (const log of logs) {
    if (!log || log.removed) continue;
    if ((log.address ?? '').toLowerCase() !== asset.toLowerCase()) continue;
    const topics = log.topics ?? [];
    // Require a well-formed Transfer(address,address,uint256): 3 topics + 1 data word.
    const t0 = topics[0];
    const t1 = topics[1];
    const t2 = topics[2];
    if (!isWord(t0) || t0.toLowerCase() !== TRANSFER_TOPIC.toLowerCase()) continue;
    if (!isWord(t1) || !isWord(t2)) continue;
    if (!isWord(log.data)) continue;
    const to = addressFromTopic(t2);
    if (to.toLowerCase() !== payTo.toLowerCase()) continue;
    const payer = addressFromTopic(t1);
    const value = parseBigInt(log.data);
    if (value === expectedAmount) {
      return { matched: true, value, payer };
    }
  }
  return { matched: false, value: 0n, payer: null };
}

function addressFromTopic(topic: string): string {
  return '0x' + topic.slice(-40);
}

function parseBigInt(hex?: string): bigint {
  try {
    return BigInt(hex && hex !== '0x' ? hex : '0x0');
  } catch {
    return 0n;
  }
}

/** True for a valid JSON-RPC hex quantity (e.g. block numbers: 0x0, 0x1a2b). */
function isHexQuantity(v: unknown): v is string {
  return typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v);
}

export interface VerifyResult {
  /** Unix seconds of the tx's block (both providers agreed), when known. */
  blockTimestamp?: number;
  ok: boolean;
  status: 'paid' | 'failed' | 'pending' | 'wrong_payment';
  confirmations: number;
  payer: string | null;
  value: string;
  message?: string;
}

function rpcBody(method: string, params: unknown[]): string {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** One JSON-RPC call with a hard timeout. Throws on non-2xx, RPC error, or timeout. */
async function rpcCallOnce(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const resp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rpcBody(method, params),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`RPC ${resp.status}`);
    const data = (await resp.json()) as { result?: unknown; error?: { message?: string } };
    if (data.error) throw new Error(data.error.message ?? 'RPC error');
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

/** One JSON-RPC call to ONE host, with a single transient-failure retry. */
async function rpcCallRetry(url: string, method: string, params: unknown[]): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await rpcCallOnce(url, method, params);
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await sleep(250 * attempt);
    }
  }
  throw lastErr;
}

/**
 * Build one provider view from a failover pool, PINNED to a single host (R-03).
 * Every call of the view (chainId, receipt, head, finality block, tx block) goes
 * to the same URL, so the eth_chainId assertion covers every byte of data the
 * view contributes. If that host fails mid-view, the WHOLE view restarts on the
 * next URL (re-asserting eth_chainId there). A host answering the wrong chain id
 * aborts immediately (fail closed: misconfiguration or a lying node).
 */
async function pinnedProviderView(cfg: X402Config, txHash: string, pool: string[]): Promise<ProviderView> {
  const urls = pool.filter((u) => !!u);
  let lastErr: unknown = new Error('No RPC endpoint configured.');
  for (const url of urls) {
    try {
      return await providerView(cfg, txHash, (m, a) => rpcCallRetry(url, m, a));
    } catch (err) {
      if (err instanceof ChainMismatch) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Verify an on-chain USDC transfer to the order's recipient address. `payTo` and
 * `asset` are the order's recorded values (not current env), so verification is
 * bound to what the challenge actually showed the payer. Requires the tx to be
 * mined successfully, the receipt to reference the asset contract, and a Transfer
 * event paying exactly `expectedAmountAtomic` to `payTo`, with minConfirmations.
 */
export async function verifyTransfer(
  cfg: X402Config,
  txHash: string,
  expectedAmountAtomic: string,
  payTo: string,
  asset: string,
): Promise<VerifyResult> {
  if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
    return { ok: false, status: 'failed', confirmations: 0, payer: null, value: '0', message: 'Malformed tx hash.' };
  }
  const expectedAmount = BigInt(expectedAmountAtomic);

  // Both providers are queried independently and BOTH must be reachable, on the
  // right chain, and agree. Any provider error fails closed as 503 (retryable),
  // never as a false "paid" (X11, X4).
  let p: ProviderView;
  let v: ProviderView;
  try {
    p = await pinnedProviderView(cfg, txHash, [cfg.rpcUrl, ...cfg.rpcFallbackUrls]);
  } catch (err) {
    if (err instanceof ChainMismatch) throw chainMismatch(cfg, 'primary', err.got);
    logError({ event: 'x402.rpc_error', network: cfg.network, message: err instanceof Error ? err.message : String(err) });
    throw upstream('Blockchain verification is temporarily unavailable.');
  }
  try {
    v = await pinnedProviderView(cfg, txHash, cfg.verifyUrls);
  } catch (err) {
    if (err instanceof ChainMismatch) throw chainMismatch(cfg, 'verifier', err.got);
    logError({ event: 'x402.rpc_verify_unavailable', network: cfg.network, message: err instanceof Error ? err.message : String(err) });
    throw upstream('Blockchain verification is temporarily unavailable (cross-check provider).');
  }

  const receipt = p.receipt;
  if (!receipt) {
    if (v.receipt) logWarn({ event: 'x402.rpc_primary_lagging', network: cfg.network });
    return { ok: false, status: 'pending', confirmations: 0, payer: null, value: '0', message: 'Transaction not found yet.' };
  }
  if (!v.receipt) {
    // Fail closed: the independent provider cannot see this tx (lag or forgery).
    logWarn({ event: 'x402.rpc_verify_missing_receipt', network: cfg.network });
    return { ok: false, status: 'pending', confirmations: 0, payer: null, value: '0', message: 'Transaction not yet visible to the cross-check provider.' };
  }
  if ((receipt.status ?? '') !== '0x1') {
    return { ok: false, status: 'failed', confirmations: 0, payer: null, value: '0', message: 'Transaction reverted.' };
  }
  if (!isHexQuantity(receipt.blockNumber)) {
    return { ok: false, status: 'failed', confirmations: 0, payer: null, value: '0', message: 'Receipt is missing a valid block number.' };
  }
  if (!isHexQuantity(p.latest) || !isHexQuantity(v.latest) || !isHexQuantity(p.safe) || !isHexQuantity(v.safe)) {
    return { ok: false, status: 'failed', confirmations: 0, payer: null, value: '0', message: 'Could not read the current block number.' };
  }

  // R-04: each side's receipt must be FOR this tx and belong to the very block
  // whose hash/timestamp that side reported (closes the receipt-vs-block reorg race).
  const want = txHash.toLowerCase();
  const bound = (view: ProviderView, r: JsonRpcReceipt) =>
    typeof r.transactionHash === 'string' &&
    r.transactionHash.toLowerCase() === want &&
    typeof r.blockHash === 'string' &&
    view.blockHash !== null &&
    r.blockHash.toLowerCase() === view.blockHash;
  if (!bound(p, receipt) || !bound(v, v.receipt)) {
    logError({ event: 'x402.rpc_receipt_unbound', network: cfg.network });
    return { ok: false, status: 'failed', confirmations: 0, payer: null, value: '0', message: 'Receipt is not bound to this transaction/block; verification failed closed.' };
  }
  const dec = decodeTransfer(receipt, asset, payTo, expectedAmount);
  const dec2 = decodeTransfer(v.receipt, asset, payTo, expectedAmount);
  const envOk =
    (v.receipt.status ?? '') === (receipt.status ?? '') &&
    v.receipt.blockNumber === receipt.blockNumber &&
    p.blockTs !== null &&
    p.blockTs === v.blockTs &&
    p.blockHash === v.blockHash &&
    (receipt.blockHash ?? '').toLowerCase() === (v.receipt.blockHash ?? '').toLowerCase() &&
    (receipt.transactionHash ?? '').toLowerCase() === (v.receipt.transactionHash ?? '').toLowerCase();
  const payerSame = (dec.payer ?? '').toLowerCase() === (dec2.payer ?? '').toLowerCase();
  if (!envOk || dec.matched !== dec2.matched || dec.value !== dec2.value || !payerSame) {
    logError({ event: 'x402.rpc_disagreement', network: cfg.network });
    return { ok: false, status: 'failed', confirmations: 0, payer: null, value: '0', message: 'RPC providers disagreed on the transaction; verification failed closed.' };
  }

  const block = BigInt(receipt.blockNumber);
  // Count only what BOTH providers have: the lower head and the lower safe block.
  const latest = minBig(BigInt(p.latest), BigInt(v.latest));
  const safe = minBig(BigInt(p.safe), BigInt(v.safe));
  if (latest < block) {
    return { ok: false, status: 'pending', confirmations: 0, payer: dec.payer, value: dec.value.toString(), message: 'Block not yet seen by both providers.' };
  }
  const confirmations = Number(latest - block + 1n);
  const blockTimestamp = p.blockTs ?? undefined;

  if (!dec.matched) {
    return {
      ok: false,
      status: 'wrong_payment',
      confirmations,
      payer: dec.payer,
      value: dec.value.toString(),
      blockTimestamp,
      message: 'No matching USDC transfer to the merchant address found for the required amount.',
    };
  }
  if (confirmations < cfg.minConfirmations || block > safe) {
    return {
      ok: false,
      status: 'pending',
      confirmations,
      payer: dec.payer,
      value: dec.value.toString(),
      blockTimestamp,
      message:
        block > safe
          ? `Payment observed (${confirmations} confirmations) but its block is not yet '${cfg.finalityTag}'.`
          : `Payment observed but not yet confirmed (${confirmations}/${cfg.minConfirmations}).`,
    };
  }
  return { ok: true, status: 'paid', confirmations, payer: dec.payer, value: dec.value.toString(), blockTimestamp };
}

interface ProviderView {
  receipt: JsonRpcReceipt | null;
  latest: unknown;
  safe: unknown;
  blockTs: number | null;
  blockHash: string | null;
}

class ChainMismatch extends Error {
  constructor(public got: string) {
    super('chain id mismatch');
  }
}

function chainMismatch(cfg: X402Config, side: string, got: string) {
  logError({ event: 'x402.chain_id_mismatch', network: cfg.network, side, expected: cfg.chainIdHex, got: String(got).slice(0, 18) });
  return upstream('Blockchain verification is temporarily unavailable (wrong chain).');
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** One provider's view: chainId assert, receipt, head, finality-tag block, and the
 *  tx block's timestamp/hash. Throws on any transport/RPC error. */
async function providerView(
  cfg: X402Config,
  txHash: string,
  call: (method: string, params: unknown[]) => Promise<unknown>,
): Promise<ProviderView> {
  const chainId = await call('eth_chainId', []);
  if (typeof chainId !== 'string' || chainId.toLowerCase() !== cfg.chainIdHex) {
    throw new ChainMismatch(String(chainId));
  }
  const receipt = (await call('eth_getTransactionReceipt', [txHash])) as JsonRpcReceipt | null;
  if (!receipt) return { receipt: null, latest: null, safe: null, blockTs: null, blockHash: null };
  const latest = await call('eth_blockNumber', []);
  const safeBlock = (await call('eth_getBlockByNumber', [cfg.finalityTag, false])) as { number?: string } | null;
  let blockTs: number | null = null;
  let blockHash: string | null = null;
  if (isHexQuantity(receipt.blockNumber)) {
    const b = (await call('eth_getBlockByNumber', [receipt.blockNumber, false])) as { timestamp?: string; hash?: string } | null;
    if (b && isHexQuantity(b.timestamp)) blockTs = Number(BigInt(b.timestamp));
    blockHash = typeof b?.hash === 'string' ? b.hash.toLowerCase() : null;
  }
  return { receipt, latest, safe: safeBlock?.number ?? null, blockTs, blockHash };
}

const R2_KEY_RE = /^[a-z0-9][a-z0-9-]{1,80}$/;

/** Pre-challenge inventory guard: true when the product zip exists in R2.
 *  Fail closed when storage is absent or inventory cannot be checked: never
 *  invite a payment that cannot currently be fulfilled. Paid proof paths skip this guard. */
export async function productZipPresent(env: Env, p: CatalogProduct): Promise<boolean> {
  if (!env.PRODUCTS) return false;
  const key = `${p.store}/${p.slug}.zip`;
  if (!R2_KEY_RE.test(p.store) || !R2_KEY_RE.test(p.slug)) return false;
  try {
    return (await env.PRODUCTS.head(key)) != null;
  } catch {
    return false;
  }
}

/** Stream a paid product zip from R2 (mirrors the /api/download failover shape). */
export async function streamProductZip(env: Env, p: CatalogProduct): Promise<Response> {
  if (!env.PRODUCTS) throw upstream('Product storage is not configured.');
  const key = `${p.store}/${p.slug}.zip`;
  if (!R2_KEY_RE.test(p.store) || !R2_KEY_RE.test(p.slug)) {
    throw notFound('Invalid product identity.');
  }
  const obj = await env.PRODUCTS.get(key);
  if (!obj) {
    throw notFound('Product file not found. Contact support@datanest-stores.com.', { key });
  }
  const headers = new Headers();
  headers.set('Content-Type', 'application/zip');
  headers.set('Content-Disposition', `attachment; filename="${p.slug}.zip"`);
  headers.set('Cache-Control', 'private, no-store');
  if (obj.size) headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

// Durable, Supabase-independent order ledger written to R2 under this prefix.
// Each order is keyed by its SECRET order id and records the order's OWN derived
// recipient address (pay_to) + the exact price (amount_atomic). The order id is
// never written on-chain, so a third party who watches the transfer has the tx
// hash but not the order id — and cannot derive the address or replay.
const ORDER_PREFIX = 'x402-orders/';

export interface X402Order {
  order_id: string;
  product_id: string;
  store: string;
  slug: string;
  price_usd: number;
  amount_atomic: string; // exact price (no nonce — uniqueness comes from pay_to)
  asset: string;
  network: string;
  pay_to: string; // per-order derived recipient address
  status: 'pending' | 'paid';
  tx_hash?: string;
  payer?: string | null;
  /** Payer address the client declared at challenge time (finding #12). */
  payer_declared?: string | null;
  confirmations?: number;
  created_at: string;
  /** When a pending order stops being verifiable (finding #8). */
  expires_at?: string;
  paid_at?: string;
  /** Number of re-downloads served after the initial paid delivery (R-06). */
  redownloads?: number;
}

function orderKey(orderId: string): string {
  return `${ORDER_PREFIX}${orderId}.json`;
}

/** The store holding the x402 order ledger: a dedicated private bucket when bound
 *  (X402_ORDERS_R2), else the shared PRODUCTS bucket (finding #5). */
function orderBucket(env: Env): R2Bucket | null {
  return env.X402_ORDERS_R2 ?? env.PRODUCTS ?? null;
}

/** Persist an order record. Returns true on a durable write and false when the
 *  ledger is unavailable or the write failed. The caller MUST fail closed on
 *  false so a challenge is never handed out without a recoverable order record
 *  (finding #7). */
export async function writeOrder(env: Env, order: X402Order): Promise<boolean> {
  const bucket = orderBucket(env);
  if (!bucket) return false;
  try {
    await bucket.put(orderKey(order.order_id), JSON.stringify(order), {
      httpMetadata: { contentType: 'application/json' },
    });
    return true;
  } catch {
    // Truncate the bearer order id in logs (see finding #6) — never log it whole.
    logWarn({ event: 'x402.order_write_failed', order_id_prefix: order.order_id.slice(0, 8) });
    return false;
  }
}

/** Read an order by its secret id, or null if missing/malformed. */
export async function readOrder(env: Env, orderId: string): Promise<X402Order | null> {
  const bucket = orderBucket(env);
  if (!bucket) return null;
  if (!/^[0-9a-f]{16,64}$/.test(orderId)) return null;
  try {
    const obj = await bucket.get(orderKey(orderId));
    if (!obj) return null;
    return JSON.parse(await obj.text()) as X402Order;
  } catch {
    return null;
  }
}
