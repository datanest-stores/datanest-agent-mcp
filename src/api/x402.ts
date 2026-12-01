// x402 HTTP routes. Self-custody, on-chain USDC — no Stripe, no facilitator.
//
//   GET /api/x402/products/:idOrSlug
//     - without proof  -> 402 + PAYMENT-REQUIRED header (v2 challenge) + a NEW
//       order with its OWN derived recipient address + a secret order id
//       (X402-Order-Id header).
//     - with PAYMENT-SIGNATURE: <tx-hash> + X402-Order-Id: <id>
//       -> verify an on-chain Transfer of EXACTLY the order's price to that
//          order's derived address -> deliver the product zip + PAYMENT-RESPONSE.
//
// Replay binding: the proof (tx hash) is public on-chain, so it is NOT trusted
// alone. Delivery requires (a) the secret order id (known only to the payer) AND
// (b) a transfer to that order's OWN derived recipient address (seeded by the
// order id + the merchant master public key). A payment made for one order can
// never satisfy another order (address collision ~2^128), so cross-product /
// cross-order replay is infeasible and a third party who only watched the chain
// has neither the order id nor the target address.

import type { Env } from '../types.js';
import { AgentError, notSellable } from '../service/errors.js';
import { catalog } from '../service/catalog.js';
import type { CatalogProduct } from '../types.js';
import {
  x402Config,
  buildChallenge,
  b64Json,
  verifyTransfer,
  streamProductZip,
  productZipPresent,
  generateOrderId,
  deriveOrderAddress,
  usdcAtomicAmount,
  writeOrder,
  readOrder,
  X402_EXPIRY_GRACE_SECONDS,
  X402_MAX_REDOWNLOADS,
  X402_REDOWNLOAD_WINDOW_SECONDS,
  type X402Order,
  type VerifyResult,
} from '../service/x402.js';
import { corsHeaders } from './cors.js';
import { enforceRateLimit, clientIp } from '../service/ratelimit.js';
import { logError, logInfo, logWarn } from '../service/logging.js';

const X402_PREFIX = '/api/x402';

// Header name constant kept literal so casing matches the x402 v2 convention.
const PAYMENT_REQUIRED_HEADER_NAME = 'PAYMENT-REQUIRED';

const EXPOSE_HEADERS = 'PAYMENT-REQUIRED, PAYMENT-SIGNATURE, PAYMENT-RESPONSE, X402-Order-Id';

// 0x + 40 hex chars — an Ethereum address. Used to validate a client-declared payer.
const PAYER_RE = /^0x[0-9a-fA-F]{40}$/;

/** Parse an optional X402-Payer header. Returns the lowercased address when valid,
 *  or null when absent/empty OR malformed. The caller distinguishes "present but
 *  malformed" (must 400) from "absent" (no binding) by also checking the raw header. */
function parsePayer(raw: string | null): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v) return null;
  return PAYER_RE.test(v) ? v.toLowerCase() : null;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function challengeResponse(
  req: Request,
  env: Env,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Access-Control-Expose-Headers': EXPOSE_HEADERS,
    [PAYMENT_REQUIRED_HEADER_NAME]: b64Json(payload),
    ...corsHeaders(req, env, false),
    ...extraHeaders,
  };
  return new Response(JSON.stringify(payload, null, 2), { status: 402, headers });
}

export async function handleX402Request(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith(X402_PREFIX)) return null;

  const cfg = x402Config(env);

  // Preflight.
  if (req.method === 'OPTIONS') {
    const headers: Record<string, string> = {
      ...corsHeaders(req, env, true),
      'Access-Control-Expose-Headers': EXPOSE_HEADERS,
    };
    return new Response(null, { status: 204, headers });
  }

  // Capability/info endpoint (public discovery of the configured payment terms).
  if (path === X402_PREFIX || path === `${X402_PREFIX}/`) {
    if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
    return json(
      cfg
        ? {
            protocol: 'x402',
            version: 2,
            enabled: true,
            network: cfg.network,
            asset: cfg.asset,
            asset_decimals: cfg.decimals,
            pay_to: cfg.payTo,
            min_confirmations: cfg.minConfirmations,
            payment_header: PAYMENT_REQUIRED_HEADER_NAME,
            proof_header: 'PAYMENT-SIGNATURE',
            order_header: 'X402-Order-Id',
            product_route: `${X402_PREFIX}/products/{id_or_slug}`,
          }
        : { protocol: 'x402', enabled: false },
      200,
    );
  }

  const m = path.match(/^\/api\/x402\/products\/(.+)$/);
  if (m && req.method === 'GET') {
    return handleProduct(req, env, m[1]!, cfg);
  }

  return json({ error: 'Unknown x402 route.', routes: [`${X402_PREFIX}/products/{id_or_slug}`] }, 404);
}

