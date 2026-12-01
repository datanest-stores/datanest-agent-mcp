// Cloudflare Pages Functions-mode entrypoint.
//
// Deployed as functions/[[path]].js together with a _routes.json that only
// includes the dynamic routes (/mcp, /api/*, /health, /.well-known manifests).
// Static assets are served directly by Pages and do NOT count against the
// Workers request quota — this is the production entrypoint.

import type { Env } from './types.js';
import { route } from './router.js';

interface PagesFunctionContext {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  waitUntil: (promise: Promise<unknown>) => void;
}

export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  const handled = await route(context.request, context.env);
  // Should not be reached for included routes, but fail safely.
  return handled ?? new Response('Not found', { status: 404 });
}
