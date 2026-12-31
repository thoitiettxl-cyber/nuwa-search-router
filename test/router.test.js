import { test, expect } from 'bun:test';
import { deepStrictEqual, rejects } from 'node:assert/strict';
import { registry, liveClient } from '../providers.js';
import { route } from '../router.js';
import { rows, questions, replay } from './replay.js';

const at = id => rows.find(row => row.id === id);
const input = (...ids) => ids.map(id => ({ goal: at(id).goal, query: at(id).query }));
const request = (mode, ...ids) => ({ mode, goals: input(...ids) });
const ids = group => group.calls.map(c => c.id);
const keys = Object.fromEntries(Object.values(registry).map(p => [p.key, 'local-test-only']));
const settings = { ...keys, NUWA_SEARCH_PROVIDERS: Object.keys(registry).join(','), NUWA_SEARCH_BUDGET_MICRO_USD: '100000' };
const sample = { url: 'https://example.org/document', title: 'Report', excerpts: ['Paragraph'] };
const parallel = () => Response.json({ results: [sample] });
const unexpected = () => { throw new Error('Unplanned request'); };

function rank(row, hits) {
  const refs = row.refs.map(pattern => new RegExp('^(?:[a-z0-9-]+\\.)*(?:' + pattern + ')', 'i'));
  return 1 + hits.findIndex(hit => {
    const url = new URL(hit.url);
    return refs.some(re => re.test(url.hostname + decodeURIComponent(url.pathname) + url.search));
  });
}

test('replay the frozen 26 paired goals across Fast, Smart and Deep; retain source provenance', async () => {
  const ranks = { fast: [], smart: [], deep: [] };
  const spend = { fast: 0, smart: 0, deep: 0 };
  deepStrictEqual(registry.jev.body(rows[0].goal).questions, questions);
  for (const mode of Object.keys(ranks)) {
    for (const row of rows) {
      const result = await route(request(mode, row.id), replay);
      const [group] = result.groups;
      expect(group.status).toBe('ok');
      if (mode === 'fast') expect(ids(group)).toEqual(['parallel']);
      if (mode === 'smart') {
        const needsProjects = ['06', '12', '18', '20'].includes(row.id);
        expect(ids(group)).toEqual(needsProjects ? ['parallel', 'jev', 'exa'] : ['parallel', 'jev']);
      }
      if (mode === 'deep') {
        expect(ids(group).slice(0, 2)).toEqual(['parallel', 'jev']);
        for (const { provider, before } of group.evidence) {
          if (provider) {
            expect(before).toBeTruthy();
            expect(ids(group)).toContain(provider);
          }
        }
      }
      expect(group.sources.length).toBeLessThanOrEqual(mode === 'deep' ? 10 : 5);
      const first = rank(row, group.sources);
      ranks[mode].push(first);
      spend[mode] += result.estimatedMicroUSD;
      for (const source of group.sources) {
        for (const [id, position] of Object.entries(source.ranks)) {
          const item = (await replay(id, row.query)).hits[position - 1];
          expect(new URL(item.url).hostname.replace(/^www\./, '')).toBe(new URL(source.url).hostname.replace(/^www\./, ''));
        }
      }
    }
  }
  const metrics = Object.entries(ranks).map(([mode, r]) => ({ mode, first: r.filter(n => n === 1).length,
    top5: r.filter(n => n && n <= 5).length, returned: r.filter(Boolean).length,
    missedIn5: rows.filter((row, i) => !r[i] || r[i] > 5).map(row => row.id), estimatedMicroUSD: spend[mode] }));
  console.log('Paired offline retrieval:', JSON.stringify(metrics));
  expect(metrics[0].top5).toBe(20);
  expect(metrics[2].returned).toBe(24);
  expect(metrics[1].top5).toBeGreaterThanOrEqual(metrics[0].top5);
  expect(spend.fast).toBe(26000);
});

test('Smart overlaps Parallel with Jev, waits for evidence and leaves the issue gap to Deep', async () => {
  const hold = Promise.withResolvers();
  const client = async (id, text) => {
    if (id === 'parallel') await hold.promise;
    if (id === 'jev') hold.resolve();
    return replay(id, text);
  };
  const { groups: [smart] } = await route(request('smart','05'), client);
  expect(ids(smart)).toEqual(['parallel', 'jev']);
  expect(smart.evidence[0].skip).toBe('deep_only');
  const { groups: [group] } = await route(request('deep','05'), client);
  expect(group.sources[0].url).toEndWith('/issues/24502');
  expect(group.sources.some(s => s.url.includes('react.dev'))).toBe(true);
  expect(group.evidence[0].before).toBe('no_issues_candidate');
  expect(group.evidence[0].after).toBeNull();
}, 1000);

