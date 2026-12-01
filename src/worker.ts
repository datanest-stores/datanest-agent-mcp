// Cloudflare Pages advanced-mode entrypoint (_worker.js after bundling).
//
// Routes:
//   * /mcp            -> remote MCP server (Streamable HTTP)
//   * /api/*          -> agent REST API + R2 download failover
//   * /health         -> liveness
//   * everything else -> static assets (the existing storefront), untouched.
//
// NOTE: advanced mode makes the Worker handle EVERY request, which burns the
// Workers request quota on static traffic. Prefer the functions-mode entrypoint
// (src/functions.ts + _routes.json) for production; this file is kept for
// backward compatibility and local `wrangler pages dev` testing.

import type { Env } from './types.js';
import { route } from './router.js';

interface PagesEnv extends Env {
  ASSETS?: { fetch: (req: Request) => Promise<Response> };
}

export default {
  async fetch(req: Request, env: PagesEnv): Promise<Response> {
    const handled = await route(req, env);
    if (handled) return handled;
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('Not found', { status: 404 });
  },
};
