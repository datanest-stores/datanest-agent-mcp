import { describe, it, expect, vi, afterEach } from 'vitest';
import { getPurchaseAccess } from '../src/service/purchase.js';
import type { Env } from '../src/types.js';

const env: Env = {
  SUPABASE_FUNCTIONS_URL: 'https://ref.functions.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
};

afterEach(() => vi.restoreAllMocks());

function mockDownload(status: number, body: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

const VALID_SESSION = 'cs_live_abc123DEF456';
const VALID_TOKEN = '123e4567-e89b-12d3-a456-426614174000';

describe('get_purchase_access (ownership + expiry)', () => {
  it('returns a short-lived link for a valid owned session', async () => {
    mockDownload(200, {
      download_url: 'https://ref.supabase.co/storage/v1/object/sign/x.zip?token=abc',
      filename: 'widget.zip',
      product_name: 'widget',
      downloads_remaining: 2,
      expires_at: '2099-01-01T00:00:00Z',
    });
    const res = await getPurchaseAccess(env, { sessionId: VALID_SESSION });
    expect(res.download_url).toContain('sign');
    expect(res.downloads_remaining).toBe(2);
    expect(res.notice).toMatch(/single-purpose/i);
  });

  it('rejects when neither session_id nor token is supplied', async () => {
    await expect(getPurchaseAccess(env, {})).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('rejects a malformed session id (input validation)', async () => {
    await expect(getPurchaseAccess(env, { sessionId: 'not-a-session' })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('rejects a malformed download token', async () => {
    await expect(getPurchaseAccess(env, { downloadToken: 'xxx' })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('maps 404 (unknown/not-owned) to unauthorized — cannot read others orders', async () => {
    mockDownload(404, { error: 'Purchase not found' });
    await expect(getPurchaseAccess(env, { sessionId: VALID_SESSION })).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });

  it('maps 410 (expired) to forbidden', async () => {
    mockDownload(410, { error: 'expired' });
    await expect(getPurchaseAccess(env, { downloadToken: VALID_TOKEN })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('maps 429 (download limit reached) to forbidden', async () => {
    mockDownload(429, { error: 'limit' });
    await expect(getPurchaseAccess(env, { downloadToken: VALID_TOKEN })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('passes the credential to the download function (ownership check server-side)', async () => {
    const spy = mockDownload(200, {
      download_url: 'https://x/sign?token=1',
      filename: 'a.zip',
      product_name: 'a',
      downloads_remaining: 1,
      expires_at: 'z',
    });
    await getPurchaseAccess(env, { downloadToken: VALID_TOKEN });
    const calledUrl = spy.mock.calls[0]![0] as string;
    expect(calledUrl).toContain(`token=${VALID_TOKEN}`);
  });
});
