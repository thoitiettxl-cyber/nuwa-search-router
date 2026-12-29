import { expect, test } from 'bun:test';
import { registry, builtinCatalog, liveClient } from '../providers.js';
import { route } from '../router.js';

const CORE_IDS = [
  'parallel',
  'firecrawl-research',
  'firecrawl-developer',
  'context7',
  'keenable',
  'youcom',
  'exa',
  'jev',
];

const VAULT_IDS = [
  'serper',
  'serper-news',
  'serper-scholar',
  'jina',
  'exa-personal',
  'searlo',
  'searlo-scholar',
  'treg',
  'treg-news',
];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function getHeader(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function jevPayload(overrides = {}) {
  const keys = ['clarify', 'multiple', 'papers', 'issues', 'docs', 'literal', 'news', 'discovery'];
  const answers = {};
  for (const k of keys) {
    answers[k] = { type: 'noul', noul: overrides[k] ?? 0.05 };
  }
  return {
    model: 'jev-1.16.0',
    usage: { input_tokens: 120 },
    answers,
  };
}

test('vault modules exist in builtinCatalog, do not pollute core registry, and default to DENY', async () => {
  expect(Object.keys(registry).sort()).toEqual([...CORE_IDS].sort());
  for (const id of VAULT_IDS) {
    expect(builtinCatalog[id]).toBeDefined();
    expect(registry[id]).toBeUndefined();
  }

  const env = {
    SERPER_API_KEY: 'serper-secret',
    JINA_API_KEY: 'jina-secret',
    EXA_PERSONAL_API_KEY: 'exa-p-secret',
    SEARLO_API_KEY: 'searlo-secret',
    TREG_API_KEY: 'treg-secret',
  };
  let calls = 0;
  const call = liveClient(env, async () => {
    calls += 1;
    return jsonResponse({});
  });

  for (const id of VAULT_IDS) {
    const res = await call(id, 'test query');
    expect(res.status).toBe('disabled');
  }
  expect(calls).toBe(0);
});

const BUDGET = { NUWA_SEARCH_BUDGET_MICRO_USD: '100000' };

test('serper contract: POST, X-API-KEY, organic items', async () => {
  let seen;
  const call = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'serper', SERPER_API_KEY: 'k-serper' },
    async (url, init) => {
      seen = { url: String(url), init };
      return jsonResponse({
        organic: [
          { link: 'https://example.com/serper-1', title: 'Serper 1', snippet: 'Serper snippet 1' },
        ],
      });
    },
  );

  const res = await call('serper', 'bun runtime');
  expect(res.status).toBe('ok');
  expect(seen.url).toBe('https://google.serper.dev/search');
  expect(seen.init.method).toBe('POST');
  expect(getHeader(seen.init.headers, 'X-API-KEY')).toBe('k-serper');
  expect(JSON.parse(seen.init.body)).toEqual({ q: 'bun runtime', num: 5 });
  expect(res.hits).toEqual([
    { url: 'https://example.com/serper-1', title: 'Serper 1', snippet: 'Serper snippet 1' },
  ]);
});

test('serper-news contract: POST /news, X-API-KEY, news items', async () => {
  let seen;
  const call = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'serper-news', SERPER_API_KEY: 'k-serper' },
    async (url, init) => {
      seen = { url: String(url), init };
      return jsonResponse({
        news: [
          { link: 'https://news.example.com/1', title: 'Breaking 1', snippet: 'News snippet 1' },
        ],
      });
    },
  );

  const res = await call('serper-news', 'ai release today');
  expect(res.status).toBe('ok');
  expect(seen.url).toBe('https://google.serper.dev/news');
  expect(seen.init.method).toBe('POST');
  expect(getHeader(seen.init.headers, 'X-API-KEY')).toBe('k-serper');
  expect(JSON.parse(seen.init.body)).toEqual({ q: 'ai release today', num: 5 });
  expect(res.hits).toEqual([
    { url: 'https://news.example.com/1', title: 'Breaking 1', snippet: 'News snippet 1' },
  ]);
});

