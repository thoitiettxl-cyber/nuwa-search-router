import { fileURLToPath } from 'node:url';
import { INTENT_PRIORITY } from './intents.js';
import context7 from './providers/context7.js';
import firecrawlResearch from './providers/firecrawl-research.js';
import jev, { MODEL } from './providers/jev.js';
import { loadJsonDir } from './spec.js';

export { MODEL };

const BUILTIN_DIR = fileURLToPath(new URL('./providers', import.meta.url));
const CORE_JS = {
  'firecrawl-research': firecrawlResearch,
  context7,
  jev,
};
const CORE_ORDER = [
  'parallel',
  'firecrawl-research',
  'firecrawl-developer',
  'context7',
  'keenable',
  'youcom',
  'exa',
  'jev',
];

const { providers: builtinJson, errors: builtinErrors } = loadJsonDir(BUILTIN_DIR, {
  allowCore: true,
  existing: CORE_JS,
  checkPerms: false,
});
if (builtinErrors.length) {
  throw new Error(`Invalid built-in provider spec(s):\n${builtinErrors.join('\n')}`);
}

const allBuiltins = { ...CORE_JS, ...builtinJson };
const coreRegistry = {};
for (const id of CORE_ORDER) {
  if (!Object.hasOwn(allBuiltins, id)) throw new Error(`Missing core provider "${id}"`);
  coreRegistry[id] = allBuiltins[id];
}

// Core 8 providers in canonical v0.2.0 order (frozen).
export const registry = Object.freeze(coreRegistry);

// Core 6 specialist IDs in INTENT_PRIORITY order (frozen).
export const specialists = Object.freeze(
  INTENT_PRIORITY.map(intent => {
    const id = CORE_ORDER.find(cid => registry[cid].intent === intent);
    if (!id) throw new Error(`Missing core specialist for intent "${intent}"`);
    return id;
  }),
);

// All built-in providers loaded from ./providers/ (core 8 + built-in addons).
const orderedBuiltins = { ...coreRegistry };
for (const id of Object.keys(allBuiltins).sort()) {
  if (!Object.hasOwn(orderedBuiltins, id)) orderedBuiltins[id] = allBuiltins[id];
}
export const builtinCatalog = Object.freeze(orderedBuiltins);

export function loadCatalog(env = {}) {
  const catalog = { ...builtinCatalog };
  const errors = [];
  const rawDirs = env?.NUWA_SEARCH_PROVIDER_DIRS;
  if (typeof rawDirs === 'string' && rawDirs.trim()) {
    for (const dir of rawDirs.split(':').map(s => s.trim()).filter(Boolean)) {
      const { providers, errors: dirErrors } = loadJsonDir(dir, {
        allowCore: false,
        existing: catalog,
        checkPerms: true,
      });
      for (const [id, spec] of Object.entries(providers)) {
        catalog[id] = spec;
      }
      errors.push(...dirErrors);
    }
  }
  return Object.freeze({
    catalog: Object.freeze(catalog),
    errors: Object.freeze(errors),
  });
}

