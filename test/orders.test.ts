import { describe, it, expect, vi, afterEach } from 'vitest';
import { getOrderStatus } from '../src/service/orders.js';
import type { Env } from '../src/types.js';

const env: Env = { STRIPE_SECRET_KEY: 'test-stripe-key' };
const SID = 'cs_test_abc123';

afterEach(() => vi.restoreAllMocks());

function mockStripe(status: number, body: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

describe('check_order_status', () => {
  it('rejects a malformed session id', async () => {
    await expect(getOrderStatus(env, 'nope')).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('reports paid + next step (no PII leaked)', async () => {
    mockStripe(200, {
      id: SID,
      status: 'complete',
      payment_status: 'paid',
      customer_email: 'buyer@example.com',
      amount_total: 2900,
      metadata: { product_slug: 'widget', niche_key: 'store-a' },
      expires_at: 4102444800,
    });
    const res = await getOrderStatus(env, SID);
    expect(res.status).toBe('paid');
    expect(res.paid).toBe(true);
    expect(res.product_slug).toBe('widget');
    expect(res.next_step).toMatch(/get_purchase_access/);
    // No PII in the serialized result.
    const blob = JSON.stringify(res);
    expect(blob).not.toContain('buyer@example.com');
    expect(blob).not.toContain('2900');
  });

  it('reports open while awaiting payment', async () => {
    mockStripe(200, { id: SID, status: 'open', payment_status: 'unpaid', metadata: {} });
    const res = await getOrderStatus(env, SID);
    expect(res.status).toBe('open');
    expect(res.paid).toBe(false);
  });

  it('reports expired', async () => {
    mockStripe(200, { id: SID, status: 'expired', payment_status: 'unpaid', metadata: {} });
    expect((await getOrderStatus(env, SID)).status).toBe('expired');
  });

  it('maps 404 to unknown (not an error)', async () => {
    mockStripe(404, { error: { message: 'No such session' } });
    const res = await getOrderStatus(env, SID);
    expect(res.status).toBe('unknown');
    expect(res.paid).toBe(false);
  });
});