test('serper-scholar contract: POST /scholar reads organic (not scholar) with publicationInfo fallback', async () => {
  let seen;
  const call = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'serper-scholar', SERPER_API_KEY: 'k-serper' },
    async (url, init) => {
      seen = { url: String(url), init };
      return jsonResponse({
        scholar: [{ link: 'https://wrong.example.com', title: 'Wrong', snippet: 'Ignored' }],
        organic: [
          { link: 'https://arxiv.org/abs/1', title: 'Paper 1', snippet: 'Abstract 1' },
          { link: 'https://arxiv.org/abs/2', title: 'Paper 2', publicationInfo: 'NeurIPS 2026' },
        ],
      });
    },
  );

  const res = await call('serper-scholar', 'attention mechanisms');
  expect(res.status).toBe('ok');
  expect(seen.url).toBe('https://google.serper.dev/scholar');
  expect(seen.init.method).toBe('POST');
  expect(getHeader(seen.init.headers, 'X-API-KEY')).toBe('k-serper');
  expect(JSON.parse(seen.init.body)).toEqual({ q: 'attention mechanisms', num: 5 });
  expect(res.hits).toEqual([
    { url: 'https://arxiv.org/abs/1', title: 'Paper 1', snippet: 'Abstract 1' },
    { url: 'https://arxiv.org/abs/2', title: 'Paper 2', snippet: 'NeurIPS 2026' },
  ]);
});

test('jina contract: POST, Bearer auth, cost-control headers, code 200 ok vs code 429 provider_error', async () => {
  let seen;
  const callOk = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'jina', JINA_API_KEY: 'k-jina' },
    async (url, init) => {
      seen = { url: String(url), init };
      return jsonResponse({
        code: 200,
        data: [
          { url: 'https://jina.ai/doc1', title: 'Jina 1', description: 'Desc 1' },
          { url: 'https://jina.ai/doc2', title: 'Jina 2', content: 'Fallback content 2' },
        ],
      });
    },
  );

  const okRes = await callOk('jina', 'vector search');
  expect(okRes.status).toBe('ok');
  expect(seen.url).toBe('https://s.jina.ai/');
  expect(seen.init.method).toBe('POST');
  expect(getHeader(seen.init.headers, 'Authorization')).toBe('Bearer k-jina');
  expect(getHeader(seen.init.headers, 'accept')).toBe('application/json');
  expect(getHeader(seen.init.headers, 'x-respond-with')).toBe('no-content');
  expect(getHeader(seen.init.headers, 'x-retain-images')).toBe('none');
  expect(JSON.parse(seen.init.body)).toEqual({ q: 'vector search', num: 5 });
  expect(okRes.hits).toEqual([
    { url: 'https://jina.ai/doc1', title: 'Jina 1', snippet: 'Desc 1' },
    { url: 'https://jina.ai/doc2', title: 'Jina 2', snippet: 'Fallback content 2' },
  ]);

  const callErr = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'jina', JINA_API_KEY: 'k-jina' },
    async () => jsonResponse({ code: 429, data: [] }),
  );
  const errRes = await callErr('jina', 'vector search');
  expect(errRes.status).toBe('provider_error');
});