test('Deep separates docs/issue and paper/news without crossing query boundaries', async () => {
  const { groups } = await route(request('deep', '23a', '23b', '24a', '24b'), replay);
  expect(groups.map(g => g.evidence[0].intent)).toEqual(['docs', 'issues', 'papers', 'announcement']);
  expect(groups.every(g => g.evidence[0].before === null)).toBe(true);
  expect(groups.every(g => g.calls.length === 2)).toBe(true);
  expect(groups[1].sources.some(x => x.url.endsWith('/pull/41749'))).toBe(true);
  expect(groups[2].sources[0].url).toContain('2307.09288');
  expect(groups[3].sources.some(x => x.url.includes('about.fb.com/'))).toBe(true);
});

test('Deep uses two matching specialist types only for a compound request; ambiguity stops expansion', async () => {
  const client = scores => async id => id === 'jev' ? { id, scores, status: 'ok', cost: 25 } : { id, status: 'ok', cost: 0, hits: [sample] };
  const scores = { issues: .7, docs: .9, news: .9, multiple: .7 };
  const d = await route(request('deep', '05'), client(scores));
  expect(ids(d.groups[0])).toEqual(['parallel','jev','firecrawl-developer','context7']);
  expect(d.groups[0].sources[0].ranks).toEqual({ 'firecrawl-developer': 1, context7: 1, parallel: 1 });
  const ambiguous = await route(request('smart', '05'), client({ ...scores, clarify: .7 }));
  expect(ambiguous.groups[0].status).toBe('clarify');
  expect(ids(ambiguous.groups[0])).toEqual(['parallel','jev']);
});

test('dedup URL tracking/anchors, preserve citation, semantic IDs, provenance and one vote per service', async () => {
  const url = 'https://example.org/ref?id=51';
  const client = async id => {
    if (id === 'jev') return replay(id, at('06').goal);
    const list = id === 'parallel' ? [url + '&utm_source=x',url + '#toc',url + '2'] : ['javascript:alert(1)',url + '#spec','https://user:pass@example.org/'];
    return { id, status: 'ok', cost: 0, hits: list.map(url => ({ url })) };
  };
  const { groups: [g] } = await route(request('smart','06'), client);
  expect(g.status).toBe('partial');
  expect(g.sources.map(x => x.url)).toEqual([url + '#spec', url + '2']);
  expect(g.sources[0].ranks).toEqual({ exa: 2, parallel: 1 });
});

test('Fast and Smart accept 1–4 distinct goals, preserve order, and keep mode routing rules per goal', async () => {
  const fastSeen = [];
  const fastRes = await route(request('fast', '01', '02', '03', '04'), async (id, query) => {
    fastSeen.push([id, query]);
    return replay(id, query);
  });
  expect(fastRes.mode).toBe('fast');
  expect(fastRes.groups).toHaveLength(4);
  expect(fastSeen).toEqual(['01', '02', '03', '04'].map(id => ['parallel', at(id).query]));
  expect(fastRes.groups.map(ids)).toEqual([['parallel'], ['parallel'], ['parallel'], ['parallel']]);

  const smartRes = await route(request('smart', '02', '06'), replay);
  expect(smartRes.mode).toBe('smart');
  expect(smartRes.groups).toHaveLength(2);
  expect(ids(smartRes.groups[0])).toEqual(['parallel', 'jev']);
  expect(ids(smartRes.groups[1])).toEqual(['parallel', 'jev', 'exa']);
  expect(smartRes.estimatedMicroUSD).toBe(
    smartRes.groups.reduce((sum, g) => g.calls.reduce((n, c) => n + c.cost, sum), 0),
  );
});

test('validate the whole request before sending the first goal; reject secrets, pinned searches and bad counts', async () => {
  for (const goal of ['','   ','x'.repeat(501),'https://private.local/a','token=private','site:example.org paper','from:example news','Bearer private','alice@example.org']) {
    await rejects(route({ mode: 'deep', goals: [...input('01'), { goal }] }, unexpected), RangeError);
  }
  for (const value of [
    request('other', '01'),
    request('fast', '01', '02', '03', '04', '05'),
    request('smart', '01', '02', '03', '04', '05'),
    request('deep', '01', '02', '03', '04', '05'),
    request('fast', '03', '03'),
    request('smart', '03', '03'),
    request('deep', '03', '03'),
    request('fast'),
    request('smart'),
    request('deep'),
  ]) {
    await rejects(route(value, unexpected), RangeError);
  }
});

test('real transport builder defaults to DENY; allowlist and missing keys cannot be overridden by arguments and budget does not gate calls', async () => {
  for (const env of [keys, { ...settings, NUWA_SEARCH_PROVIDERS: 'exa' }, { ...settings, PARALLEL_API_KEY: '' }]) {
    const { groups: [g], estimatedMicroUSD } = await route({ ...request('fast','05'), budget: 9999 }, liveClient(env, unexpected));
    expect(g.status).toBe('failed');
    expect(estimatedMicroUSD).toBe(0);
  }
  let n = 0;
  const call = liveClient({ ...settings, NUWA_SEARCH_BUDGET_MICRO_USD: '0' }, async () => { n++; return parallel(); });
  const results = await Promise.all([route(request('fast','02'),call),route(request('fast','03'),call)]);
  expect(n).toBe(2);
  expect(results.map(r => r.groups[0].calls[0].status)).toEqual(['ok','ok']);
  expect(results.every(r => r.groups[0].status === 'ok')).toBe(true);
});

