// Ordered by evidence type, not by the classifier's raw confidence.
// Prices are conservative micro-USD estimates per request, not account balances.
// Median ms are rounded network measurements from the Dec 29 v0.1.0 run
// (archive ba74c5df); admission estimates, not latency guarantees.
export const MODEL = 'jev-1.16.0';
const firecrawl = 'https://api.firecrawl.dev/v2/search';
const entry = (url, title, snippet) => ({ url, title, snippet });
const paperSites = { arxiv: 'arxiv.org/abs/', pmid: 'pubmed.ncbi.nlm.nih.gov/', pmcid: 'pmc.ncbi.nlm.nih.gov/articles/', doi: 'doi.org/' };
function paperLink(p) {
  const [kind, ...id] = p.primaryId.split(':');
  if (Object.hasOwn(paperSites, kind) && id.join(':')) return 'https://' + paperSites[kind] + id.join(':');
  for (const [type, path] of Object.entries(paperSites)) {
    const value = p.ids?.[type]?.[0];
    if (value) return 'https://' + path + value;
  }
  return p.url;
}

export const registry = {
  parallel: {
    key: 'PARALLEL_API_KEY', price: 1000, auth: 'x-api-key', medianMs: 607, capabilities: ['general'],
    url: 'https://api.parallel.ai/v1/search',
    body: q => ({ objective: q, search_queries: [q], mode: 'fast', max_chars_total: 100000 }),
    read: d => d.results.slice(0, 5).map(r => entry(r.url, r.title, r.excerpts?.join(' '))),
  },
  'firecrawl-research': {
    intent: 'papers', question: 'Does the requested evidence consist of scientific studies? A scientific topic by itself is insufficient.',
    key: 'FIRECRAWL_API_KEY', price: 0, medianMs: 1681, url: firecrawl + '/research/papers',
    params: q => ({ query: q, k: 5 }),
    read: d => d.results.map(p => entry(paperLink(p), p.title, p.abstract)),
  },
  'firecrawl-developer': {
    intent: 'issues', question: 'Does the user want a record from software development history, such as a bug report or code review?',
    key: 'FIRECRAWL_API_KEY', price: 4000, medianMs: 1029, url: firecrawl + '/developer',
    body: q => ({ query: q, k: 5, types: ['issue', 'pull_request'] }),
    read: d => d.results.map(r => entry(r.url, r.title, r.passages?.[0]?.text)),
  },
  context7: {
    intent: 'docs', question: 'Does the user want the reference documentation for a software interface? Mentioning an API as the subject of a change is not enough.',
    key: 'CONTEXT7_API_KEY', price: 5000, medianMs: 4150, url: 'https://context7.com/api/v3/search',
    params: q => ({ type: 'json', query: q }),
    read: d => [...d.codeSnippets, ...d.infoSnippets].sort((a, b) => a.rank - b.rank).slice(0, 5)
      .map(s => entry(s.codeId || s.pageId, s.codeTitle || s.breadcrumb || s.pageTitle, s.codeDescription || s.content)),
  },
  keenable: {
    intent: 'literal', question: 'Does the user need an exact text match rather than merely information about the named subject?',
    key: 'KEENABLE_API_KEY', price: 4000, medianMs: 524, auth: 'x-api-key', url: 'https://api.keenable.ai/v1/search',
    body: q => ({ query: q, max_results: 5 }),
    read: d => d.results.map(r => entry(r.url, r.title, r.snippet)),
  },
  youcom: {
    intent: 'news', question: 'Does the user want recent reporting on events? A version number alone is not news.',
    capabilities: ['news', 'announcement'], medianMs: 1396,
    key: 'YDC_API_KEY', price: 5000, auth: 'x-api-key', url: 'https://ydc-index.io/v1/search',
    body: q => ({ query: q, count: 5 }),
    read: d => d.results.web.map(r => entry(r.url, r.title, r.snippets?.join(' ') || r.description)),
  },
  exa: {
    intent: 'discovery', question: 'Is the goal to discover candidates by describing the desired concept? This includes finding alternatives, not ordinary factual explanations.',
    key: 'EXA_API_KEY', price: 4000, medianMs: 333, auth: 'x-api-key', url: 'https://api.exa.ai/search',
    body: q => ({ query: q, type: 'lite', numResults: 5, contents: { highlights: { maxCharacters: 500 } } }),
    read: d => d.results.map(r => entry(r.url, r.title, r.highlights?.join(' '))),
  },
};