test('exa-personal contract: POST, x-api-key, lite highlights joined with space', async () => {
  let seen;
  const call = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'exa-personal', EXA_PERSONAL_API_KEY: 'k-exa-p' },
    async (url, init) => {
      seen = { url: String(url), init };
      return jsonResponse({
        results: [
          {
            url: 'https://exa.example.com/1',
            title: 'Exa Personal 1',
            highlights: ['First highlight.', 'Second highlight.'],
          },
        ],
      });
    },
  );

  const res = await call('exa-personal', 'semantic discovery');
  expect(res.status).toBe('ok');
  expect(seen.url).toBe('https://api.exa.ai/search');
  expect(seen.init.method).toBe('POST');
  expect(getHeader(seen.init.headers, 'x-api-key')).toBe('k-exa-p');
  expect(JSON.parse(seen.init.body)).toEqual({
    query: 'semantic discovery',
    type: 'lite',
    numResults: 5,
    contents: { highlights: { maxCharacters: 500 } },
  });
  expect(res.hits).toEqual([
    {
      url: 'https://exa.example.com/1',
      title: 'Exa Personal 1',
      snippet: 'First highlight. Second highlight.',
    },
  ]);
});

test('searlo & searlo-scholar contracts: GET with q and limit=5, x-api-key, organic items', async () => {
  const seen = [];
  const call = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'searlo,searlo-scholar', SEARLO_API_KEY: 'k-searlo' },
    async (url, init) => {
      const href = String(url);
      seen.push({ url: href, init });
      if (href.includes('/search/web')) {
        return jsonResponse({
          organic: [
            { link: 'https://searlo.example.com/w1', title: 'Web 1', description: 'Desc fallback' },
          ],
        });
      }
      return jsonResponse({
        organic: [
          { link: 'https://searlo.example.com/s1', title: 'Scholar 1', publication: 'ICML 2026' },
        ],
      });
    },
  );

  const webRes = await call('searlo', 'bun sqlite');
  expect(webRes.status).toBe('ok');
  const webUrl = new URL(seen[0].url);
  expect(`${webUrl.origin}${webUrl.pathname}`).toBe('https://api.searlo.tech/api/v1/search/web');
  expect(webUrl.searchParams.get('q')).toBe('bun sqlite');
  expect(webUrl.searchParams.get('limit')).toBe('5');
  expect(seen[0].init.method ?? 'GET').toBe('GET');
  expect(getHeader(seen[0].init.headers, 'x-api-key')).toBe('k-searlo');
  expect(webRes.hits).toEqual([
    { url: 'https://searlo.example.com/w1', title: 'Web 1', snippet: 'Desc fallback' },
  ]);

  const scholarRes = await call('searlo-scholar', 'diffusion models');
  expect(scholarRes.status).toBe('ok');
  const scholarUrl = new URL(seen[1].url);
  expect(`${scholarUrl.origin}${scholarUrl.pathname}`).toBe('https://api.searlo.tech/api/v1/search/scholar');
  expect(scholarUrl.searchParams.get('q')).toBe('diffusion models');
  expect(scholarUrl.searchParams.get('limit')).toBe('5');
  expect(seen[1].init.method ?? 'GET').toBe('GET');
  expect(getHeader(seen[1].init.headers, 'x-api-key')).toBe('k-searlo');
  expect(scholarRes.hits).toEqual([
    { url: 'https://searlo.example.com/s1', title: 'Scholar 1', snippet: 'ICML 2026' },
  ]);
});

