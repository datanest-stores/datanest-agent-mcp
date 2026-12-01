// Rate limiting — fixed-window counters. Uses KV when bound (durable, multi-isolate)
// and falls back to an in-memory map (best-effort, per-isolate) otherwise.
//
// Limits are per client IP + bucket name. Public read tools get a generous limit;
// checkout creation is tighter.

import type { Env } from '../types.js';
import { rateLimited } from './errors.js';

export interface RateLimit {
  limit: number;
  windowSeconds: number;
}

export const LIMITS: Record<string, RateLimit> = {
  read: { limit: 120, windowSeconds: 60 },
  search: { limit: 120, windowSeconds: 60 },
  checkout: { limit: 10, windowSeconds: 60 },
  purchase: { limit: 20, windowSeconds: 60 },
  mcp: { limit: 240, windowSeconds: 60 },
  x402: { limit: 30, windowSeconds: 60 },
  // Challenge-issuing path (was unrate-limited — finding #1). Tighter than the
  // verify path because it is free to call and mints an R2 order record each time.
  x402_challenge: { limit: 20, windowSeconds: 60 },
  // Paid re-download (R-06): order_id + tx hash is a bearer link, so throttle it.
  x402_redownload: { limit: 10, windowSeconds: 60 },
  // Late re-verify of a pending order beyond the expiry grace (R-07): RPC work on
  // a long-dead order, so much tighter than the normal verify path.
  x402_late_verify: { limit: 5, windowSeconds: 60 },
};

const memStore = new Map<string, { count: number; reset: number }>();

export function clientIp(req: Request): string {
  // Only Cloudflare's cf-connecting-ip is authoritative: it is set by the edge and
  // is not client-spoofable. x-forwarded-for is client-controlled and MUST NOT be
  // trusted for any security-sensitive decision (finding #11), so we no longer
  // read it. Off-Cloudflare the caller resolves to 'unknown' rather than trusting
  // a forgeable header.
  return req.headers.get('cf-connecting-ip') ?? 'unknown';
}

/** Throws AgentError(429) when the caller exceeds the bucket limit. */
export async function enforceRateLimit(
  env: Env,
  bucket: string,
  ip: string,
): Promise<void> {
  const cfg = LIMITS[bucket] ?? LIMITS.read!;
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / cfg.windowSeconds);
  const key = `rl:${bucket}:${ip}:${window}`;
  const reset = (window + 1) * cfg.windowSeconds;

  if (env.RATE_LIMIT_KV) {
    const cur = parseInt((await env.RATE_LIMIT_KV.get(key)) ?? '0', 10) || 0;
    if (cur >= cfg.limit) {
      throw rateLimited(`Rate limit exceeded for ${bucket}.`, {
        retry_after_seconds: reset - now,
      });
    }
    await env.RATE_LIMIT_KV.put(key, String(cur + 1), {
      expirationTtl: cfg.windowSeconds + 5,
    });
    return;
  }

  // In-memory fallback.
  const entry = memStore.get(key);
  if (entry && entry.reset > now) {
    if (entry.count >= cfg.limit) {
      throw rateLimited(`Rate limit exceeded for ${bucket}.`, {
        retry_after_seconds: entry.reset - now,
      });
    }
    entry.count += 1;
  } else {
    memStore.set(key, { count: 1, reset });
    // Opportunistic cleanup.
    if (memStore.size > 5000) {
      for (const [k, v] of memStore) if (v.reset <= now) memStore.delete(k);
    }
  }
}
