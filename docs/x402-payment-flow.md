# x402 Payment Flow (end-to-end)

Self-custody, on-chain USDC machine payments on Base mainnet. No Stripe, no
facilitator. The agent-MCP Worker serves `GET /api/x402/...` and verifies USDC
transfers. **The Worker is read-only against the chain** — it holds only the
merchant *public* master key + address; the private key stays offline.

## The four steps

```
client                                     agent-mcp Worker              Base chain
  │  1. GET /api/x402/products/{id}              │                         │
  │ ───────────────────────────────────────────► │                         │
  │        (no proof)                            │                         │
  │                                              │  mint order (R2)        │
  │                                              │  derive per-order addr  │
  │  402 + PAYMENT-REQUIRED + X402-Order-Id      │                         │
  │ ◄─────────────────────────────────────────── │                         │
  │                                              │                         │
  │  2. transfer USDC → payTo (exact amount)     │                         │
  │ ─────────────────────────────────────────────────────────────────────► │
  │                                              │                         │
  │  3. GET /api/x402/products/{id}              │                         │
  │     + PAYMENT-SIGNATURE: <tx-hash>           │                         │
  │     + X402-Order-Id: <id>                    │                         │
  │ ───────────────────────────────────────────► │  verify receipt         │
  │                                              │ ───────────────────────► │
  │                                              │ ◄─────────────────────── │
  │  4. 200 + zip + PAYMENT-RESPONSE             │                         │
  │ ◄─────────────────────────────────────────── │                         │
```

### 1. Challenge (`api/x402.ts` → `handleProduct`, no proof)

- Rate-limited by the `x402_challenge` bucket (20/min/IP).
- **Optional payer binding:** a `X402-Payer: 0x…` header is recorded as
  `order.payer_declared`; a malformed one is rejected 400.
- Mints a `128-bit` secret `order_id`, derives a **per-order recipient address**,
  and computes the **exact** price amount.
- Writes the order record **fail-closed** (503 if the write fails — never hand out
  a challenge whose record is not durable).
- Returns `402` + base64 `PAYMENT-REQUIRED` (v2 challenge) + `X402-Order-Id`.
- The order carries `expires_at = now + X402_ORDER_TTL_SECONDS` (default 900s).

**Replay binding (finding #1):** the recipient address is a non-hardened child of
the merchant master public key:

```
tweak     = keccak256("x402-order-v1" ‖ orderId ‖ productId ‖ network) mod n
child_pub = master_pub + tweak·G
address   = last 20 bytes of keccak256(uncompressed child_pub)
```

A transfer pays *that order's own address*, so a paid tx for one order can never
satisfy another (collision ≈ 2¹²⁸). The merchant sweeps children offline with
`child_sk = (master_sk + tweak) mod n`.

### 2. Pay

The client transfers the exact USDC amount to the `payTo` address from the
challenge. Because the amount is the exact price (no nonce) and the address is
unique per order, amount uniqueness is no longer load-bearing.

### 3. Verify (`api/x402.ts` → `handleProduct`, with proof)

In order:
1. `X402-Order-Id` required → 400 if missing.
2. `readOrder` → 404 if the order is unknown.
3. `order.product_id` must match the requested product → 400 otherwise.
4. **Expiry (finding #8):** a `pending` order past `expires_at` → 410 (settled
   orders stay re-downloadable).
5. If `status === 'paid'` and the tx hash matches → idempotent re-download.
6. Rate-limited (`x402` bucket), then `verifyTransfer` (RPC).

`verifyTransfer` (service/x402.ts):
- Fetches the receipt + current block (retry + failover across RPC URLs).
- Requires `status === 0x1`, valid block heights, and `≥ X402_MIN_CONFIRMATIONS`.
- Decodes a strict 3-topic + 1-word ERC-20 `Transfer` to `payTo` for the exact
  amount (exact `===`, never `>=`).
- **Cross-check (finding #3):** if `X402_RPC_URL_VERIFY` is set, re-fetches the
  receipt from a second independent provider and requires agreement on
  status/block/decoded Transfer; disagreement fails closed.

### 4. Entitlement (`deliverProduct` → `streamProductZip`)

On success the order is marked `paid` (with the payer `from` address), the product
zip streams from R2 with a `PAYMENT-RESPONSE` header. **Payer binding (finding #12):**
if the client declared `X402-Payer`, the Transfer's `from` must match it (409
`payer_mismatch` otherwise) — a payment can't be attributed to the wrong buyer.

## Environment variables

| Var | Purpose | Default |
|---|---|---|
| `X402_ENABLED` | `true` to activate routes | off |
| `X402_PAYTO` | merchant master address | — |
| `X402_MASTER_PUB` | merchant master **public** key (secp256k1) | — (fails closed) |
| `X402_NETWORK` | `eip155:8453` / `eip155:84532` | mainnet |
| `X402_ASSET` | USDC contract | derived from network |
| `X402_RPC_URL` | primary RPC (use an API-keyed endpoint) | public Base RPC |
| `X402_RPC_URL_FALLBACK` | comma-separated failover RPCs | public list |
| `X402_RPC_URL_VERIFY` | second independent provider (cross-check) | off |
| `X402_MIN_CONFIRMATIONS` | reorg-safe confirmations | 5 |
| `X402_ASSET_DECIMALS` | USDC decimals | 6 |
| `X402_ORDER_TTL_SECONDS` | pending-order expiry | 900 |
| `X402_ORDERS_R2` | private bucket for the order ledger | falls back to `PRODUCTS` |
| `X402_FULFILLMENTS_R2` | private bucket for fulfillment markers | falls back to `PRODUCTS` |

## Owner actions still required (infra-dependent)

### A. API-keyed RPC + second provider (finding #3)

The code supports both; the owner must supply the credentials:

1. Create an app at a Base RPC provider (Alchemy, QuickNode, Infura, Coinbase CDP,
   or BlockPi) and copy the **Base mainnet** HTTPS endpoint (contains the API key).
2. Set `X402_RPC_URL` to that keyed URL.
3. (Recommended) create a second app at a *different* provider and set
   `X402_RPC_URL_VERIFY` to its URL. A non-empty but invalid value fails x402 closed.
4. Redeploy the Worker. Leave `X402_RPC_URL_FALLBACK` as public backstops.

### B. Private order-ledger + fulfillment buckets (finding #5)

The code reads the ledger/markers from private bindings when present; the owner
must create them (the code deliberately does **not** move live data):

1. In the Cloudflare dashboard, create two private R2 buckets (e.g.
   `datanest-x402-orders` and `datanest-x402-fulfillments`); leave their ACL
   **private** (no public domain / r2.dev URL).
2. Bind them to the `agent-mcp` Pages/Worker as `X402_ORDERS_R2` and
   `X402_FULFILLMENTS_R2`.
3. (Optional) copy existing `x402-orders/` and `fulfillments/` objects into the
   new buckets; until then the code falls back to `PRODUCTS`, so nothing breaks.

## Safety invariants (do not regress)

- Never log a full `order_id` — only `order_id_prefix` (finding #6).
- Never log the merchant private key; never put it in a Worker env/secret.
- Never create live charges, subscriptions, or capture funds.
- Fail closed on: missing/invalid `X402_MASTER_PUB`, invalid `X402_RPC_URL_VERIFY`,
  order-write failure, or RPC disagreement.
