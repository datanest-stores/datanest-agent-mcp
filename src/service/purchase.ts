// Purchase access — the ONLY authenticated tool. It reuses the existing Supabase
// `download` Edge Function (single source of entitlement + signed-link logic)
// rather than touching the database directly, so no service-role key lives in the
// Worker and short-lived (15-min) single-purpose links come from proven code.
//
// Ownership model (capability / proof-of-purchase):
//   Ownership is proven by possession of an unguessable credential issued at
//   fulfilment — the Stripe checkout session_id (cs_...) or the download token
//   (UUID). The download Edge Function verifies that credential against the
//   `purchases` table server-side (existence, not-expired, downloads-remaining),
//   decrements the counter, logs the access, and returns a 15-min signed URL.
//   A caller can only retrieve links for the specific order whose credential they
//   hold — never another purchaser's orders.
//
// The optional `email` is recorded for audit only; it is NOT the authorizer.
//
// OAuth: a standards-compliant delegated-auth upgrade is documented in the README
// and ACP_READINESS.md; `PurchaseAuth.subject` is where a verified OAuth identity
// would be injected to additionally scope results to that account.

import type { Env } from '../types.js';
import { badRequest, forbidden, unauthorized, upstream } from './errors.js';
import { logInfo, logWarn } from './logging.js';

export interface PurchaseAuth {
  /** Stripe checkout session id (cs_test_ / cs_live_). */
  sessionId?: string;
  /** Download token (uuid) issued at fulfilment. */
  downloadToken?: string;
  /** Optional purchaser email — recorded for audit; not the authorizer. */
  email?: string;
  /** Reserved: verified OAuth subject for a future delegated-auth upgrade. */
  subject?: string;
}

export interface PurchaseAccessResult {
  product_id: string | null;
  product_name: string;
  download_url: string;
  filename: string;
  downloads_remaining: number;
  expires_at: string;
  notice: string;
}

const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9]+$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function getPurchaseAccess(
  env: Env,
  auth: PurchaseAuth,
): Promise<PurchaseAccessResult> {
  if (!env.SUPABASE_FUNCTIONS_URL) {
    throw upstream('Download service is not configured.');
  }
  if (!auth.sessionId && !auth.downloadToken) {
    throw badRequest('Provide a session_id or download token to prove ownership.');
  }
  if (auth.sessionId && !SESSION_RE.test(auth.sessionId)) {
    throw badRequest('Invalid session_id format.');
  }
  if (auth.downloadToken && !UUID_RE.test(auth.downloadToken)) {
    throw badRequest('Invalid download token format.');
  }
  if (auth.email && !EMAIL_RE.test(auth.email)) {
    throw badRequest('Invalid email format.');
  }

  const base = env.SUPABASE_FUNCTIONS_URL.replace(/\/$/, '');
  const qs = auth.downloadToken
    ? `token=${encodeURIComponent(auth.downloadToken)}`
    : `session_id=${encodeURIComponent(auth.sessionId!)}`;

  const headers: Record<string, string> = {};
  if (env.SUPABASE_ANON_KEY) {
    headers['apikey'] = env.SUPABASE_ANON_KEY;
    headers['Authorization'] = `Bearer ${env.SUPABASE_ANON_KEY}`;
  }

  const resp = await fetch(`${base}/download?${qs}`, { method: 'GET', headers });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;

  if (resp.status === 404) {
    logWarn({ event: 'purchase.not_found', by: auth.downloadToken ? 'token' : 'session' });
    throw unauthorized('No matching purchase found for the supplied credential.');
  }
  if (resp.status === 410) {
    throw forbidden('This download entitlement has expired.');
  }
  if (resp.status === 429) {
    throw forbidden('Download limit reached for this purchase.');
  }
  if (!resp.ok || !data.download_url) {
    logWarn({ event: 'purchase.upstream_fail', status: resp.status });
    throw upstream('Could not generate a download link.');
  }

  logInfo({
    event: 'purchase.access_granted',
    product_slug: data.product_name,
    by: auth.downloadToken ? 'token' : 'session',
  });

  return {
    product_id: (data.product_name as string) ?? null,
    product_name: (data.product_name as string) ?? 'product',
    download_url: data.download_url as string,
    filename: (data.filename as string) ?? 'download.zip',
    downloads_remaining: (data.downloads_remaining as number) ?? 0,
    expires_at: (data.expires_at as string) ?? '',
    notice:
      'This is a short-lived, single-purpose signed link (~15 min). Do not share it. Each request consumes one of the limited downloads on the order.',
  };
}
