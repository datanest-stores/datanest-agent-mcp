import { describe, it, expect, vi } from 'vitest';
import { route } from '../src/router.js';

describe('/api/click', () => {
  it('204 + writes R2 object', async () => {
    const w = vi.fn(async (_k: string, _v: string) => {});
    const r = await route(new Request('https://x.test/api/click?s=data-analyst&p=sql-lib&src=utm', { method: 'POST' }), { CLICKS_R2: { put: w } } as any);
    expect(r!.status).toBe(204);
    expect(w).toHaveBeenCalledOnce();
    expect(JSON.parse(w.mock.calls[0]![1])).toMatchObject({ store: 'data-analyst', product: 'sql-lib', src: 'utm' });
  });
  it('400 on bad params, 405 on bad method, ok without binding', async () => {
    expect((await route(new Request('https://x.test/api/click?s=a b&p=x'), {} as any))!.status).toBe(400);
    expect((await route(new Request('https://x.test/api/click?s=a&p=x', { method: 'PUT' }), {} as any))!.status).toBe(405);
    expect((await route(new Request('https://x.test/api/click?s=a&p=x', { method: 'POST' }), {} as any))!.status).toBe(204);
  });
});
