// Structured logging. Emits single-line JSON to the Worker log stream.
// STRICT RULE: never log PII or payment data (emails, card data, tokens, signed
// URLs, full Stripe objects). Only stable identifiers and outcomes.

type LogLevel = 'info' | 'warn' | 'error';

export interface LogFields {
  event: string;
  [k: string]: unknown;
}

// Keys that must never be logged even if a caller passes them by mistake.
const REDACT = new Set([
  'email',
  'buyer_email',
  'customer_email',
  'download_url',
  'signed_url',
  'authorization',
  'apikey',
  'stripe_secret_key',
  'session_secret',
]);

function scrub(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (REDACT.has(k.toLowerCase())) {
      out[k] = '[redacted]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function log(level: LogLevel, fields: LogFields): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: 'datanest-agent-mcp',
    ...scrub(fields),
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const logInfo = (fields: LogFields) => log('info', fields);
export const logWarn = (fields: LogFields) => log('warn', fields);
export const logError = (fields: LogFields) => log('error', fields);
