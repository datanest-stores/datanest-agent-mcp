import { describe, it, expect, vi, afterEach } from 'vitest';
import { CatalogRepository } from '../src/service/catalog.js';
import { createCheckoutLink } from '../src/service/checkout.js';
import { AgentError } from '../src/service/errors.js';
import type { Env } from '../src/types.js';
import { FIXTURES } from './fixtures.js';

const repo = new CatalogRepository(FIXTURES);

const env: Env = {
  STRIPE_SECRET_KEY: 'test-stripe-key',
  PUBLIC_BASE_URL: 'https://datanest-stores.com',
  CHECKOUT_ALLOWED_REDIRECT_HOSTS: 'datanest-stores.com',
};

afterEach(() => vi.restoreAllMocks());

function mockStripeOk() {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

describe('create_checkout_link', () => {
  it('creates a Stripe session with server-resolved price + fulfilment metadata', async () => {
    const spy = mockStripeOk();
    const res = await createCheckoutLink(repo, env, { productIdOrSlug: 'store-a:widget' });

    expect(res.method).toBe('stripe_checkout_session');
    expect(res.checkout_url).toContain('checkout.stripe.com');
    expect(res.checkout_session_id).toBe('cs_test_123');
    expect(res.status_poll).toMatch(/check_order_status/);
    expect(res.requires_buyer_authorization).toBe(true);
    expect(res.product.price_usd).toBe(29);

    // Inspect the outgoing Stripe request body: trusted price id + webhook metadata.
    const body = (spy.mock.calls[0]![1] as RequestInit).body as string;
    expect(body).toContain('line_items%5B0%5D%5Bprice%5D=price_verified123');
    expect(body).toContain('metadata%5Bproduct_slug%5D=widget');
    expect(body).toContain('metadata%5Bniche_key%5D=store-a');
    expect(body).toContain('expires_at=');
    // Never sends a client price/amount/currency.
    expect(body).not.toContain('unit_amount');
  });

  it('REJECTS unaudited product checkout', async () => {
    await expect(createCheckoutLink(repo, env, { productIdOrSlug: 'crypto-store:vault' })).rejects.toMatchObject({
      code: 'not_agent_sellable',
    });
  });

  it('REJECTS deprecated product checkout', async () => {
    await expect(createCheckoutLink(repo, env, { productIdOrSlug: 'store-b:legacy' })).rejects.toMatchObject({
      code: 'not_agent_sellable',
    });
  });

  it('rejects quantity != 1', async () => {
    await expect(
      createCheckoutLink(repo, env, { productIdOrSlug: 'store-a:widget', quantity: 3 }),
    ).rejects.toBeInstanceOf(AgentError);
  });

  it('rejects a non-allowlisted redirect host', async () => {
    await expect(
      createCheckoutLink(repo, env, {
        productIdOrSlug: 'store-a:widget',
        successUrl: 'https://evil.example.com/win',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('accepts an allowlisted redirect host', async () => {
    mockStripeOk();
    const res = await createCheckoutLink(repo, env, {
      productIdOrSlug: 'store-a:widget',
      successUrl: 'https://datanest-stores.com/store-a/success',
    });
    expect(res.checkout_url).toBeTruthy();
  });

  it('falls back to the trusted Payment Link when no price id + no Stripe key', async () => {
    const noKey: Env = { ...env, STRIPE_SECRET_KEY: undefined };
    const res = await createCheckoutLink(repo, noKey, { productIdOrSlug: 'store-a:gizmo' });
    expect(res.method).toBe('stripe_payment_link');
    expect(res.checkout_url).toBe('https://buy.stripe.com/testFALLBACK');
  });

  it('passes an idempotency key through to Stripe', async () => {
    const spy = mockStripeOk();
    await createCheckoutLink(repo, env, {
      productIdOrSlug: 'store-a:widget',
      idempotencyKey: 'idem-abc-123',
    });
    const headers = (spy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBe('idem-abc-123');
  });
});