export const specialists = Object.keys(registry).filter(id => registry[id].intent);
const questions = {
  clarify: { type: 'noul', instructions: 'Does a name in the request have multiple plausible referents that would lead to different answers, with too little context to identify the intended one?' },
  multiple: { type: 'noul', instructions: 'Does the user ask for distinct kinds of source material as separate deliverables? Multiple constraints on a single answer do not count.' },
};
for (const id of specialists) {
  const { intent, question } = registry[id];
  registry[id].capabilities ??= [intent];
  if (question) {
    if (questions[intent]) throw new Error('Duplicate question: ' + intent);
    questions[intent] = { type: 'noul', instructions: question };
  }
}
registry.jev = {
  key: 'TYPESAFE_API_KEY', price: Math.ceil(65536 * 42 / 1000), url: 'https://api.typesafe.ai/v1/systemone',
  body: goal => ({ model: MODEL, state: { public_search_goal: goal }, questions }),
  read(d) {
    const tokens = d.usage.input_tokens;
    if (d.model !== MODEL || !Number.isInteger(tokens) || tokens <= 0 || tokens > 65536) throw new TypeError('Invalid Jev usage');
    const scores = {};
    for (const key of Object.keys(questions)) {
      const answer = d.answers[key];
      if (answer?.type !== 'noul' || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) throw new TypeError('Invalid score');
      scores[key] = answer.noul;
    }
    return { scores, tokens };
  },
};

// The caller cannot set endpoints, keys, prices or provider permissions through tool input.
// Snapshot the operator's allowlist and share a single ledger across concurrent calls.
export function liveClient(env, send = fetch) {
  const allow = new Set((env.NUWA_SEARCH_PROVIDERS || '').split(',').map(s => s.trim()));
  let remaining = Number(env.NUWA_SEARCH_BUDGET_MICRO_USD);
  if (!Number.isSafeInteger(remaining) || remaining <= 0) remaining = 0;
  const enabled = remaining > 0 && !process.argv.includes('--offline');
  const cap = (value, fallback) => {
    if (value === undefined) return fallback;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, fallback) : 0;
  };
  const limits = Object.freeze({
    microUSD: cap(env.NUWA_SEARCH_MAX_EXTRA_MICRO_USD, 10000),
    ms: cap(env.NUWA_SEARCH_MAX_EXTRA_MS, 10000),
  });
  const call = async (id, text, signal) => {
    signal?.throwIfAborted();
    const provider = registry[id];
    const fail = (status, cost = 0) => ({ id, status, cost });
    if (!enabled || !allow.has(id)) return fail('disabled');
    const key = env[provider.key];
    if (!key) return fail('missing_key');
    if (provider.price > remaining) return fail('budget');
    const url = new URL(provider.url);
    const headers = provider.auth ? { [provider.auth]: key } : { authorization: `Bearer ${key}` };
    const timeout = provider.intent ? limits.ms : id === 'jev' ? 4000 : 10000;
    const opts = { headers, redirect: 'error', signal: AbortSignal.timeout(timeout) };
    if (signal) opts.signal = AbortSignal.any([signal, opts.signal]);
    if (provider.params) url.search = new URLSearchParams(provider.params(text)).toString();
    else {
      opts.method = 'POST';
      opts.body = JSON.stringify(provider.body(text));
      headers['content-type'] = 'application/json';
    }
    // Never refund an unresolved dispatch or retry an uncertain charge.
    remaining -= provider.price;
    let response;
    try {
      response = await send(url, opts);
      if (!response.ok) {
        await response.body?.cancel();
        return fail('http_' + response.status, provider.price);
      }
      const data = await response.json();
      if (data.success === false) return fail('provider_error', provider.price);
      const value = provider.read(data);
      if (id === 'jev') {
        const cost = Math.ceil(value.tokens * 42 / 1000);
        remaining += provider.price - cost;
        return { id, status: 'ok', cost, scores: value.scores };
      }
      const hits = value.slice(0, 5);
      return { id, status: data.partial ? 'partial' : hits.length ? 'ok' : 'empty', cost: provider.price, hits };
    } catch (error) {
      signal?.throwIfAborted();
      if (opts.signal.aborted) return fail('timeout', provider.price);
      if (error instanceof SyntaxError || (response && error instanceof TypeError)) return fail('invalid_response', provider.price);
      if (error instanceof TypeError || error?.code) return fail('transport', provider.price);
      throw error;
    }
  };
  return Object.assign(call, { limits });
}
