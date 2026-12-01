import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleMcpRequest } from '../src/mcp/transport.js';
import type { Env } from '../src/types.js';

const env: Env = {
  STRIPE_SECRET_KEY: 'test-stripe-key',
  PUBLIC_BASE_URL: 'https://datanest-stores.com',
  CHECKOUT_ALLOWED_REDIRECT_HOSTS: 'datanest-stores.com',
};

afterEach(() => vi.restoreAllMocks());

function rpc(method: string, params?: unknown, id: number | string = 1) {
  return new Request('https://datanest-stores.com/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  // Streamable HTTP may return SSE framing even in JSON mode; unwrap "data:" lines.
  if (text.startsWith('event:') || text.includes('\ndata:') || text.startsWith('data:')) {
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return line ? JSON.parse(line.slice(5).trim()) : JSON.parse(text);
  }
  return JSON.parse(text);
}

async function initialize(): Promise<void> {
  await handleMcpRequest(
    rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    }),
    env,
  );
}
void initialize;


describe('MCP server (Streamable HTTP)', () => {
  it('lists all seven tools', async () => {
    const res = await handleMcpRequest(rpc('tools/list', {}), env);
    const body = await readJson(res);
    const names = (body.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'check_order_status',
        'compare_products',
        'create_checkout_link',
        'get_product_details',
        'get_product_preview',
        'get_purchase_access',
        'search_products',
      ].sort(),
    );
  });

  it('marks create_checkout_link as side-effecting (readOnlyHint false)', async () => {
    const res = await handleMcpRequest(rpc('tools/list', {}), env);
    const body = await readJson(res);
    const tool = (body.result.tools as any[]).find((t) => t.name === 'create_checkout_link');
    expect(tool.annotations.readOnlyHint).toBe(false);
    const search = (body.result.tools as any[]).find((t) => t.name === 'search_products');
    expect(search.annotations.readOnlyHint).toBe(true);
  });

  it('search_products returns structured results', async () => {
    const res = await handleMcpRequest(
      rpc('tools/call', { name: 'search_products', arguments: { query: 'pipeline', page_size: 3 } }),
      env,
    );
    const body = await readJson(res);
    const structured = body.result.structuredContent;
    expect(structured).toHaveProperty('results');
    expect(structured).toHaveProperty('total');
  });

  it('get_product_preview never leaks a signed URL', async () => {
    const listRes = await handleMcpRequest(
      rpc('tools/call', { name: 'search_products', arguments: { page_size: 1 } }),
      env,
    );
    const first = (await readJson(listRes)).result.structuredContent.results[0];
    const res = await handleMcpRequest(
      rpc('tools/call', { name: 'get_product_preview', arguments: { product_id: first.product_id } }),
      env,
    );
    const text = JSON.stringify(await readJson(res));
    expect(text).not.toMatch(/token=ey/); // no supabase signed token
    expect(text).not.toContain('/storage/v1/object/sign/');
  });
});
