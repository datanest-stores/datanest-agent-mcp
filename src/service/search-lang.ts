// search-lang.ts — query understanding for the catalogue search.
//
// Agents and humans phrase queries as intents ("add auth to my SaaS",
// "reduce my AWS bill"), not as product nouns. This module turns a raw query
// into a set of weighted search terms: it strips stopwords, expands a curated
// synonym/intent map, and yields token variants for partial + fuzzy matching.
//
// The synonym map is intentionally small and hand-curated (no ML); it targets
// the high-intent phrasings agents actually use for this developer catalogue.

const STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'to', 'for', 'of', 'in', 'on', 'with', 'my', 'me',
  'i', 'we', 'our', 'your', 'you', 'is', 'it', 'this', 'that', 'these', 'those',
  'need', 'want', 'help', 'please', 'how', 'do', 'can', 'add', 'get', 'set', 'up',
  'setup', 'build', 'make', 'create', 'use', 'using', 'some', 'any', 'best',
  'good', 'new', 'app', 'apps', 'application', 'project', 'thing', 'stuff',
  'production', 'prod', 'simple', 'quick', 'easy', 'about', 'into', 'from',
  'looking', 'find', 'show', 'give', 'want', 'would', 'like', 'am', 'are', 'be',
  'have', 'has', 'will', 'just', 'also', 'or', 'as', 'at', 'by', 'so',
  'pass', 'passing', 'passed', 'take', 'taking', 'taken', 'learn', 'learning',
  'work', 'working', 'run', 'running', 'try', 'trying', 'start', 'starting',
]);

// term (already lowercased) -> extra terms to also match. Bidirectional intent
// coverage: both the short handle and the concrete tech names.
const SYNONYMS: Record<string, string[]> = {
  auth: ['authentication', 'authorization', 'oauth', 'jwt', 'sso', 'login', 'session'],
  authentication: ['auth', 'oauth', 'jwt', 'sso', 'login'],
  login: ['authentication', 'auth', 'oauth', 'session'],
  soc2: ['compliance', 'audit', 'security', 'controls'],
  compliance: ['soc2', 'gdpr', 'hipaa', 'audit', 'security'],
  gdpr: ['compliance', 'privacy', 'audit'],
  audit: ['compliance', 'soc2', 'security', 'review'],
  k8s: ['kubernetes', 'container', 'orchestration'],
  kubernetes: ['k8s', 'container', 'helm', 'orchestration'],
  container: ['docker', 'kubernetes', 'k8s'],
  docker: ['container', 'compose', 'dockerfile'],
  cost: ['cost-optimization', 'billing', 'budget', 'savings', 'finops', 'spend'],
  bill: ['cost', 'billing', 'cost-optimization', 'spend'],
  billing: ['cost', 'cost-optimization', 'invoice'],
  cheap: ['cost', 'budget', 'cost-optimization'],
  scrape: ['scraping', 'crawler', 'crawl', 'extraction', 'spider'],
  scraping: ['scrape', 'crawler', 'extraction'],
  crawl: ['scraping', 'crawler', 'spider'],
  monitor: ['monitoring', 'observability', 'metrics', 'alerting', 'prometheus', 'grafana'],
  monitoring: ['monitor', 'observability', 'metrics', 'alerting'],
  observability: ['monitoring', 'tracing', 'metrics', 'logging'],
  logging: ['logs', 'observability', 'monitoring'],
  ci: ['cicd', 'ci/cd', 'pipeline', 'github-actions', 'gitlab', 'jenkins'],
  cicd: ['ci', 'pipeline', 'deployment', 'github-actions'],
  pipeline: ['cicd', 'ci', 'etl', 'workflow', 'orchestration'],
  deploy: ['deployment', 'cicd', 'release', 'ship'],
  deployment: ['deploy', 'cicd', 'release', 'kubernetes'],
  interview: ['interview-prep', 'coding-interview', 'system-design', 'leetcode', 'hiring'],
  resume: ['cv', 'resume', 'portfolio', 'job'],
  job: ['career', 'hiring', 'resume', 'interview'],
  chatbot: ['chatbot', 'conversational', 'assistant', 'llm', 'chat'],
  chat: ['chatbot', 'conversational', 'llm', 'assistant'],
  rag: ['retrieval', 'vector', 'embeddings', 'rag', 'llm'],
  llm: ['ai', 'gpt', 'openai', 'anthropic', 'model', 'prompt'],
  ai: ['llm', 'ml', 'machine-learning', 'model'],
  agent: ['agents', 'agentic', 'mcp', 'tool-calling', 'autonomous'],
  mcp: ['model-context-protocol', 'agent', 'tool', 'server'],
  ml: ['machine-learning', 'ai', 'model', 'training'],
  api: ['rest', 'graphql', 'endpoint', 'gateway', 'webhook'],
  database: ['db', 'sql', 'postgres', 'mysql', 'schema', 'migration'],
  db: ['database', 'sql', 'postgres'],
  postgres: ['postgresql', 'database', 'sql'],
  migrate: ['migration', 'upgrade', 'port', 'transition'],
  migration: ['migrate', 'upgrade', 'schema', 'transition'],
  upgrade: ['migration', 'migrate', 'version', 'update'],
  security: ['secure', 'hardening', 'vulnerability', 'cve', 'threat', 'audit'],
  secrets: ['secret', 'vault', 'credentials', 'rotation', 'keys'],
  vulnerability: ['cve', 'security', 'scanning', 'exploit'],
  cve: ['vulnerability', 'security', 'patch'],
  iam: ['permissions', 'roles', 'access', 'policy', 'least-privilege'],
  terraform: ['iac', 'infrastructure', 'hcl', 'provisioning'],
  iac: ['terraform', 'infrastructure', 'ansible'],
  frontend: ['react', 'vue', 'ui', 'web', 'component'],
  backend: ['api', 'server', 'service', 'microservice'],
  serverless: ['lambda', 'functions', 'cloudflare', 'workers'],
  data: ['dataset', 'analytics', 'warehouse', 'lakehouse'],
  etl: ['data', 'airflow', 'transformation', 'ingestion'],
  analytics: ['dashboard', 'metrics', 'data', 'reporting'],
  test: ['testing', 'tests', 'qa', 'coverage', 'pytest'],
  testing: ['test', 'qa', 'coverage', 'eval'],
};

