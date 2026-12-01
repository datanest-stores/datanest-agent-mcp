import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleStripeWebhook } from '../src/service/receipt.js';
import type { Env } from '../src/types.js';

afterEach(() => vi.restoreAllMocks());

const SECRET = 'test-webhook-secret';

async function sign(payload: string, secret: string, ts: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${payload}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${ts},v1=${hex}`;
}

function completedEvent(session: Record<string, unknown>): string {
  return JSON.stringify({ type: 'checkout.session.completed', data: { object: session } });
}

function webhookRequest(body: string, sigHeader: string): Request {
  return new Request('https://datanest-stores.com/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': sigHeader, 'content-type': 'application/json' },
    body,
  });
}

const env: Env = {
  STRIPE_WEBHOOK_SECRET: SECRET,
  RESEND_API_KEY: 're_test_key',
};

describe('order receipt webhook', () => {
  it('sends a receipt email on a valid checkout.session.completed', async () => {
    const session = {
      id: 'cs_live_receipt1',
      customer_email: 'buyer@example.com',
      amount_total: 2900,
      currency: 'usd',
      payment_status: 'paid',
      metadata: { product_slug: 'python-testing-toolkit', niche_key: 'python-developer' },
    };
    const body = completedEvent(session);
    const header = await sign(body, SECRET, Math.floor(Date.now() / 1000));
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"id":"email_1"}', { status: 200 }) as any,
    );

    const res = await handleStripeWebhook(webhookRequest(body, header), env);

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    const sent = JSON.parse(init.body as string);
    expect(sent.to).toEqual(['buyer@example.com']);
    expect(sent.from).toContain('datanest-stores.com');
    expect(sent.html).toContain('Python Testing Toolkit');
    expect(sent.html).toContain('29.00 USD');
    // hub products keep the hub-relative success page
    expect(sent.html).toContain('https://datanest-stores.com/python-developer/success?session_id=cs_live_receipt1');
  });

  it('rejects a bad signature with 401 and never sends', async () => {
    const body = completedEvent({ id: 'cs_live_x' });
    const spy = vi.spyOn(globalThis, 'fetch');
    const res = await handleStripeWebhook(
      webhookRequest(body, 't=1,v1=deadbeef'),
      env,
    );
    expect(res.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns 500 when no webhook secret is configured', async () => {
    const body = completedEvent({ id: 'cs_live_x' });
    const res = await handleStripeWebhook(
      webhookRequest(body, 't=1,v1=x'),
      { ...env, STRIPE_WEBHOOK_SECRET: undefined },
    );
    expect(res.status).toBe(500);
  });

  it('acknowledges non-checkout events without emailing', async () => {
    const body = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: {} } });
    const header = await sign(body, SECRET, Math.floor(Date.now() / 1000));
    const spy = vi.spyOn(globalThis, 'fetch');
    const res = await handleStripeWebhook(webhookRequest(body, header), env);
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });
});
