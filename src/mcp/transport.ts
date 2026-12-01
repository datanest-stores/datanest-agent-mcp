// Streamable HTTP transport handler for the MCP server, using the SDK's
// Web-Standard transport (Request/Response) which runs natively on Cloudflare
// Workers/Pages. Runs in STATELESS mode: a fresh server + transport per request,
// no session persistence, no Durable Objects. This is spec-compliant for the
// read-heavy public toolset and keeps the Pages deployment simple.
//
// For authenticated, stateful sessions (OAuth + resumable streams) migrate this
// handler to a dedicated Worker with the Cloudflare `agents` McpAgent + Durable
// Objects — see README "Upgrade path".

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

import type { Env } from '../types.js';
import { buildMcpServer } from './server.js';

export async function handleMcpRequest(req: Request, env: Env): Promise<Response> {
  // Stateless: no sessionIdGenerator => session management disabled.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  const server = buildMcpServer(env);
  await server.connect(transport);

  try {
    return await transport.handleRequest(req);
  } finally {
    // Release per-request resources.
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
