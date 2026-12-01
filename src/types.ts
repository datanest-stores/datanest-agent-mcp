// Shared types for the Datanest agent commerce layer.

export type VerificationStatus =
  | 'verified'
  | 'community'
  | 'unaudited'
  | 'deprecated';

/** Internal catalogue record (bundled data/catalog.json). */
export interface CatalogProduct {
  product_id: string;
  sku: string;
  slug: string;
  store: string;
  store_name: string | null;
  domain: string;
  category: string;
  tags: string[];
  title: string;
  short_description: string;
  detailed_description: string;
  price_usd: number | null;
  currency: string;
  is_bundle: boolean;
  published: boolean;
  license: string;
  version: string;
  changelog_at: string | null;
  last_verified_at: string | null;
  verification_status: VerificationStatus;
  agent_sellable: boolean;
  install_time: string | null;
  prerequisites: string[];
  supported_versions: string[];
  supported_technologies: string[];
  compatibility_notes: string | null;
  preview_snippets: string[];
  included_files: string[];
  file_count: number;
  download_size_bytes: number;
  download_size_human: string;
  product_url: string;
  preview_url: string | null;
  demo_url: string | null;
  // INTERNAL fulfilment fields — never returned to agents/clients verbatim.
  stripe_price_id: string | null;
  checkout_url: string | null;
}

export interface CatalogFile {
  generated_by: string;
  base_url: string;
  count: number;
  products: CatalogProduct[];
}

/** Cloudflare Pages Functions environment bindings. */
export interface Env {
  /** Stripe secret key — required ONLY for create_checkout_link. */
  STRIPE_SECRET_KEY?: string;
  /** Stripe webhook signing secret — verifies /api/webhooks/stripe events. */
  STRIPE_WEBHOOK_SECRET?: string;
  /** Resend API key — sends transactional/receipt email from the domain. */
  RESEND_API_KEY?: string;
  /** Supabase Edge Functions base, e.g. https://<ref>.functions.supabase.co */
  SUPABASE_FUNCTIONS_URL?: string;
  /** Supabase anon key — passed as apikey when calling the download function. */
  SUPABASE_ANON_KEY?: string;
  /** Comma-separated hostnames allowed as checkout success/cancel redirects. */
  CHECKOUT_ALLOWED_REDIRECT_HOSTS?: string;
  /** Comma-separated origins allowed to call the agent REST API via CORS. */
  AGENT_API_CORS_ORIGINS?: string;
  /** Optional KV namespace for durable rate limiting + checkout idempotency. */
  RATE_LIMIT_KV?: KVNamespace;
  /** R2 bucket (datanest-clicks) receiving one tiny JSON object per buy click. Optional. */
  CLICKS_R2?: R2Bucket;
  /** Canonical public base URL. */
  PUBLIC_BASE_URL?: string;
  /**
   * R2 bucket holding sellable product zips, keyed "<store>/<slug>.zip".
   * Backs the Supabase-independent download failover (GET /api/download).
   */
  PRODUCTS?: R2Bucket;

  // --- x402 self-custody machine payments (on-chain USDC, no Stripe) ---
  // The Worker only READS the chain and only
  // ever stores the merchant ADDRESS; the private key lives offline for off-ramp.
  /** "true" to activate the /api/x402/* routes. Any other value = disabled. */
  X402_ENABLED?: string;
  /** Merchant wallet address that USDC must be transferred TO (self-custody). */
  X402_PAYTO?: string;
  /**
   * Merchant master PUBLIC key (secp256k1, 33 or 65 bytes, with or without 0x
   * prefix). Used to derive a fresh per-order recipient address so a payment is
   * bound to exactly one order (see deriveOrderAddress). This is public material —
   * the corresponding private key stays offline. When x402 is enabled but this is
   * unset/invalid, x402 fails closed (disabled) rather than falling back to the
   * weak amount-only binding.
   */
  X402_MASTER_PUB?: string;
  /** CAIP-2 network id. "eip155:8453" = Base mainnet, "eip155:84532" = Base Sepolia. */
  X402_NETWORK?: string;
  /** USDC contract address on X402_NETWORK (defaults derived from network). */
  X402_ASSET?: string;
  /** JSON-RPC endpoint used for verification reads (eth_getTransactionReceipt etc). */
  X402_RPC_URL?: string;
  /** Optional comma-separated secondary JSON-RPC endpoints tried when X402_RPC_URL fails. */
  X402_RPC_URL_FALLBACK?: string;
  /**
   * SECOND, independent JSON-RPC provider cross-checked against X402_RPC_URL on
   * every verify (MANDATORY; defaults to a public provider on a different host).
   * Disagreement / unavailability / wrong chain fail closed. Invalid or same-host
   * as the primary -> x402 disabled.
   */
  X402_RPC_URL_VERIFY?: string;
  /** Finality block tag a paid tx must be at/below: 'safe' (default) or 'finalized'. */
  X402_FINALITY_TAG?: string;
  /** Min block confirmations required before a transfer is accepted (default 5). */
  X402_MIN_CONFIRMATIONS?: string;
  /** USDC decimals for atomic-amount conversion (default 6). */
  X402_ASSET_DECIMALS?: string;
  /** 'true' to allow an X402_ASSET other than the network's canonical USDC (R-05). */
  X402_ASSET_OVERRIDE?: string;
  /** Seconds until a pending order expires (default 900). Mirrors maxTimeoutSeconds. */
  X402_ORDER_TTL_SECONDS?: string;
  /**
   * Optional PRIVATE R2 bucket for the x402 order ledger (finding #5). When
   * unset, the ledger falls back to PRODUCTS (the shared bucket). Point this at
   * a dedicated private bucket to keep the payment-of-record out of the bucket
   * that serves public product zips.
   */
  X402_ORDERS_R2?: R2Bucket;
  /**
   * Optional PRIVATE R2 bucket for R2-failover fulfillment markers (finding #5).
   * When unset, markers fall back to PRODUCTS. The marker stores a SHA-256 hash
   * of the customer email (never plaintext PII).
   */
  X402_FULFILLMENTS_R2?: R2Bucket;
}
