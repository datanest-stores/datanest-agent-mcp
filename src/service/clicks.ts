// Buy-click event sink. Cloudflare Web Analytics has no custom events, so the
// storefront fires navigator.sendBeacon('/api/click?...') on a buy-link click.
// Stored as one tiny object per click in R2 bucket datanest-clicks (free tier,
// key clicks/YYYY-MM-DD/<ts>-<rand>.json) when bound as CLICKS_R2, and also
// emitted as a structured log line. (Analytics Engine needs a dashboard opt-in.) No cookies, no IP, no PII stored.
import type { Env } from './../types.js';
import { logInfo } from './logging.js';

const SAFE = /^[A-Za-z0-9._-]{1,80}$/;
const clean = (v: string | null): string => (v && SAFE.test(v) ? v : '');

export async function handleClick(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return new Response(null, { status: 405 });
  }
  const store = clean(url.searchParams.get('s'));
  const product = clean(url.searchParams.get('p'));
  const src = clean(url.searchParams.get('src'));
  if (!store || !product) return new Response(null, { status: 400 });
  const ts = new Date();
  try {
    await env.CLICKS_R2?.put(
      `clicks/${ts.toISOString().slice(0, 10)}/${ts.getTime()}-${Math.random().toString(36).slice(2, 8)}.json`,
      JSON.stringify({ t: ts.toISOString(), store, product, src }),
    );
  } catch {
    /* never fail the visitor */
  }
  logInfo({ event: 'buy.click', store, product, src });
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