test('treg & treg-news contracts: POST, X-Treg-Token, output.results with link/description fallbacks', async () => {
  const seen = [];
  const call = liveClient(
    { ...BUDGET, NUWA_SEARCH_PROVIDERS: 'treg,treg-news', TREG_API_KEY: 'k-treg' },
    async (url, init) => {
      seen.push({ url: String(url), init });
      return jsonResponse({
        output: {
          results: [
            { url: 'https://treg.example.com/1', title: 'Treg 1', snippet: 'Primary snippet' },
            { link: 'https://treg.example.com/2', title: 'Treg 2', description: 'Fallback desc' },
          ],
        },
      });
    },
  );

  const webRes = await call('treg', 'local llm');
  expect(webRes.status).toBe('ok');
  expect(seen[0].url).toBe('https://treg.to/call/treg.web.search:free');
  expect(seen[0].init.method).toBe('POST');
  expect(getHeader(seen[0].init.headers, 'X-Treg-Token')).toBe('k-treg');
  expect(JSON.parse(seen[0].init.body)).toEqual({ q: 'local llm', limit: 5, contents: false });
  expect(webRes.hits).toEqual([
    { url: 'https://treg.example.com/1', title: 'Treg 1', snippet: 'Primary snippet' },
    { url: 'https://treg.example.com/2', title: 'Treg 2', snippet: 'Fallback desc' },
  ]);

  const newsRes = await call('treg-news', 'tech news');
  expect(newsRes.status).toBe('ok');
  expect(seen[1].url).toBe('https://treg.to/call/treg.web.search.news:free');
  expect(seen[1].init.method).toBe('POST');
  expect(getHeader(seen[1].init.headers, 'X-Treg-Token')).toBe('k-treg');
  expect(JSON.parse(seen[1].init.body)).toEqual({ q: 'tech news', limit: 5 });
  expect(newsRes.hits).toEqual([
    { url: 'https://treg.example.com/1', title: 'Treg 1', snippet: 'Primary snippet' },
    { url: 'https://treg.example.com/2', title: 'Treg 2', snippet: 'Fallback desc' },
  ]);
});