// The caller cannot set endpoints, keys, prices or provider permissions through tool input.
// Snapshot the operator's allowlist and share a single ledger across concurrent calls.
export function liveClient(env = {}, send = fetch) {
  const { catalog, errors: catalogErrors } = loadCatalog(env);
  const allowedList = (env.NUWA_SEARCH_PROVIDERS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const allowed = Object.freeze([...new Set(allowedList)]);
  const allow = new Set(allowed);

  const parsedPrimaries = (env.NUWA_SEARCH_PRIMARY || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const primaries = Object.freeze(parsedPrimaries.length ? [...new Set(parsedPrimaries)] : ['parallel']);
  const freshPrimary = typeof env.NUWA_SEARCH_FRESH_PRIMARY === 'string' ? env.NUWA_SEARCH_FRESH_PRIMARY.trim() : '';
  const fallback = env.NUWA_SEARCH_FALLBACK === '1';

  const enabled = !process.argv.includes('--offline');
  const cap = (value, def, max = def) => {
    if (value === undefined) return def;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : 0;
  };
  const limits = Object.freeze({
    ms: cap(env.NUWA_SEARCH_MAX_EXTRA_MS, 10000),
  });

  const keys = new Map();
  for (const provider of Object.values(catalog)) {
    const val = env[provider.key];
    if (typeof val === 'string' && val.length > 0) keys.set(provider.key, val);
  }
  const hasKey = id => Boolean(Object.hasOwn(catalog, id) && keys.has(catalog[id].key));
  const cooldowns = new Map();
  const parseRetryAfterMs = (value, now = Date.now()) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    let ms;
    if (/^\d+$/.test(trimmed)) {
      ms = Number(trimmed) * 1000;
    } else {
      const at = Date.parse(trimmed);
      if (Number.isNaN(at)) return null;
      ms = Math.max(0, at - now);
    }
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return Math.min(ms, 24 * 60 * 60 * 1000);
  };

  const call = async (id, text, signal, goal) => {
    signal?.throwIfAborted();
    const provider = Object.hasOwn(catalog, id) ? catalog[id] : undefined;
    const fail = (status, cost = 0) => ({ id, status, cost });
    if (!enabled || !provider || !allow.has(id)) return fail('disabled');
    const key = keys.get(provider.key);
    if (!key) return fail('missing_key');
    const cooldownUntil = cooldowns.get(id);
    if (cooldownUntil !== undefined) {
      if (cooldownUntil > Date.now()) return fail('cooldown');
      cooldowns.delete(id);
    }
    const url = new URL(provider.url);
    const headers = Object.assign({}, provider.headers);
    if (provider.auth?.type === 'header') {
      headers[provider.auth.name] = key;
    } else {
      headers.authorization = `Bearer ${key}`;
    }
    const timeout = provider.role === 'classifier'
      ? (provider.timeoutMs ?? 4000)
      : provider.role === 'specialist'
        ? Math.min(limits.ms, provider.timeoutMs ?? limits.ms)
        : (provider.timeoutMs ?? 10000);
    const opts = {
      method: provider.method || (provider.params ? 'GET' : 'POST'),
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    };
    if (signal) opts.signal = AbortSignal.any([signal, opts.signal]);
    const effectiveGoal = goal ?? text;
    if (provider.params) {
      for (const [k, v] of Object.entries(provider.params(text, effectiveGoal))) {
        url.searchParams.set(k, String(v));
      }
    } else {
      opts.method = 'POST';
      opts.body = JSON.stringify(provider.body(text, effectiveGoal));
      headers['content-type'] = 'application/json';
    }
    let response;
    try {
      response = await send(url, opts);
      if (!response.ok) {
        if (response.status === 429 || response.status === 503) {
          const now = Date.now();
          const retryMs = parseRetryAfterMs(response.headers?.get?.('retry-after'), now);
          if (retryMs !== null) cooldowns.set(id, Math.max(cooldowns.get(id) ?? 0, now + retryMs));
        }
        await response.body?.cancel();
        return fail('http_' + response.status, provider.price);
      }
      const data = await response.json();
      if (data === null || typeof data !== 'object') return fail('invalid_response', provider.price);
      if (data.success === false) return fail('provider_error', provider.price);
      if (provider.check && !provider.check(data)) return fail('provider_error', provider.price);
      const value = provider.read(data);
      if (provider.role === 'classifier') {
        const cost = Math.ceil(value.tokens * 42 / 1000);
        return { id, status: 'ok', cost, scores: value.scores };
      }
      const hits = value.slice(0, 5);
      return { id, status: !hits.length ? 'empty' : data.partial ? 'partial' : 'ok', cost: provider.price, hits };
    } catch (error) {
      signal?.throwIfAborted();
      if (opts.signal.aborted) return fail('timeout', provider.price);
      if (error instanceof SyntaxError || (response && error instanceof TypeError)) return fail('invalid_response', provider.price);
      if (error instanceof TypeError || error?.code) return fail('transport', provider.price);
      return fail('provider_error', provider.price);
    }
  };
  return Object.assign(call, { limits, catalog, allowed, primaries, freshPrimary, fallback, hasKey, catalogErrors });
}