async function handleProduct(
  req: Request,
  env: Env,
  idOrSlug: string,
  cfg: ReturnType<typeof x402Config>,
): Promise<Response> {
  if (!cfg) {
    return json({ error: 'x402 payments are not configured for this store.', code: 'x402_disabled' }, 503);
  }

  let product;
  try {
    product = catalog.resolve(decodeURIComponent(idOrSlug));
  } catch (err) {
    if (err instanceof AgentError) return json({ error: err.message, code: err.code }, err.status);
    if (err instanceof URIError) return json({ error: 'Malformed product id.', code: 'bad_request' }, 400);
    throw err;
  }

  if (!product.agent_sellable) {
    const e = notSellable(`Product "${product.product_id}" is not available for machine purchase.`);
    return json({ error: e.message, code: e.code, verification_status: product.verification_status }, e.status);
  }
  if (typeof product.price_usd !== 'number' || !Number.isFinite(product.price_usd) || product.price_usd <= 0) {
    return json({ error: 'This product has no fixed price and cannot be purchased via x402.', code: 'no_fixed_price' }, 422);
  }

  const resourceUrl = `${env.PUBLIC_BASE_URL ?? 'https://datanest-stores.com'}${X402_PREFIX}/products/${encodeURIComponent(product.product_id)}`;
  const proof = (req.headers.get('PAYMENT-SIGNATURE') ?? '').trim();

  // ------------------------------------------------------------------
  // Challenge path (no proof): mint a fresh order with its own derived
  // recipient address + a secret order id. The challenge is rate-limited so an
  // attacker cannot farm free challenges to search for collisions.
  // ------------------------------------------------------------------
  if (!proof) {
    if (!(await productZipPresent(env, product))) {
      return json({ error: 'Product file is currently unavailable for delivery.', code: 'product_unavailable' }, 503);
    }
    try {
      await enforceRateLimit(env, 'x402_challenge', clientIp(req));
    } catch (err) {
      if (err instanceof AgentError) return json({ error: err.message, code: err.code }, err.status);
      throw err;
    }
    // Optional payer binding (finding #12): a client MAY declare its wallet address
    // now; when present it is recorded and the Transfer's `from` must match at verify.
    const payerHeader = req.headers.get('X402-Payer');
    const payerDeclared = parsePayer(payerHeader);
    if (payerHeader && payerHeader.trim() && !payerDeclared) {
      return json({ error: 'Malformed X402-Payer header (expected 0x + 40 hex chars).', code: 'bad_request' }, 400);
    }
    const orderId = generateOrderId();
    const payTo = deriveOrderAddress(cfg.masterPub, orderId, product.product_id, cfg.network);
    const amount = usdcAtomicAmount(product.price_usd, cfg.decimals);
    const order: X402Order = {
      order_id: orderId,
      product_id: product.product_id,
      store: product.store,
      slug: product.slug,
      price_usd: product.price_usd,
      amount_atomic: amount,
      asset: cfg.asset,
      network: cfg.network,
      pay_to: payTo,
      status: 'pending',
      payer_declared: payerDeclared,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + cfg.orderTtlSeconds * 1000).toISOString(),
    };
    // Fail closed (finding #7): never hand out a challenge whose order record could
    // not be durably written — otherwise the payer's on-chain funds would be orphaned
    // on a 404 at verify time. The amount + address are deterministic in
    // (orderId, product, network, masterPub), so a transient write failure is
    // retry-safe rather than silently lost.
    if (!(await writeOrder(env, order))) {
      return json({ error: 'Could not record the order. Please retry.', code: 'order_write_failed' }, 503);
    }
    logInfo({ event: 'x402.challenge', product_id: product.product_id, order_id_prefix: orderId.slice(0, 8), amount_atomic: amount });
    const resp = challengeResponse(
      req,
      env,
      { ...(buildChallenge(product, cfg, resourceUrl, amount, payTo, orderId) as unknown as Record<string, unknown>), order_id: orderId },
    );
    resp.headers.set('X402-Order-Id', orderId);
    return resp;
  }

  // ------------------------------------------------------------------
  // Verify path: require the secret order id and a transfer to the order's OWN
  // derived address for the exact price.
  // ------------------------------------------------------------------
  const orderId = (req.headers.get('X402-Order-Id') ?? '').trim();
  if (!orderId) {
    return json({ error: 'Missing X402-Order-Id header. Request the product without proof to get a challenge.', code: 'missing_order_id' }, 400);
  }
  const order = await readOrder(env, orderId);
  if (!order) {
    return json({ error: 'Order not found. Request the product without proof to get a fresh challenge.', code: 'order_not_found' }, 404);
  }
  if (order.product_id !== product.product_id) {
    return json({ error: 'Order does not match this product.', code: 'order_mismatch' }, 400);
  }

  // Expiry (finding #8 / X15): judged by the tx's BLOCK time, not verify time.
  // A pending order past expiry is still verified within a grace window (a buyer
  // who paid at t=890s and verifies at t=905s must not be stranded); beyond the
  // grace window it is rejected before any RPC work. Paid orders stay
  // re-downloadable regardless of age.
  const expiresMs = order.expires_at ? Date.parse(order.expires_at) : NaN;
  const pastExpiry = order.status !== 'paid' && Number.isFinite(expiresMs) && expiresMs < Date.now();
  // R-07: beyond the grace window we no longer 410 blindly — a buyer whose paid
  // ledger write failed (X20) would be stranded forever. Instead the proof is
  // still verified (tightly rate-limited) and accepted ONLY when the tx was mined
  // before expires_at; anything else is 410 below.
  const beyondGrace = pastExpiry && Date.now() - expiresMs > X402_EXPIRY_GRACE_SECONDS * 1000;
  if (beyondGrace && !/^0x[0-9a-fA-F]{64}$/.test(proof)) {
    return json({ error: 'Order expired. Request the product without proof to get a fresh challenge.', code: 'order_expired' }, 410);
  }

  if (order.status === 'paid') {
    if (order.tx_hash && order.tx_hash === proof.toLowerCase()) {
      // Idempotent re-download for the same settled order (R-06): rate-limited per
      // IP and capped per order (count + age), since order_id + tx is a bearer link.
      try {
        await enforceRateLimit(env, 'x402_redownload', clientIp(req));
      } catch (err) {
        if (err instanceof AgentError) return json({ error: err.message, code: err.code }, err.status);
        throw err;
      }
      const paidMs = order.paid_at ? Date.parse(order.paid_at) : NaN;
      if (Number.isFinite(paidMs) && Date.now() - paidMs > X402_REDOWNLOAD_WINDOW_SECONDS * 1000) {
        return json({ error: 'Re-download window has ended. Contact support@datanest-stores.com with your order id.', code: 'redownload_expired' }, 410);
      }
      const used = order.redownloads ?? 0;
      if (used >= X402_MAX_REDOWNLOADS) {
        return json({ error: 'Re-download limit reached for this order. Contact support@datanest-stores.com with your order id.', code: 'redownload_limit' }, 410);
      }
      order.redownloads = used + 1;
      if (!(await writeOrder(env, order))) {
        // Fail closed: an unrecorded re-download would make the cap unenforceable.
        return json({ error: 'Could not record the download. Please retry.', code: 'order_write_failed' }, 503);
      }
      return deliverProduct(req, env, product, order, { ok: true, status: 'paid', confirmations: order.confirmations ?? 0, payer: order.payer ?? null, value: order.amount_atomic });
    }
    return json({ error: 'Order already settled with a different transaction.', code: 'order_settled' }, 409);
  }

  if (beyondGrace) {
    try {
      await enforceRateLimit(env, 'x402_late_verify', clientIp(req));
    } catch (err) {
      if (err instanceof AgentError) return json({ error: err.message, code: err.code }, err.status);
      throw err;
    }
  }

  // Payment proof path makes external RPC calls — rate-limit it so a caller can't
  // exhaust Worker subrequests / the RPC quota with random hashes.
  try {
    await enforceRateLimit(env, 'x402', clientIp(req));
  } catch (err) {
    if (err instanceof AgentError) return json({ error: err.message, code: err.code }, err.status);
    throw err;
  }

  let result: VerifyResult;
  try {
    result = await verifyTransfer(cfg, proof, order.amount_atomic, order.pay_to, order.asset);
  } catch (err) {
    if (err instanceof AgentError) return json({ error: err.message, code: err.code }, err.status);
    throw err;
  }

  if (Number.isFinite(expiresMs)) {
    const minedAfterExpiry = result.blockTimestamp !== undefined && result.blockTimestamp * 1000 > expiresMs;
    if (result.ok && minedAfterExpiry) {
      // Funds sit at the order's derived address (recoverable offline) — alert so
      // ops can refund/fulfil manually; never auto-deliver an expired price quote.
      logWarn({ event: 'x402.paid_after_expiry', product_id: product.product_id, order_id_prefix: orderId.slice(0, 8) });
      return json({ error: 'Payment was mined after the order expired. Contact support@datanest-stores.com with your order id for a refund or manual fulfilment.', code: 'paid_after_expiry' }, 410);
    }
    if (!result.ok && (beyondGrace || (pastExpiry && result.status !== 'pending'))) {
      return json({ error: 'Order expired. Request the product without proof to get a fresh challenge.', code: 'order_expired' }, 410);
    }
  }

  if (result.ok) {
    // Payer binding (finding #12): if the client declared its address at challenge
    // time, the Transfer's `from` must match. A payment from any other sender is
    // rejected so a payment cannot be attributed to (or replayed by) the wrong buyer.
    if (order.payer_declared && result.payer && result.payer.toLowerCase() !== order.payer_declared.toLowerCase()) {
      logWarn({ event: 'x402.payer_mismatch', product_id: product.product_id, order_id_prefix: orderId.slice(0, 8) });
      return json({ error: 'Payment sender does not match the declared payer.', code: 'payer_mismatch' }, 409);
    }
    order.status = 'paid';
    order.tx_hash = proof.toLowerCase();
    order.payer = result.payer;
    order.confirmations = result.confirmations;
    order.paid_at = new Date().toISOString();
    if (!(await writeOrder(env, order))) {
      // Delivery still proceeds (the buyer paid); the ledger stays 'pending' so a
      // re-verify with the same tx re-delivers. Alert for reconciliation.
      logError({ event: 'x402.order_paid_write_failed', product_id: product.product_id, order_id_prefix: orderId.slice(0, 8) });
    }
    logInfo({ event: 'x402.order_paid', product_id: product.product_id, order_id_prefix: orderId.slice(0, 8), confirmations: result.confirmations });
    return deliverProduct(req, env, product, order, result);
  }

  // Not (yet) paid: re-issue the challenge for the SAME order (same address + amount).
  logInfo({ event: 'x402.not_paid', product_id: product.product_id, order_id_prefix: orderId.slice(0, 8), status: result.status });
  const resp = challengeResponse(
    req,
    env,
    {
      ...(buildChallenge(product, cfg, resourceUrl, order.amount_atomic, order.pay_to, orderId) as unknown as Record<string, unknown>),
      order_id: orderId,
      payment_status: result.status,
      confirmations: result.confirmations,
      message: result.message ?? 'Payment not yet confirmed.',
    },
    { 'X402-Payment-Status': result.status },
  );
  resp.headers.set('X402-Order-Id', orderId);
  return resp;
}

function deliverProduct(
  req: Request,
  env: Env,
  product: CatalogProduct,
  order: X402Order,
  result: VerifyResult,
): Promise<Response> {
  return streamProductZip(env, product).then((resp) => {
    const headers = new Headers(resp.headers);
    const settled = b64Json({
      settled: true,
      tx_hash: order.tx_hash ?? null,
      order_id: order.order_id,
      product_id: product.product_id,
      amount_atomic: order.amount_atomic,
      confirmations: result.confirmations,
    });
    headers.set('PAYMENT-RESPONSE', settled);
    for (const [k, v] of Object.entries(corsHeaders(req, env, false))) headers.set(k, v);
    headers.set('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    return new Response(resp.body, { status: 200, headers });
  });
}
