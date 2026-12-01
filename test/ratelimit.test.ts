import { describe, it, expect } from 'vitest';
import { clientIp, LIMITS } from '../src/service/ratelimit.js';

describe('clientIp', () => {
  it('uses cf-connecting-ip when present', () => {
    const req = new Request('https://x/', { headers: { 'cf-connecting-ip': '1.2.3.4' } });
    expect(clientIp(req)).toBe('1.2.3.4');
  });

  it('ignores a spoofable x-forwarded-for and returns unknown (finding #11)', () => {
    const req = new Request('https://x/', { headers: { 'x-forwarded-for': '6.6.6.6, 7.7.7.7' } });
    expect(clientIp(req)).toBe('unknown');
  });

  it('returns unknown when neither header is present', () => {
    expect(clientIp(new Request('https://x/'))).toBe('unknown');
  });
});

describe('LIMITS', () => {
  it('has a challenge bucket at least as tight as the verify bucket', () => {
    expect(LIMITS['x402_challenge']!.limit).toBeLessThanOrEqual(LIMITS['x402']!.limit);
  });
});