export interface QueryTerm {
  /** The primary token from the user's query. */
  token: string;
  /** token + curated synonyms; a match on ANY counts as matching this term. */
  variants: string[];
}

/** Turn a raw query into weighted terms (stopwords removed, synonyms expanded). */
export function parseQuery(raw: string): QueryTerm[] {
  const words = raw
    .toLowerCase()
    .replace(/[^a-z0-9+.#/\- ]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[-/.]+|[-/.]+$/g, ''))
    .filter(Boolean);

  const seen = new Set<string>();
  const terms: QueryTerm[] = [];
  for (const w of words) {
    if (w.length < 2) continue;
    if (STOPWORDS.has(w)) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    const variants = new Set<string>([w]);
    for (const syn of SYNONYMS[w] ?? []) variants.add(syn);
    // Also match a trailing-plural/singular form crudely.
    if (w.endsWith('s') && w.length > 3) variants.add(w.slice(0, -1));
    else variants.add(w + 's');
    terms.push({ token: w, variants: [...variants] });
  }
  // If the query was ALL stopwords (e.g. "help me build an app"), fall back to
  // the raw non-stopword-less tokens so we still attempt a match.
  if (terms.length === 0) {
    for (const w of words) {
      if (w.length >= 3 && !seen.has(w)) {
        seen.add(w);
        terms.push({ token: w, variants: [w] });
      }
    }
  }
  return terms;
}

/** Levenshtein distance (capped) for cheap typo tolerance on short tokens. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    let rowMin = dp[0]!;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
      prev = tmp;
      rowMin = Math.min(rowMin, dp[j]!);
    }
    if (rowMin > max) return max + 1; // early out
  }
  return dp[b.length]!;
}
