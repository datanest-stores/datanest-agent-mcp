// Shared request router for the Datanest agent commerce layer.
//
// Extracted so both deployment modes can reuse the exact same logic:
//   * Advanced mode  (_worker.js)  -> src/worker.ts    wraps route() + env.ASSETS
//   * Functions mode (functions/)  -> src/functions.ts wraps route() + 404
//
// Returns `null` when the request is NOT a dynamic route (caller decides how to
// fall back to static assets).

import type { Env } from './types.js';
import { handleMcpRequest } from './mcp/transport.js';
import { mcpDescriptor, aiPluginManifest } from './mcp/descriptor.js';
import { handleApiRequest } from './api/rest.js';
import { handleR2Download, handleFulfillmentStatus } from './service/r2download.js';
import { handleStripeWebhook } from './service/receipt.js';
import { handleX402Request } from './api/x402.js';
import { enforceRateLimit, clientIp } from './service/ratelimit.js';
import { corsHeaders } from './api/cors.js';
import { handleClick } from './service/clicks.js';
import { logInfo } from './service/logging.js';

function jsonOut(req: Request, env: Env, body: unknown, cacheSeconds = 300): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${cacheSeconds}`,
      ...corsHeaders(req, env, true),
    },
  });
}

/** Is this a genuine MCP protocol call (vs a discovery/browser GET)? */
function isMcpProtocolRequest(req: Request): boolean {
  if (req.method === 'POST') return true;
  const accept = req.headers.get('accept') ?? '';
  return accept.includes('text/event-stream');
}

/**
 * Route a single request. Returns a Response for every dynamic route, or `null`
 * when the path is not handled here (i.e. should be served as a static asset).
 */
export async function route(req: Request, env: Env): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;

  // Health check.
  if (path === '/health' || path === '/api/agent/v1/health') {
    return new Response(
      JSON.stringify({ status: 'ok', service: 'datanest-agent-mcp', ts: new Date().toISOString() }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // Machine-discovery manifests.
  if (path === '/.well-known/mcp.json') {
    return jsonOut(req, env, mcpDescriptor(env));
  }
  if (path === '/.well-known/ai-plugin.json') {
    return jsonOut(req, env, aiPluginManifest(env));
  }

  // MCP endpoint.
  if (path === '/mcp' || path === '/mcp/') {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req, env, true) });
    }
    // Friendly discovery response for browsers/agents that GET the endpoint
    // without speaking MCP (avoids an opaque 406).
    if (!isMcpProtocolRequest(req)) {
      return jsonOut(req, env, mcpDescriptor(env), 300);
    }
    try {
      await enforceRateLimit(env, 'mcp', clientIp(req));
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      );
    }
    logInfo({ event: 'mcp.request', method: req.method });
    const res = await handleMcpRequest(req, env);
    // Attach permissive-read CORS so browser-based MCP clients can connect.
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(corsHeaders(req, env, true))) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  }

  // Buy-click event (CF Web Analytics has no custom events): Analytics Engine, free tier.
  if (path === '/api/click') {
    return handleClick(req, env, url);
  }

  // Supabase-independent download failover: verify the paid Stripe session
  // and stream the product zip from R2. Additive; the storefront tries the
  // Supabase download function first and falls back here on failure.
  if (path === '/api/download') {
    return handleR2Download(req, env, url);
  }

  // Fulfillment-status probe read by an external fulfillment monitor.
  if (path === '/api/fulfilled') {
    return handleFulfillmentStatus(req, env, url);
  }

  // Stripe webhook: order receipt email on checkout.session.completed.
  if (path === '/api/webhooks/stripe') {
    return handleStripeWebhook(req, env);
  }

  // x402 machine payments (self-custody, on-chain USDC — no Stripe).
  if (path === '/api/x402' || path.startsWith('/api/x402/')) {
    return handleX402Request(req, env, url);
  }

  // Agent REST API.
  const apiRes = await handleApiRequest(req, env, url);
  if (apiRes) return apiRes;

  return null;
}
