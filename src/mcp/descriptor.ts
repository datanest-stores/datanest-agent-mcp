// Machine-discovery descriptors for AI agents and MCP clients.
// Served by the worker at:
//   GET /mcp (non-MCP request)          -> mcpDescriptor()
//   GET /.well-known/mcp.json           -> mcpDescriptor()
//   GET /.well-known/ai-plugin.json     -> aiPluginManifest()

import type { Env } from '../types.js';
import { catalog } from '../service/catalog.js';

const TOOLS = [
  'search_products',
  'get_product_details',
  'compare_products',
  'get_product_preview',
  'create_checkout_link',
  'check_order_status',
  'get_purchase_access',
];

function base(env: Env): string {
  return env.PUBLIC_BASE_URL ?? 'https://datanest-stores.com';
}

export function mcpDescriptor(env: Env): Record<string, unknown> {
  const b = base(env);
  const st = catalog.publishedStats();
  return {
    name: 'datanest-stores',
    description:
      'Datanest — production-ready digital technical products (code toolkits, templates, cheatsheets) across ' +
      `${st.stores} specialist stores (${st.items} catalogue items: ${st.products} products plus ${st.bundles} bundles). ` +
      'Search the catalogue, inspect products, get previews, and prepare verified Stripe checkout links.',
    protocol: 'mcp',
    protocol_version: '2025-06-18',
    transport: 'streamable-http',
    endpoint: `${b}/mcp`,
    authentication: 'none (public read tools); ownership-proof for get_purchase_access',
    tools: TOOLS,
    documentation: `${b}/agents`,
    openapi: `${b}/openapi.yaml`,
    catalog: `${b}/catalog.json`,
    usage:
      'POST JSON-RPC 2.0 to this endpoint with header Accept: application/json, text/event-stream. Example: {"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  };
}

export function aiPluginManifest(env: Env): Record<string, unknown> {
  const b = base(env);
  const st = catalog.publishedStats();
  return {
    schema_version: 'v1',
    name_for_human: 'Datanest Stores',
    name_for_model: 'datanest_stores',
    description_for_human:
      'Search and buy Datanest’s production-ready digital developer products.',
    description_for_model:
      `Access Datanest’s catalogue of ${st.items} commercially licensed digital technical products (${st.products} products plus ${st.bundles} bundles across ${st.stores} specialist stores). Use the MCP server for search/details/preview/compare and to prepare verified Stripe checkout links (buyer authorizes payment). Products marked unaudited/deprecated cannot be purchased via agent checkout.`,
    api: {
      type: 'openapi',
      url: `${b}/openapi.yaml`,
    },
    mcp: {
      transport: 'streamable-http',
      url: `${b}/mcp`,
    },
    catalog_url: `${b}/catalog.json`,
    contact_email: 'support@datanest-stores.com',
    legal_info_url: `${b}/terms`,
  };
}

/** Small catalogue stats used by llms.txt / landing (kept cheap). */
export function catalogStats(): { total: number; sellable: number; stores: number } {
  const all = catalog.search({ includeUnsellable: true, pageSize: 1 });
  const sell = catalog.search({ pageSize: 1 });
  // Published stores only: unlisted/unpublished stores are never counted.
  const stores = catalog.publishedStats().stores;
  return { total: all.total, sellable: sell.total, stores };
}