test('routing integration: multi-primary failover from parallel (http_429) to serper recovers to ok and records both calls', async () => {
  const env = {
    ...BUDGET,
    NUWA_SEARCH_PROVIDERS: 'parallel,serper,jina,searlo,treg',
    NUWA_SEARCH_PRIMARY: 'parallel,serper,jina,searlo,treg',
    PARALLEL_API_KEY: 'k-parallel',
    SERPER_API_KEY: 'k-serper',
    JINA_API_KEY: 'k-jina',
    SEARLO_API_KEY: 'k-searlo',
    TREG_API_KEY: 'k-treg',
  };

  const call = liveClient(env, async (url) => {
    const href = String(url);
    if (href.includes('parallel.ai')) {
      return jsonResponse({ error: 'rate limited' }, 429);
    }
    if (href === 'https://google.serper.dev/search') {
      return jsonResponse({
        organic: [
          { link: 'https://serper-fallback.example.com/1', title: 'Serper Fallback', snippet: 'Recovered' },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const out = await route({ mode: 'fast', goals: [{ goal: 'bun release notes' }] }, call);
  const group = out.groups[0];
  expect(group.status).toBe('ok');
  expect(group.calls.map(c => `${c.id}:${c.status}`)).toEqual(['parallel:http_429', 'serper:ok']);
  expect(out.estimatedMicroUSD).toBe(2000);
  expect(group.sources.some(s => s.url === 'https://serper-fallback.example.com/1')).toBe(true);
});

test('routing integration: news specialist failover treg-news (http_429) -> serper-news (ok) before youcom', async () => {
  const env = {
    ...BUDGET,
    NUWA_SEARCH_PROVIDERS: 'parallel,jev,treg-news,serper-news,youcom',
    NUWA_SEARCH_FALLBACK: '1',
    PARALLEL_API_KEY: 'k-parallel',
    TYPESAFE_API_KEY: 'k-jev',
    TREG_API_KEY: 'k-treg',
    SERPER_API_KEY: 'k-serper',
    YDC_API_KEY: 'k-you',
  };

  const called = [];
  const call = liveClient(env, async (url) => {
    const href = String(url);
    called.push(href);
    if (href.includes('parallel.ai')) {
      return jsonResponse({ results: [] });
    }
    if (href.includes('typesafe.ai')) {
      return jsonResponse(jevPayload({ news: 0.92 }));
    }
    if (href === 'https://treg.to/call/treg.web.search.news:free') {
      return jsonResponse({ error: 'rate limited' }, 429);
    }
    if (href === 'https://google.serper.dev/news') {
      return jsonResponse({
        news: [
          { link: 'https://news.example.com/serper-win', title: 'Serper News Hit', snippet: 'Latest update' },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const out = await route({ mode: 'deep', goals: [{ goal: 'latest semiconductor news today' }] }, call);
  const group = out.groups[0];
  expect(group.status).toBe('ok');
  const ids = group.calls.map(c => `${c.id}:${c.status}`);
  expect(ids).toContain('treg-news:http_429');
  expect(ids).toContain('serper-news:ok');
  expect(group.evidence[0].provider).toBe('serper-news');
  expect(called.some(u => u.includes('ydc-index.io'))).toBe(false);
  expect(group.sources.some(s => s.url === 'https://news.example.com/serper-win')).toBe(true);
});

test('routing integration: discovery specialist failover exa (http_402) -> exa-personal (ok) respects NUWA_SEARCH_MAX_EXTRA_MICRO_USD', async () => {
  const env = {
    ...BUDGET,
    NUWA_SEARCH_PROVIDERS: 'parallel,jev,exa,exa-personal',
    NUWA_SEARCH_FALLBACK: '1',
    PARALLEL_API_KEY: 'k-parallel',
    TYPESAFE_API_KEY: 'k-jev',
    EXA_API_KEY: 'k-exa',
    EXA_PERSONAL_API_KEY: 'k-exa-p',
  };

  const makeTransport = () => async (url, init) => {
    const href = String(url);
    if (href.includes('parallel.ai')) {
      return jsonResponse({ results: [{ url: 'https://blog.example/list', title: 'List', excerpts: ['Summary'] }] });
    }
    if (href.includes('typesafe.ai')) {
      return jsonResponse(jevPayload({ discovery: 0.91 }));
    }
    if (href === 'https://api.exa.ai/search') {
      if (getHeader(init.headers, 'x-api-key') === 'k-exa') {
        return jsonResponse({ error: 'payment required' }, 402);
      }
      return jsonResponse({
        results: [
          {
            url: 'https://discover.example.com/exa-personal',
            title: 'Exa Personal Discovery',
            highlights: ['Great match', 'for discovery'],
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // Default max extra (10,000 micro-USD) allows 4000 + 4000 failover
  const out = await route({ mode: 'smart', goals: [{ goal: 'find obscure local-first sync engines' }] }, liveClient(env, makeTransport()));
  const group = out.groups[0];
  expect(group.status).toBe('ok');
  const ids = group.calls.map(c => `${c.id}:${c.status}`);
  expect(ids).toContain('exa:http_402');
  expect(ids).toContain('exa-personal:ok');
  expect(group.sources.some(s => s.url === 'https://discover.example.com/exa-personal')).toBe(true);

  // Tight cap (5,000 micro-USD) blocks second 4000 specialist call -> partial
  const capped = await route(
    { mode: 'smart', goals: [{ goal: 'find obscure local-first sync engines' }] },
    liveClient({ ...env, NUWA_SEARCH_MAX_EXTRA_MICRO_USD: '5000' }, makeTransport()),
  );
  expect(capped.groups[0].status).toBe('partial');
  expect(capped.groups[0].calls.map(c => `${c.id}:${c.status}`)).toEqual(['parallel:ok', 'jev:ok', 'exa:http_402']);

  // Deep 2-specialist goal (context7=5000 + exa=4000 = 9000): default 10000 blocks exa-personal (4000),
  // whereas NUWA_SEARCH_MAX_EXTRA_MICRO_USD=20000 permits failover while keeping Deep admission at 10000.
  const deepEnv = {
    ...env,
    NUWA_SEARCH_PROVIDERS: 'parallel,jev,context7,exa,exa-personal',
    CONTEXT7_API_KEY: 'k-c7',
  };
  const makeDeepTransport = () => async (url, init) => {
    const href = String(url);
    if (href.includes('parallel.ai')) {
      return jsonResponse({ results: [{ url: 'https://blog.example/overview', title: 'Overview', excerpts: ['Brief'] }] });
    }
    if (href.includes('typesafe.ai')) {
      return jsonResponse(jevPayload({ docs: 0.92, discovery: 0.91, multiple: 0.90 }));
    }
    if (href.includes('context7.com')) {
      return jsonResponse({
        codeSnippets: [
          {
            codeId: 'https://docs.example.com/sync/api',
            codeTitle: 'Sync Engine API Reference',
            codeDescription: 'Official API documentation for local-first sync',
            rank: 1,
          },
        ],
        infoSnippets: [],
      });
    }
    if (href === 'https://api.exa.ai/search') {
      if (getHeader(init.headers, 'x-api-key') === 'k-exa') {
        return jsonResponse({ error: 'rate limited' }, 429);
      }
      return jsonResponse({
        results: [
          {
            url: 'https://github.com/org/sync-engine-a',
            title: 'Sync Engine A',
            highlights: ['Local-first sync'],
          },
          {
            url: 'https://github.com/org/sync-engine-b',
            title: 'Sync Engine B',
            highlights: ['CRDT sync'],
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const defaultDeep = await route(
    { mode: 'deep', goals: [{ goal: 'compare local-first sync engines and their API docs' }] },
    liveClient(deepEnv, makeDeepTransport()),
  );
  expect(defaultDeep.groups[0].status).toBe('partial');
  expect(defaultDeep.groups[0].calls.map(c => `${c.id}:${c.status}`)).not.toContain('exa-personal:ok');

  const raisedDeep = await route(
    { mode: 'deep', goals: [{ goal: 'compare local-first sync engines and their API docs' }] },
    liveClient({ ...deepEnv, NUWA_SEARCH_MAX_EXTRA_MICRO_USD: '20000' }, makeDeepTransport()),
  );
  expect(raisedDeep.groups[0].status).toBe('ok');
  expect(raisedDeep.groups[0].calls.map(c => `${c.id}:${c.status}`)).toContain('exa:http_429');
  expect(raisedDeep.groups[0].calls.map(c => `${c.id}:${c.status}`)).toContain('exa-personal:ok');
});

test('routing integration: papers specialist failover firecrawl-research (http_503) -> serper-scholar (ok)', async () => {
  const env = {
    ...BUDGET,
    NUWA_SEARCH_PROVIDERS: 'parallel,jev,firecrawl-research,serper-scholar,searlo-scholar',
    NUWA_SEARCH_FALLBACK: '1',
    PARALLEL_API_KEY: 'k-parallel',
    TYPESAFE_API_KEY: 'k-jev',
    FIRECRAWL_API_KEY: 'k-fc',
    SERPER_API_KEY: 'k-serper',
    SEARLO_API_KEY: 'k-searlo',
  };

  const call = liveClient(env, async (url) => {
    const href = String(url);
    if (href.includes('parallel.ai')) {
      return jsonResponse({ results: [] });
    }
    if (href.includes('typesafe.ai')) {
      return jsonResponse(jevPayload({ papers: 0.93 }));
    }
    if (href.includes('firecrawl.dev')) {
      return jsonResponse({ error: 'service unavailable' }, 503);
    }
    if (href === 'https://google.serper.dev/scholar') {
      return jsonResponse({
        organic: [
          {
            link: 'https://arxiv.org/abs/2612.00001',
            title: 'Scholar Fallback Paper',
            snippet: 'Novel method',
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const out = await route({ mode: 'deep', goals: [{ goal: 'arxiv papers on sparse attention' }] }, call);
  const group = out.groups[0];
  expect(group.status).toBe('ok');
  const ids = group.calls.map(c => `${c.id}:${c.status}`);
  expect(ids).toContain('firecrawl-research:http_503');
  expect(ids).toContain('serper-scholar:ok');
  expect(group.evidence[0].provider).toBe('serper-scholar');
  expect(group.sources.some(s => s.url === 'https://arxiv.org/abs/2612.00001')).toBe(true);
});
