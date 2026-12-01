// Checkout service — creates a short-lived Stripe Checkout Session from TRUSTED
// server-side catalogue data. The client NEVER supplies price, amount, currency,
// product name, file URL, or Stripe price ID.
//
// Fulfilment is unchanged: the session carries metadata { niche_key, product_slug }
// which the existing stripe-webhook Edge Function consumes to create the purchase
// + download token. Success/cancel URLs must be on the allowlist.

import type { CatalogProduct, Env } from '../types.js';
import { CatalogRepository } from './catalog.js';
import { badRequest, forbidden, notSellable, upstream } from './errors.js';
import { logError, logInfo, logWarn } from './logging.js';

const DEFAULT_ALLOWED_HOSTS = ['datanest-stores.com', 'datanest-stores.com'];
// Checkout Sessions expire 30 min from now (Stripe minimum) — short-lived.
const EXPIRES_SECONDS = 30 * 60;

export interface CheckoutRequest {
  productIdOrSlug: string;
  quantity?: number; // fixed to 1
  buyerEmail?: string;
  successUrl?: string;
  cancelUrl?: string;
  idempotencyKey?: string;
}

export interface CheckoutResult {
  checkout_url: string;
  checkout_session_id: string | null;
  expires_at: string;
  method: 'stripe_checkout_session' | 'stripe_payment_link';
  product: {
    product_id: string;
    title: string;
    store: string;
    price_usd: number | null;
    currency: string;
    license: string;
  };
  requires_buyer_authorization: true;
  status_poll: string | null;
  notice: string;
}

function allowedHosts(env: Env): string[] {
  const raw = env.CHECKOUT_ALLOWED_REDIRECT_HOSTS?.trim();
  if (!raw) return DEFAULT_ALLOWED_HOSTS;
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function assertAllowedRedirect(url: string, env: Env): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw badRequest(`Invalid redirect URL: ${url}`);
  }
  if (parsed.protocol !== 'https:') {
    throw badRequest('Redirect URLs must use https.');
  }
  const hosts = allowedHosts(env);
  if (!hosts.includes(parsed.host.toLowerCase())) {
    throw forbidden(`Redirect host not allowlisted: ${parsed.host}`, {
      allowed_hosts: hosts,
    });
  }
  return parsed.toString();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function defaultSuccessUrl(env: Env, p: CatalogProduct): string {
  const base = env.PUBLIC_BASE_URL ?? `https://${DEFAULT_ALLOWED_HOSTS[0]}`;
  return `${base}/${p.store}/success?session_id={CHECKOUT_SESSION_ID}`;
}
function defaultCancelUrl(env: Env, p: CatalogProduct): string {
  const base = env.PUBLIC_BASE_URL ?? `https://${DEFAULT_ALLOWED_HOSTS[0]}`;
  return `${base}/${p.store}/cancel`;
}

function form(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

export async function createCheckoutLink(
  repo: CatalogRepository,
  env: Env,
  req: CheckoutRequest,
): Promise<CheckoutResult> {
  const p = repo.resolve(req.productIdOrSlug);

  // Hard gate: unaudited/deprecated/unsellable products can never be bought here.
  if (!p.agent_sellable) {
    throw notSellable(
      `Product "${p.product_id}" (${p.verification_status}) is not available for agent checkout.`,
      { verification_status: p.verification_status },
    );
  }
  if (req.quantity !== undefined && req.quantity !== 1) {
    throw badRequest('Quantity is fixed to 1 for digital products.');
  }
  if (req.buyerEmail && !EMAIL_RE.test(req.buyerEmail)) {
    throw badRequest('Invalid buyer email.');
  }

  const successUrl = req.successUrl
    ? assertAllowedRedirect(req.successUrl, env)
    : defaultSuccessUrl(env, p);
  const cancelUrl = req.cancelUrl
    ? assertAllowedRedirect(req.cancelUrl, env)
    : defaultCancelUrl(env, p);

  // -----------------------------------------------------------------------
  // Preferred path: dynamic Checkout Session from the trusted price ID.
  // -----------------------------------------------------------------------
  if (env.STRIPE_SECRET_KEY && p.stripe_price_id) {
    const expiresAt = Math.floor(Date.now() / 1000) + EXPIRES_SECONDS;
    const params: Record<string, string> = {
      mode: 'payment',
      'line_items[0][price]': p.stripe_price_id,
      'line_items[0][quantity]': '1',
      success_url: successUrl,
      cancel_url: cancelUrl,
      expires_at: String(expiresAt),
      'metadata[product_slug]': p.slug,
      'metadata[niche_key]': p.store,
      'metadata[source]': 'agent_mcp',
      'payment_intent_data[metadata][product_slug]': p.slug,
      'payment_intent_data[metadata][niche_key]': p.store,
    };
    if (req.buyerEmail) params['customer_email'] = req.buyerEmail;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
    };
    // Idempotency: identical requests never create duplicate sessions.
    if (req.idempotencyKey) headers['Idempotency-Key'] = req.idempotencyKey;

    const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers,
      body: form(params),
    });
    const body = (await resp.json()) as Record<string, unknown>;
    if (!resp.ok) {
      const err = (body.error as Record<string, unknown>)?.message ?? 'unknown';
      logError({ event: 'checkout.stripe_error', product_id: p.product_id, status: resp.status });
      throw upstream(`Stripe error creating checkout session: ${err}`);
    }
    const url = body.url as string | undefined;
    if (!url) throw upstream('Stripe returned no checkout URL.');

    logInfo({
      event: 'checkout.created',
      method: 'session',
      product_id: p.product_id,
      store: p.store,
      price_usd: p.price_usd,
      session_id: body.id,
    });

    return {
      checkout_url: url,
      checkout_session_id: (body.id as string) ?? null,
      expires_at: new Date(expiresAt * 1000).toISOString(),
      method: 'stripe_checkout_session',
      product: summary(p),
      requires_buyer_authorization: true,
      status_poll: (body.id as string)
        ? `Poll check_order_status with checkout_session_id="${body.id}"; when paid, call get_purchase_access with the same session_id.`
        : null,
      notice:
        'Payment authorization happens in Stripe Checkout and requires the buyer to explicitly approve. No card is charged without buyer action.',
    };
  }

  // -----------------------------------------------------------------------
  // Fallback: trusted pre-created Stripe Payment Link (no price ID resolved).
  // Still fully server-resolved; price/product cannot be tampered with.
  // -----------------------------------------------------------------------
  if (p.checkout_url) {
    logInfo({
      event: 'checkout.created',
      method: 'payment_link',
      product_id: p.product_id,
      store: p.store,
      price_usd: p.price_usd,
    });
    return {
      checkout_url: p.checkout_url,
      checkout_session_id: null,
      // Payment links do not expire per-session; surface a conservative window.
      expires_at: new Date(Date.now() + EXPIRES_SECONDS * 1000).toISOString(),
      method: 'stripe_payment_link',
      product: summary(p),
      requires_buyer_authorization: true,
      status_poll: null,
      notice:
        'This is a hosted Stripe payment link. Payment authorization requires the buyer to explicitly approve in Stripe Checkout.',
    };
  }

  logWarn({ event: 'checkout.no_path', product_id: p.product_id });
  throw upstream(`No checkout path available for "${p.product_id}".`);
}

function summary(p: CatalogProduct): CheckoutResult['product'] {
  return {
    product_id: p.product_id,
    title: p.title,
    store: p.store,
    price_usd: p.price_usd,
    currency: p.currency,
    license: p.license,
  };
}

