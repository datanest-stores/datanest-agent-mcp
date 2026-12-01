// Agent HTTP API — the same shared service layer as the MCP tools, exposed as a
// simple REST surface for agents that speak plain HTTP instead of MCP.
//
//   GET  /api/agent/v1/products            (list / filter)
//   GET  /api/agent/v1/products/:idOrSlug  (details)
//   GET  /api/agent/v1/search?q=...        (search)
//   POST /api/agent/v1/checkout-links      (create checkout)
//
// Catalogue logic is NOT duplicated here — it delegates to CatalogRepository and
// the checkout service.

import type { Env } from '../types.js';
import { AgentError, badRequest, notFound } from '../service/errors.js';
import { catalog } from '../service/catalog.js';
import { toDetails } from '../service/presenters.js';
import { createCheckoutLink } from '../service/checkout.js';
import { getOrderStatus } from '../service/orders.js';
import { enforceRateLimit, clientIp } from '../service/ratelimit.js';
import { corsHeaders } from './cors.js';
import { logInfo, logWarn } from '../service/logging.js';

function json(
  req: Request,
  env: Env,
  body: unknown,
  status: number,
  publicRead: boolean,
): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': publicRead ? 'public, max-age=60' : 'no-store',
      ...corsHeaders(req, env, publicRead),
    },
  });
}

function errorResponse(req: Request, env: Env, err: unknown): Response {
  if (err instanceof AgentError) {
    return json(
      req,
      env,
      { error: { code: err.code, message: err.message, details: err.details } },
      err.status,
      false,
    );
  }
  return json(req, env, { error: { code: 'internal_error', message: 'Unexpected error.' } }, 500, false);
}

function parseBool(v: string | null): boolean | undefined {
  if (v === null) return undefined;
  return v === 'true' || v === '1';
}

const API_PREFIX = '/api/agent/v1';

export async function handleApiRequest(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith(API_PREFIX)) return null;

  const sub = path.slice(API_PREFIX.length) || '/';
  const ip = clientIp(req);

  // Preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req, env, true) });
  }

  try {
    // GET /products  (list/filter)  and  GET /products/:idOrSlug
    if (sub === '/products' || sub === '/products/') {
      if (req.method !== 'GET') throw badRequest('Method not allowed.');
      await enforceRateLimit(env, 'read', ip);
      const p = url.searchParams;
      const res = catalog.search({
        query: p.get('q') ?? undefined,
        domain: p.get('domain') ?? undefined,
        category: p.get('category') ?? undefined,
        tags: p.getAll('tag'),
        maxPriceUsd: p.get('max_price_usd') ? Number(p.get('max_price_usd')) : undefined,
        verifiedOnly: parseBool(p.get('verified_only')),
        includeUnsellable: parseBool(p.get('include_unsellable')),
        page: p.get('page') ? Number(p.get('page')) : undefined,
        pageSize: p.get('page_size') ? Number(p.get('page_size')) : undefined,
      });
      logInfo({ event: 'api.products', total: res.total, page: res.page });
      return json(req, env, res, 200, true);
    }

    if (sub.startsWith('/products/')) {
      if (req.method !== 'GET') throw badRequest('Method not allowed.');
      await enforceRateLimit(env, 'read', ip);
      const idOrSlug = decodeURIComponent(sub.slice('/products/'.length));
      if (!idOrSlug) throw notFound('Missing product id.');
      const details = toDetails(catalog.resolve(idOrSlug));
      return json(req, env, details, 200, true);
    }

    // GET /search
    if (sub === '/search' || sub === '/search/') {
      if (req.method !== 'GET') throw badRequest('Method not allowed.');
      await enforceRateLimit(env, 'search', ip);
      const p = url.searchParams;
      const res = catalog.search({
        query: p.get('q') ?? undefined,
        domain: p.get('domain') ?? undefined,
        category: p.get('category') ?? undefined,
        tags: p.getAll('tag'),
        maxPriceUsd: p.get('max_price_usd') ? Number(p.get('max_price_usd')) : undefined,
        verifiedOnly: parseBool(p.get('verified_only')),
        includeUnsellable: parseBool(p.get('include_unsellable')),
        page: p.get('page') ? Number(p.get('page')) : undefined,
        pageSize: p.get('page_size') ? Number(p.get('page_size')) : undefined,
      });
      logInfo({ event: 'api.search', q: res.query, total: res.total });
      // Zero-result queries are the product roadmap: what agents want and we
      // don't have. Logged (no PII — a query string) for demand analysis.
      if (res.query && res.total === 0) {
        logWarn({ event: 'search.zero_result', q: res.query, surface: 'rest' });
      }
      return json(req, env, res, 200, true);
    }

    // POST /checkout-links
    if (sub === '/checkout-links' || sub === '/checkout-links/') {
      if (req.method !== 'POST') throw badRequest('Method not allowed.');
      await enforceRateLimit(env, 'checkout', ip);
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        throw badRequest('Invalid JSON body.');
      }
      const productIdOrSlug = String(body.product_id ?? body.slug ?? '');
      if (!productIdOrSlug) throw badRequest('product_id is required.');
      // Reject any attempt to smuggle price/amount/currency/price-id.
      for (const forbidden of ['price', 'amount', 'currency', 'stripe_price_id', 'price_id', 'product_name', 'file_url']) {
        if (forbidden in body) {
          throw badRequest(`Field "${forbidden}" is not accepted; price is resolved server-side.`);
        }
      }
      const res = await createCheckoutLink(catalog, env, {
        productIdOrSlug,
        quantity: body.quantity as number | undefined,
        buyerEmail: body.buyer_email as string | undefined,
        successUrl: body.success_url as string | undefined,
        cancelUrl: body.cancel_url as string | undefined,
        idempotencyKey:
          (body.idempotency_key as string | undefined) ??
          req.headers.get('idempotency-key') ??
          undefined,
      });
      return json(req, env, res, 201, false);
    }

    // GET /orders/:session_id  (order status poll; no PII)
    if (sub.startsWith('/orders/')) {
      if (req.method !== 'GET') throw badRequest('Method not allowed.');
      await enforceRateLimit(env, 'read', ip);
      const sessionId = decodeURIComponent(sub.slice('/orders/'.length));
      const res = await getOrderStatus(env, sessionId);
      return json(req, env, res, 200, false);
    }

    // Note: /purchase-access is intentionally NOT exposed over plain HTTP GET here;
    // it is available only via the authenticated MCP tool to avoid accidental
    // credential exposure in URLs/logs.

    throw notFound('Unknown agent API route.');
  } catch (err) {
    return errorResponse(req, env, err);
  }
}
