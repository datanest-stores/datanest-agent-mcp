// R2 download failover — serves a paid customer their product zip WITHOUT any
// Supabase dependency. The paid Stripe Checkout Session is the entitlement proof.
//
//   GET /api/download?session_id=cs_live_xxx  -> 302-less stream of the zip
//
// Safety model:
//   * Only a session whose payment_status === 'paid' (or status 'complete') is served.
//   * The product identity comes from the session's OWN metadata (product_slug +
//     niche_key/store), falling back to the expanded line-item product metadata.
//     The Stripe account is shared with other empires (e.g. precisioncalc
//     subscriptions); those sessions carry no product_slug/store and therefore
//     resolve to nothing -> 404. No cross-empire leakage.
//   * The R2 key is ALWAYS store-scoped ("<store>/<slug>.zip"). Slugs collide
//     across stores (web-templates & coverage-vault both have `pro-bundle`), so a
//     bare-slug lookup could ship the WRONG product. Store-scoping makes that
//     structurally impossible.
//   * No download counter / expiry: a valid paid session can always re-download.

import type { Env } from '../types.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,80}$/;

// Deleted/renamed stores whose payment links are still live.
const STORE_REMAP: Record<string, string> = { 'data-pipeline': 'data-engineering' };

// Browser origins allowed to fetch this endpoint cross-origin (the storefront itself).
const ALLOWED_DOWNLOAD_ORIGINS = new Set(['https://datanest-stores.com']);
const DOWNLOAD_CORS_BASE: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

