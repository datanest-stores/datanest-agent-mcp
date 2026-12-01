// MCP server factory — registers the six agent commerce tools on an McpServer
// using the official SDK. Tool business logic lives entirely in ../service, so it
// is identical to the REST API. Schemas are strict (zod) and descriptions are
// written for autonomous agents.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { Env } from '../types.js';
import { AgentError } from '../service/errors.js';
import { catalog } from '../service/catalog.js';
import { compareProducts, toDetails, toPreview } from '../service/presenters.js';
import { createCheckoutLink } from '../service/checkout.js';
import { getOrderStatus } from '../service/orders.js';
import { getPurchaseAccess } from '../service/purchase.js';

const SERVER_INFO = {
  name: 'datanest-stores',
  version: '1.0.0',
} as const;

const INSTRUCTIONS = `Datanest sells ${'528+'} production-ready digital technical products (code toolkits, templates, cheatsheets) across ~50 specialist stores. All products are MIT-licensed digital downloads with lifetime updates.

Use these tools to: search the catalogue, inspect a product's exact contents and suitability, retrieve safe public previews, and prepare a verified Stripe checkout link. Read tools are public and free. \`create_checkout_link\` is side-effecting but only ever produces a hosted Stripe Checkout URL — the buyer must explicitly authorize payment in Stripe; nothing is charged autonomously. Products marked \`unaudited\` or \`deprecated\` cannot be purchased through agent checkout.`;

function ok(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function fail(err: unknown) {
  const e =
    err instanceof AgentError
      ? { error: { code: err.code, message: err.message, details: err.details } }
      : { error: { code: 'internal_error', message: 'Unexpected error.' } };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(e, null, 2) }],
    isError: true,
    structuredContent: e as Record<string, unknown>,
  };
}

