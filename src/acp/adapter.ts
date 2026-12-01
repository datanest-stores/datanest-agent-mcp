// ACP (Stripe Agentic Commerce Protocol) adapter interface.
//
// This is a CLEAN INTERFACE + a DISABLED default — not a working delegated-payment
// implementation. Datanest's Stripe account does not currently have ACP delegated-
// payment credentials (see ACP_READINESS.md), so autonomous card charging is NOT
// implemented. When real ACP credentials exist, provide a StripeAcpAdapter that
// implements this interface and flip ACP_ENABLED=true.

import { CatalogRepository } from '../service/catalog.js';
import type { CatalogProduct } from '../types.js';

export interface AcpEnv {
  ACP_ENABLED?: string;
  STRIPE_SECRET_KEY?: string;
  ACP_SHARED_TOKEN_AUDIENCE?: string;
}

/** A single ACP catalogue feed item (projection of a CatalogProduct). */
export interface AcpFeedItem {
  id: string;
  title: string;
  description: string;
  price: { amount: number; currency: string } | null;
  availability: 'in_stock' | 'out_of_stock';
  link: string;
  license: string;
}

export interface AcpDelegatedPaymentRequest {
  productId: string;
  /** Stripe Shared Payment Token delegated by the buyer's agent/wallet. */
  sharedPaymentToken: string;
  /** Hard cap the buyer's mandate authorized (minor units). */
  maxAmountMinor: number;
  currency: string;
}

export interface AcpOrder {
  order_id: string;
  status: 'created' | 'paid' | 'fulfilled' | 'failed';
  product_id: string;
}

export interface AcpPaymentAdapter {
  readonly enabled: boolean;
  /** Project the trusted catalogue into an ACP product feed (safe, no secrets). */
  buildFeed(repo: CatalogRepository): AcpFeedItem[];
  /**
   * Complete a delegated payment using a Stripe Shared Payment Token. MUST resolve
   * the price server-side from the catalogue and MUST honour the mandate cap.
   */
  completeDelegatedPayment(req: AcpDelegatedPaymentRequest): Promise<AcpOrder>;
}

/** Pure projection used by both the disabled + future real adapters. */
export function toAcpFeedItem(p: CatalogProduct): AcpFeedItem {
  return {
    id: p.product_id,
    title: p.title,
    description: p.short_description,
    price: typeof p.price_usd === 'number' ? { amount: p.price_usd, currency: 'usd' } : null,
    availability: p.agent_sellable ? 'in_stock' : 'out_of_stock',
    link: p.product_url,
    license: p.license,
  };
}

/** Default adapter: catalogue feed works; delegated payment is explicitly refused. */
export class DisabledAcpAdapter implements AcpPaymentAdapter {
  readonly enabled = false;

  buildFeed(repo: CatalogRepository): AcpFeedItem[] {
    return repo
      .search({ pageSize: 50, page: 1 })
      .results.map((c) => repo.resolve(c.product_id))
      .map(toAcpFeedItem);
  }

  completeDelegatedPayment(): Promise<AcpOrder> {
    return Promise.reject(
      new Error(
        'ACP_NOT_CONFIGURED: delegated payment is not enabled. Datanest prepares a hosted Stripe Checkout link that the buyer authorizes; autonomous charging is not implemented. See ACP_READINESS.md.',
      ),
    );
  }
}

/**
 * Factory: returns the disabled adapter unless ACP is explicitly enabled AND
 * credentials are present. There is intentionally NO real delegated-payment code
 * here yet — wiring a StripeAcpAdapter is the documented next step.
 */
export function getAcpAdapter(env: AcpEnv): AcpPaymentAdapter {
  const enabled = env.ACP_ENABLED === 'true' && Boolean(env.STRIPE_SECRET_KEY);
  if (!enabled) return new DisabledAcpAdapter();
  // When a real StripeAcpAdapter lands, construct it here.
  return new DisabledAcpAdapter();
}
