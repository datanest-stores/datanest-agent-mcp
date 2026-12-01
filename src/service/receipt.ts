// =============================================================================
// Stripe webhook + order receipt email.
//
//   POST /api/webhooks/stripe  ->  verify signature, then on
//   `checkout.session.completed` send the buyer an order receipt via Resend.
//
// Signature verification is HMAC-SHA256 (Web Crypto) — the same algorithm the
// Supabase edge function uses, kept here so the agent layer can stand alone.
// No PII is ever logged (email is redacted by the logging service).
// =============================================================================

import type { Env } from '../types.js';
import { catalog } from './catalog.js';
import { logInfo, logWarn } from './logging.js';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const FROM = 'Datanest <support@datanest-stores.com>';
const SUPPORT_EMAIL = 'support@datanest-stores.com';
const CANONICAL_BASE = 'https://datanest-stores.com';


interface SessionObject {
  id?: string;
  customer_email?: string | null;
  customer_details?: { email?: string | null } | null;
  amount_total?: number | null;
  currency?: string | null;
  payment_status?: string | null;
  metadata?: Record<string, string> | null;
}

/** Verify a Stripe webhook signature header (HMAC-SHA256, Web Crypto). */
async function verifyStripeSignature(
  payload: string,
  sigHeader: string,
  secret: string,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!sigHeader) return false;
  const pairs = sigHeader.split(',').reduce((acc, pair) => {
    const [k, v] = pair.split('=');
    if (k && v) (acc[k] ??= []).push(v);
    return acc;
  }, {} as Record<string, string[]>);

  const timestamp = pairs['t']?.[0];
  const signatures = pairs['v1'] ?? [];
  if (!timestamp || signatures.length === 0) return false;

  const age = Math.floor(Date.now() / 1000) - parseInt(timestamp, 10);
  if (Number.isNaN(age) || age > toleranceSeconds || age < -toleranceSeconds) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${payload}`));
  const computed = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return signatures.some((s) => s.length === computed.length && timingSafeEqual(s, computed));
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Extract the buyer email + product identity from a completed session. */
function receiptContext(session: SessionObject): {
  email: string | null;
  store: string | null;
  slug: string | null;
  title: string | null;
} {
  const email = session.customer_email ?? session.customer_details?.email ?? null;
  const meta = session.metadata ?? {};
  const slug = (meta.product_slug ?? meta.slug ?? null) as string | null;
  const store = (meta.niche_key ?? meta.store ?? meta.niche ?? null) as string | null;

  let title: string | null = null;
  if (slug && store) {
    try {
      title = catalog.resolve(`${store}:${slug}`).title;
    } catch {
      title = null;
    }
  }
  return { email, store, slug, title };
}

function formatAmount(amountTotal: number | null | undefined, currency: string | null | undefined): string {
  const cents = amountTotal ?? 0;
  const cur = (currency ?? 'usd').toUpperCase();
  return `${(cents / 100).toFixed(2)} ${cur}`;
}

async function sendReceipt(session: SessionObject, env: Env): Promise<void> {
  const { email, store, title } = receiptContext(session);
  if (!email) {
    logInfo({ event: 'receipt.no_email', session_id: session.id ?? null });
    return;
  }
  if (!env.RESEND_API_KEY) {
    logWarn({ event: 'receipt.no_resend_key', session_id: session.id ?? null });
    return;
  }

  const productName = title ?? 'your digital product';
  const amount = formatAmount(session.amount_total, session.currency);
  const orderRef = session.id ?? '';
  const downloadUrl = store
    ? `${CANONICAL_BASE}/${store}/success?session_id=${orderRef}`
    : `${CANONICAL_BASE}/support`;

  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;color:#1a1f2e">',
    '<h2 style="margin:0 0 4px;font-size:20px">Thanks for your order</h2>',
    '<p style="margin:0 0 20px;color:#5b6270">Here is your receipt from Datanest (a brand of Mikivia Oy).</p>',
    '<table style="border-collapse:collapse;width:100%;font-size:14px">',
    `<tr><td style="padding:8px 0;color:#5b6270">Product</td><td style="padding:8px 0;text-align:right">${productName}</td></tr>`,
    `<tr><td style="padding:8px 0;color:#5b6270">Amount</td><td style="padding:8px 0;text-align:right;font-weight:600">${amount}</td></tr>`,
    `<tr><td style="padding:8px 0;color:#5b6270">Order reference</td><td style="padding:8px 0;text-align:right;font-family:ui-monospace,monospace;font-size:12px">${orderRef}</td></tr>`,
    '</table>',
    `<p style="margin:24px 0 0"><a href="${downloadUrl}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Download your product</a></p>`,
    `<p style="margin:20px 0 0;color:#5b6270;font-size:13px">Questions? Reply to this email or contact <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>`,
    '</div>',
  ].join('\n');

  const resp = await fetch(RESEND_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: FROM,
      to: [email],
      subject: `Your Datanest receipt — ${productName}`,
      html,
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Resend ${resp.status}: ${body.slice(0, 200)}`);
  }
  logInfo({ event: 'receipt.sent', session_id: session.id ?? null });
}

/** Handle POST /api/webhooks/stripe. */
export async function handleStripeWebhook(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    logWarn({ event: 'webhook.no_secret' });
    return new Response('Webhook secret not configured', { status: 500 });
  }

  const body = await req.text();
  const sig = req.headers.get('stripe-signature') ?? '';
  const valid = await verifyStripeSignature(body, sig, secret);
  if (!valid) {
    logWarn({ event: 'webhook.bad_signature' });
    return new Response('Invalid signature', { status: 401 });
  }

  let event: { type?: string; data?: { object?: SessionObject } };
  try {
    event = JSON.parse(body);
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  if (event.type === 'checkout.session.completed' && event.data?.object) {
    try {
      await sendReceipt(event.data.object, env);
    } catch (e) {
      logWarn({ event: 'receipt.failed', error: (e as Error).message });
      // Return 500 so Stripe retries; receipt send is not yet idempotent.
      return new Response('Receipt send failed', { status: 500 });
    }
  }

  return new Response('{"received":true}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