export function buildMcpServer(env: Env): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions: INSTRUCTIONS,
    capabilities: { tools: {} },
  });

  // -------------------------------------------------------------------------
  // 1. search_products
  // -------------------------------------------------------------------------
  server.registerTool(
    'search_products',
    {
      title: 'Search Datanest products',
      description:
        'Search the Datanest catalogue of digital technical products. Accepts natural-language intent queries (e.g. "add authentication to my SaaS", "reduce my AWS bill", "prepare for a system design interview") — stopwords and phrasing are handled, and synonyms are expanded. Returns concise product cards ranked by relevance, with stable canonical URLs. If a query matches little, the result includes suggestions/did_you_mean/available_domains so you can refine. Read-only and public. By default only agent-purchasable products are returned; set include_unsellable=true to also surface unaudited/deprecated items (clearly flagged, not buyable).',
      inputSchema: {
        query: z.string().max(200).optional().describe('Free-text search over title, description, tags, and store.'),
        domain: z
          .string()
          .max(40)
          .optional()
          .describe('Filter by domain/family id: data, ai, cloud, dev, security, career.'),
        category: z.string().max(60).optional().describe('Filter by human category name.'),
        tags: z.array(z.string().max(40)).max(10).optional().describe('Require ALL of these tags.'),
        max_price_usd: z.number().positive().max(10000).optional(),
        verified_only: z.boolean().optional().describe('Only return first-party "verified" products.'),
        include_unsellable: z
          .boolean()
          .optional()
          .describe('Also include unaudited/deprecated products (discoverability only).'),
        page: z.number().int().min(1).max(1000).optional(),
        page_size: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const res = catalog.search({
          query: args.query,
          domain: args.domain,
          category: args.category,
          tags: args.tags,
          maxPriceUsd: args.max_price_usd,
          verifiedOnly: args.verified_only,
          includeUnsellable: args.include_unsellable,
          page: args.page,
          pageSize: args.page_size,
        });
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 2. get_product_details
  // -------------------------------------------------------------------------
  server.registerTool(
    'get_product_details',
    {
      title: 'Get product details',
      description:
        'Return the full factual detail for one product: exact title, price/currency, short + detailed description, included files, prerequisites, supported technologies/versions, install time, license, latest version, last verified date, verification status, compatibility notes, preview URL, product page URL, and stable product_id/SKU. Read-only and public.',
      inputSchema: {
        product_id: z
          .string()
          .min(1)
          .max(120)
          .describe('Product id ("store:slug"), SKU, or unambiguous slug.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok(toDetails(catalog.resolve(args.product_id)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 3. compare_products
  // -------------------------------------------------------------------------
  server.registerTool(
    'compare_products',
    {
      title: 'Compare products',
      description:
        'Compare 2–4 products factually, using only stored metadata (price, license, versions, prerequisites, files, verification status, etc.). Never fabricates differences or suitability claims. Read-only and public.',
      inputSchema: {
        product_ids: z
          .array(z.string().min(1).max(120))
          .min(2)
          .max(4)
          .describe('2 to 4 product ids or slugs.'),
        use_case: z.string().max(300).optional().describe('Optional buyer use case (recorded, not used to invent claims).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok(compareProducts(catalog, args.product_ids, args.use_case));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 4. get_product_preview
  // -------------------------------------------------------------------------
  server.registerTool(
    'get_product_preview',
    {
      title: 'Get safe product preview',
      description:
        'Return SAFE public previews only: documentation excerpts, a file-name tree, screenshot/demo links, and sample snippets intended for public display. Never returns the purchased ZIP, private storage URLs, secrets, whole paid source files, or signed download URLs. Read-only and public.',
      inputSchema: {
        product_id: z.string().min(1).max(120).describe('Product id, SKU, or unambiguous slug.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok(toPreview(catalog.resolve(args.product_id)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 5. create_checkout_link  (SIDE-EFFECTING)
  // -------------------------------------------------------------------------
  server.registerTool(
    'create_checkout_link',
    {
      title: 'Create Stripe checkout link',
      description:
        'SIDE-EFFECTING: creates a short-lived Stripe Checkout session/link for ONE product (quantity fixed to 1) and returns only the hosted checkout URL, product summary, exact price, and expiry. The price and Stripe price id are resolved server-side from trusted catalogue data — client-supplied price/amount/currency/name/price-id are ignored/rejected. The buyer must explicitly authorize payment in Stripe Checkout; NO card is charged autonomously. Products that are unaudited/deprecated/not agent-sellable are rejected.',
      inputSchema: {
        product_id: z.string().min(1).max(120).describe('Product id, SKU, or unambiguous slug.'),
        quantity: z.literal(1).optional().describe('Must be 1 (digital product).'),
        buyer_email: z.string().email().max(254).optional().describe('Optional prefill for the checkout.'),
        success_url: z.string().url().max(500).optional().describe('Optional; must be on the allowlisted host.'),
        cancel_url: z.string().url().max(500).optional().describe('Optional; must be on the allowlisted host.'),
        idempotency_key: z.string().min(8).max(128).optional().describe('Optional idempotency key to avoid duplicate sessions.'),
      },
      annotations: {
        title: 'Create Stripe checkout link',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { 'datanest/side_effecting': true, 'datanest/creates_payment_intent': true },
    },
    async (args) => {
      try {
        const res = await createCheckoutLink(catalog, env, {
          productIdOrSlug: args.product_id,
          quantity: args.quantity,
          buyerEmail: args.buyer_email,
          successUrl: args.success_url,
          cancelUrl: args.cancel_url,
          idempotencyKey: args.idempotency_key,
        });
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 6. check_order_status
  // -------------------------------------------------------------------------
  server.registerTool(
    'check_order_status',
    {
      title: 'Check checkout/order status',
      description:
        'Poll the status of a checkout session created by create_checkout_link. Returns a coarse status (paid | open | expired | unknown) and the recommended next step, with NO buyer PII. When status is "paid", call get_purchase_access with the same session_id to obtain the download link.',
      inputSchema: {
        checkout_session_id: z
          .string()
          .min(3)
          .max(120)
          .describe('The Stripe checkout session id (cs_...) returned by create_checkout_link.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return ok(await getOrderStatus(env, args.checkout_session_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 7. get_purchase_access  (AUTHENTICATED)
  // -------------------------------------------------------------------------
  server.registerTool(
    'get_purchase_access',
    {
      title: 'Get purchase download access',
      description:
        'AUTHENTICATED: for a buyer who already completed a purchase, returns a short-lived (~15 min), single-purpose signed download link for THEIR order only. Ownership is proven by an unguessable credential issued at fulfilment — the Stripe session_id or the download token. Reuses the existing entitlement + signed-link service; each call consumes one of the limited downloads. Cannot list or access other purchasers\' orders.',
      inputSchema: {
        session_id: z.string().max(120).optional().describe('Stripe checkout session id (cs_...).'),
        download_token: z.string().uuid().optional().describe('Download token (UUID) issued at fulfilment.'),
        email: z.string().email().max(254).optional().describe('Optional purchaser email, recorded for audit.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: { 'datanest/authenticated': true, 'datanest/consumes_download': true },
    },
    async (args) => {
      try {
        const res = await getPurchaseAccess(env, {
          sessionId: args.session_id,
          downloadToken: args.download_token,
          email: args.email,
        });
        return ok(res);
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}