/** CORS headers for the download endpoint: echo an allowlisted Origin. */
function downloadCors(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const headers: Record<string, string> = { ...DOWNLOAD_CORS_BASE };
  if (origin && ALLOWED_DOWNLOAD_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

// R2 fulfillment markers live under this prefix, keyed by Stripe session id.
// They are the durable, Supabase-independent proof that an order was delivered
// via this failover, so an external fulfillment monitor does not mis-flag an
// R2-served order as UNFULFILLED (it has no Supabase `purchases` row).
const MARKER_PREFIX = 'fulfillments/';

function markerKey(sessionId: string): string {
  return `${MARKER_PREFIX}${sessionId}.json`;
}

/** The store holding fulfillment markers: a dedicated private bucket when bound
 *  (X402_FULFILLMENTS_R2), else the shared PRODUCTS bucket (finding #5). */
function fulfillmentBucket(env: Env): R2Bucket | null {
  return env.X402_FULFILLMENTS_R2 ?? env.PRODUCTS ?? null;
}

/** SHA-256 of the customer email (finding #5): markers store a pseudonymous hash,
 *  never the plaintext PII. Returns null when no email is present. */
function hashEmail(email: unknown): string | null {
  if (typeof email !== 'string' || !email) return null;
  return bytesToHex(sha256(new TextEncoder().encode(email.toLowerCase().trim())));
}

interface Resolved {
  store: string;
  slug: string;
}

function pickIdentity(meta: Record<string, unknown> | undefined | null): Resolved | null {
  if (!meta) return null;
  const slug = (meta.product_slug ?? meta.slug) as string | undefined;
  const store = (meta.niche_key ?? meta.store ?? meta.niche) as string | undefined;
  if (!slug || !store) return null;
  const eff = STORE_REMAP[store] ?? store;
  if (!SLUG_RE.test(slug) || !SLUG_RE.test(eff)) return null;
  return { store: eff, slug };
}

function json(body: unknown, status: number, cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
}

export async function handleR2Download(req: Request, env: Env, url: URL): Promise<Response> {
  const cors = downloadCors(req);
  const j = (body: unknown, status: number): Response => json(body, status, cors);

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'GET') return j({ error: 'Method not allowed' }, 405);

  const sessionId = url.searchParams.get('session_id') ?? '';
  if (!SESSION_RE.test(sessionId)) {
    return j({ error: 'Missing or malformed session_id (expected cs_...).' }, 400);
  }
  if (!env.STRIPE_SECRET_KEY) return j({ error: 'Download is not configured.' }, 503);
  if (!env.PRODUCTS) return j({ error: 'Product storage is not configured.' }, 503);

  // Retrieve the session, expanding line-item products so we can fall back to
  // per-product metadata for the handful of links with no session metadata.
  const resp = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}` +
      '?expand[]=line_items.data.price.product',
    {
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Stripe-Version': '2024-06-20',
      },
    },
  );
  if (resp.status === 404) {
    return j({ error: 'Purchase not found. If you just paid, wait a moment and retry.', retry: true }, 404);
  }
  if (!resp.ok) return j({ error: 'Could not verify purchase. Please try again.' }, 502);

  const session = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const paymentStatus = String(session.payment_status ?? '');
  const sessionStatus = String(session.status ?? '');
  const paid = paymentStatus === 'paid' || sessionStatus === 'complete';
  if (!paid) {
    return j({ error: 'This purchase is not paid yet.', payment_status: paymentStatus || sessionStatus }, 402);
  }

  // 1) session metadata  2) line-item product metadata
  let ident = pickIdentity(session.metadata as Record<string, unknown> | undefined);
  if (!ident) {
    const items = ((session.line_items as { data?: unknown[] } | undefined)?.data ?? []) as Array<Record<string, unknown>>;
    for (const li of items) {
      const price = li.price as Record<string, unknown> | undefined;
      const product = price?.product as Record<string, unknown> | undefined;
      ident = pickIdentity(product?.metadata as Record<string, unknown> | undefined);
      if (ident) break;
    }
  }
  if (!ident) {
    return j({ error: 'This purchase could not be matched to a downloadable product. Contact support@datanest-stores.com.' }, 404);
  }

  const key = `${ident.store}/${ident.slug}.zip`;
  const obj = await env.PRODUCTS.get(key);
  if (!obj) {
    return j({ error: 'Product file not found. Contact support@datanest-stores.com.', key }, 404);
  }

  // Durable, Supabase-independent fulfillment marker. Written to the private
  // fulfillment bucket when bound, else the SAME R2 bucket that just served the
  // zip (so it survives the exact Supabase outage this failover exists for). The
  // fulfillment watchdog reads it (via /api/fulfilled) so an R2-served order is
  // not mis-flagged UNFULFILLED for want of a `purchases` row. The marker stores
  // only a SHA-256 hash of the email, never plaintext PII (finding #5).
  // Best-effort: a marker write failure must NEVER block the customer's download.
  const markerBucket = fulfillmentBucket(env);
  if (markerBucket) {
    try {
      const cd = (session.customer_details ?? {}) as Record<string, unknown>;
      await markerBucket.put(
        markerKey(sessionId),
        JSON.stringify({
          session_id: sessionId,
          store: ident.store,
          slug: ident.slug,
          amount_total: session.amount_total ?? null,
          email_sha256: hashEmail(cd.email),
          source: 'r2-failover',
          fulfilled_at: new Date().toISOString(),
        }),
        { httpMetadata: { contentType: 'application/json' } },
      );
    } catch {
      /* non-fatal: deliver the product regardless */
    }
  }

  const headers = new Headers();
  headers.set('Content-Type', 'application/zip');
  headers.set('Content-Disposition', `attachment; filename="${ident.slug}.zip"`);
  headers.set('Cache-Control', 'private, no-store');
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  if (obj.size) headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

// Fulfillment-status probe for an external fulfillment monitor. Reports whether
// an R2-failover fulfillment marker exists for a paid session, so a download
// served from R2 during a Supabase outage is not counted UNFULFILLED. Read-only,
// no Stripe call, and returns no PII — existence of the marker is the only
// signal (the marker is only ever written after a verified-paid delivery).
export async function handleFulfillmentStatus(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

  const sessionId = url.searchParams.get('session_id') ?? '';
  if (!SESSION_RE.test(sessionId)) {
    return json({ error: 'Missing or malformed session_id (expected cs_...).' }, 400);
  }
  const bucket = fulfillmentBucket(env);
  if (!bucket) return json({ error: 'Product storage is not configured.' }, 503);

  const head = await bucket.head(markerKey(sessionId));
  return json({ session_id: sessionId, fulfilled: head != null, source: head ? 'r2-failover' : null }, 200);
}
