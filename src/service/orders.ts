// Order status — lets an agent poll whether a checkout it prepared has been paid,
// so it can then call get_purchase_access. Reads the Stripe Checkout Session by id
// using the trusted secret key. Returns a coarse status only; NO PII (no email,
// name, address, card, or amounts beyond the public catalogue price).

import type { Env } from '../types.js';
import { badRequest, upstream } from './errors.js';
import { logInfo } from './logging.js';

export type OrderStatus = 'paid' | 'open' | 'expired' | 'unknown';

export interface OrderStatusResult {
  checkout_session_id: string;
  status: OrderStatus;
  paid: boolean;
  expires_at: string | null;
  product_slug: string | null;
  store: string | null;
  next_step: string;
}

const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9]+$/;

export async function getOrderStatus(
  env: Env,
  sessionId: string,
): Promise<OrderStatusResult> {
  if (!sessionId || !SESSION_RE.test(sessionId)) {
    throw badRequest('Invalid or missing checkout session id (expected cs_...).');
  }
  if (!env.STRIPE_SECRET_KEY) {
    throw upstream('Order status is not configured.');
  }

  const resp = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    {
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Stripe-Version': '2024-06-20',
      },
    },
  );
  const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;

  if (resp.status === 404) {
    return {
      checkout_session_id: sessionId,
      status: 'unknown',
      paid: false,
      expires_at: null,
      product_slug: null,
      store: null,
      next_step: 'Session not found. Create a new checkout link with create_checkout_link.',
    };
  }
  if (!resp.ok) {
    throw upstream('Could not retrieve order status.');
  }

  const paymentStatus = String(body.payment_status ?? '');
  const sessionStatus = String(body.status ?? ''); // open | complete | expired
  const metadata = (body.metadata as Record<string, string> | undefined) ?? {};
  const expiresAtUnix = typeof body.expires_at === 'number' ? body.expires_at : null;

  let status: OrderStatus = 'unknown';
  if (paymentStatus === 'paid' || sessionStatus === 'complete') status = 'paid';
  else if (sessionStatus === 'expired') status = 'expired';
  else if (sessionStatus === 'open') status = 'open';

  const paid = status === 'paid';
  logInfo({ event: 'order.status', session_present: true, status });

  return {
    checkout_session_id: sessionId,
    status,
    paid,
    expires_at: expiresAtUnix ? new Date(expiresAtUnix * 1000).toISOString() : null,
    product_slug: metadata.product_slug ?? null,
    store: metadata.niche_key ?? null,
    next_step: paid
      ? 'Payment complete. Call get_purchase_access with this session_id to obtain a short-lived download link.'
      : status === 'expired'
        ? 'Checkout expired. Create a new checkout link with create_checkout_link.'
        : 'Awaiting buyer payment authorization in Stripe Checkout. Poll again shortly.',
  };
}
