// =============================================================================
// esbuild config — bundles the agent commerce Worker into two output shapes:
//
//   1. dist/_worker.js          -> advanced mode (all requests hit the Worker;
//                                 kept for local `wrangler pages dev` testing).
//   2. dist/functions/[[path]].js -> Pages Functions mode. Deployed alongside
//                                 _routes.json so ONLY the dynamic routes
//                                 (/mcp, /api/*, /health, .well-known manifests)
//                                 invoke the Function; static assets stay free.
//
// data/catalog.json is embedded at build time via a JSON import, so the
// Function needs NO database or service-role key for read/checkout paths.
// =============================================================================
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('dist', { recursive: true });
mkdirSync('dist/functions', { recursive: true });

const common = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  conditions: ['workerd', 'worker', 'browser'],
  mainFields: ['module', 'main'],
  loader: { '.json': 'json' },
  logLevel: 'info',
  // The Pages runtime provides these globals; keep them external.
  external: ['cloudflare:workers', 'node:*'],
};

await build({
  ...common,
  entryPoints: ['src/worker.ts'],
  outfile: 'dist/_worker.js',
});

await build({
  ...common,
  entryPoints: ['src/functions.ts'],
  outfile: 'dist/functions/[[path]].js',
});

console.log('Built dist/_worker.js and dist/functions/[[path]].js');
