// Typed errors for the agent commerce layer. Each maps to an HTTP status and a
// stable machine-readable `code` so agents can branch on failures deterministically.

export class AgentError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export const notFound = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(404, 'not_found', msg, details);

export const badRequest = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(400, 'bad_request', msg, details);

export const forbidden = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(403, 'forbidden', msg, details);

export const unauthorized = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(401, 'unauthorized', msg, details);

export const rateLimited = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(429, 'rate_limited', msg, details);

export const notSellable = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(422, 'not_agent_sellable', msg, details);

export const upstream = (msg: string, details?: Record<string, unknown>) =>
  new AgentError(502, 'upstream_error', msg, details);
