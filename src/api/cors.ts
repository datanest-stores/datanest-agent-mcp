// CORS handling for the public agent REST API. No wildcard-with-credentials.
// Read endpoints are public: when no explicit allowlist is configured we echo the
// request Origin for GETs (credentials are never allowed), which is safe for a
// public read API. POST /checkout-links only reflects allowlisted origins.

import type { Env } from '../types.js';

const BASE_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, PAYMENT-REQUIRED, PAYMENT-SIGNATURE, PAYMENT-RESPONSE',
  'Access-Control-Max-Age': '86400',
};

function allowlist(env: Env): string[] {
  return (env.AGENT_API_CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

export function corsHeaders(req: Request, env: Env, publicRead: boolean): Record<string, string> {
  const origin = req.headers.get('origin');
  const list = allowlist(env);
  const headers: Record<string, string> = { ...BASE_HEADERS };

  if (!origin) return headers;

  if (list.length > 0) {
    if (list.includes(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
    // Not on allowlist -> no ACAO header (browser blocks).
    return headers;
  }

  // No allowlist configured: public read endpoints may echo origin (no creds).
  if (publicRead) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}