test('direct HTTP contract uses fixed endpoints and public fields only, no paid Exa summaries, redirects or extra context', async () => {
  const calls = [];
  const call = liveClient(settings, async (url, opts) => {
    const payload = JSON.parse(opts.body);
    calls.push(url.href);
    expect(opts.redirect).toBe('error');
    expect(opts.method).toBe('POST');
    if (url.hostname === 'api.typesafe.ai') {
      deepStrictEqual(payload, { model: 'jev-1.16.0', questions, state: { public_search_goal: at('06').goal } });
      return Response.json(at('06').jev);
    }
    expect(opts.headers['x-api-key']).toBe('local-test-only');
    if (url.hostname === 'api.parallel.ai') {
      expect(payload.search_queries).toEqual([at('06').query]);
      expect(payload.mode).toBe('fast');
      return parallel();
    }
    expect(payload).toEqual({ query: at('06').query, type: 'lite', numResults: 5, contents: { highlights: { maxCharacters: 500 } } });
    return Response.json({ results: [{ url: 'https://example.org/second', highlights: ['Evidence'] }] });
  });
  const { groups: [g] } = await route({ ...request('smart','06'), history: 'not public' }, call);
  expect(calls).toEqual(['https://api.parallel.ai/v1/search','https://api.typesafe.ai/v1/systemone','https://api.exa.ai/search']);
  expect(g.sources.map(r => r.snippet)).toEqual(['Evidence','Paragraph']);
});

test('scope Context7, You.com, Keenable, Firecrawl Developer and Research requests to the dedicated APIs', async () => {
  for (const [id, name, target] of [ ['02','context7','https://context7.com/api/v3/search'], ['10','youcom','https://ydc-index.io/v1/search'], ['01','keenable','https://api.keenable.ai/v1/search'], ['05','firecrawl-developer','https://api.firecrawl.dev/v2/search/developer'], ['03','firecrawl-research','https://api.firecrawl.dev/v2/search/research/papers'] ]) {
    const row = at(id);
    const call = liveClient(settings, async (url, opts) => {
      expect(url.origin + url.pathname).toBe(target);
      const payload = opts.body ? JSON.parse(opts.body) : Object.fromEntries(url.searchParams);
      expect(payload.query).toBe(row.query);
      if (id === '05') expect(payload.types).toEqual(['issue','pull_request']);
      return Response.json(id === '01' ? { results: [{ url: row.specialist.cli[0].url, snippet: 'Text' }] } : row.specialist);
    });
    const record = await call(name,row.query);
    expect(record.status).toBe('ok');
    expect(rank(row,record.hits)).toBe(1);
  }
});

test('empty response, partial outage, HTTP denial and malformed classifier results are not conflated or retried', async () => {
  const empty = await route(request('fast','02'),liveClient(settings,async () => Response.json({results:[]})));
  expect(empty.groups[0].status).toBe('empty');
  for (const [code, make] of [['http_429', () => new Response('sensitive denial',{ status: 429 })], ['http_401', () => new Response('no',{ status: 401 })], ['invalid_response',() => Response.json({ ...at('01').jev, answers: {} })], ['invalid_response',() => Response.json({ ...at('01').jev, model:'jev-latest' })], ['transport', () => { throw new TypeError('untrusted details'); }]]) {
    const call = liveClient({ ...settings, NUWA_SEARCH_BUDGET_MICRO_USD: '3753' },async url => url.hostname === 'api.parallel.ai' ? parallel() : make());
    const { groups: [g], estimatedMicroUSD } = await route(request('smart','01'),call);
    expect(g.status).toBe('partial');
    expect(g.calls.map(c => c.status)).toEqual(['ok',code]);
    expect(g.sources[0].url).toBe(sample.url);
    expect(estimatedMicroUSD).toBe(3753);
    const next = await call('parallel','next');
    expect(next.status).toBe('ok');
    expect(next.cost).toBe(registry.parallel.price);
  }
});

test('abort stops the active request and prevents later goals or specialist requests', async () => {
  const controller = new AbortController();
  controller.abort();
  await rejects(route(request('smart','01'),unexpected,controller.signal),{ name:'AbortError' });
  const next = new AbortController();
  const sent = [];
  const call = liveClient(settings,async (url,opts) => {
    sent.push(url.hostname);
    if (url.hostname === 'api.typesafe.ai') { next.abort(); return Response.json(at('01').jev); }
    await new Promise((resolve,reject) => opts.signal.addEventListener('abort',() => reject(opts.signal.reason),{ once:true }));
  });
  await rejects(route(request('deep','01','02'),call,next.signal),{ name:'AbortError' });
  expect(sent).toEqual(['api.parallel.ai','api.typesafe.ai']);
});
