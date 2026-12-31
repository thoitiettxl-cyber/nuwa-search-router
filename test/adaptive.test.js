import { expect, test } from 'bun:test';
import { registry, liveClient } from '../providers.js';
import { route } from '../router.js';
import { rows, replay } from './replay.js';
import paired from './paired.json' with { type: 'json' };

const request = (mode, goal, query = goal) => ({ mode, goals: [{ goal, query }] });
const previous = (mode, id) => {
  const { goal, query } = rows.find(r => r.id === id);
  return request(mode, goal, query);
};

// Rank-only replay: look up each requested provider, never substitute another
// provider's response, the gold URLs or the final output of the old router.
function recordedClient(row) {
  return async (id, text) => {
    if (id === 'jev') {
      expect(text).toBe(row.goal);
      return { id, scores: row.scores, status: 'ok', cost: Math.ceil(row.tokens * 42 / 1000) };
    }
    expect(text).toBe(row.query);
    if (!row.links[id]) throw new Error(`No ${id} capture for ${row.id}`);
    return { id, hits: row.links[id].map(url => ({ url })), status: 'ok', cost: registry[id].price };
  };
}

function score(row, sources) {
  const re = new RegExp('^(?:[a-z0-9-]+\\.)*(?:' + row.pattern + ')', 'i');
  return sources.findIndex(({ url }) => {
    const u = new URL(url);
    return re.test(u.hostname + decodeURI(u.pathname) + (u.searchParams.has('c') ? '?c' : ''));
  }) + 1;
}

test('replay 28 live Smart captures: compare like-for-like URL coverage and specialist spend', async () => {
  let cost = 0, oldCost = 0, first = 0, hits = 0, extras = 0, oldExtras = 0;
  const misses = [];
  for (const row of paired.rows) {
    const result = await route(request('smart', row.goal, row.query), recordedClient(row));
    const [g] = result.groups;
    const rank = score(row, g.sources);
    expect(g.status).toBe('ok');
    expect(g.evidence[0].intent).toBe(row.kind === 'news' ? 'announcement' : row.kind);
    if (row.original) expect(rank).toBeGreaterThan(0);
    if (rank === 1) first++;
    if (rank) hits++; else misses.push(row.id);
    extras += g.calls.length - 2;
    oldExtras += Object.keys(row.links).length - 1;
    oldCost += Object.keys(row.links).reduce((n, id) => n + registry[id].price, Math.ceil(row.tokens * 42 / 1000));
    cost += result.estimatedMicroUSD;
  }
  console.log('Live Smart URL replay:', JSON.stringify({ n: paired.rows.length, first, hits, misses, extras, oldExtras, cost, oldCost }));
  expect(hits).toBeGreaterThanOrEqual(paired.rows.filter(x => x.original).length);
  expect(cost).toBeLessThan(oldCost);
  expect(extras).toBeLessThan(oldExtras);
});

test('omitting mode never sends the classification goal or incurs a specialist charge', async () => {
  const { goal, query } = rows.find(r => r.id === '06');
  const result = await route({ goals: [{ goal, query }] }, async (id, text) => {
    expect(id).toBe('parallel'); expect(text).toBe(query);
    return replay(id, text);
  });
  expect(result.mode).toBe('fast');
  expect(result.estimatedMicroUSD).toBe(1000);
  expect(result.groups[0].sources[0].url).toBe(rows.find(r => r.id === '06').parallel.cli[0].url);
});

test('historical announcements are distinct from current reporting and negated mentions', async () => {
  for (const id of ['04','10','16','24b']) {
    const { groups: [g] } = await route(previous('smart',id), replay);
    expect(g.evidence[0].intent).toBe('announcement');
    expect(g.calls.length).toBe(2);
  }
  const mock = async id => id === 'jev' ? { id, status: 'ok', cost: 25, scores: { news: .42 } }
    : { id, status: 'ok', cost: registry[id].price, hits: [{ url: 'https://example.org/news/item' }] };
  const today = await route(request('deep', 'Tìm thông cáo báo chí mới nhất hôm nay'), mock);
  expect(today.groups[0].evidence[0]).toMatchObject({ intent: 'news', provider: 'youcom', after: 'freshness_unverified' });
  const report = paired.rows.find(r => r.id === '09');
  expect((await route(request('smart',report.goal,report.query),recordedClient(report))).groups[0].evidence[0].intent).toBe('papers');
});

test('distinct repository roots avoid expansion; mirrors of one URL and issue pages do not count twice', async () => {
  const projects = ['https://github.com/a/one','https://github.com/A/one.git','https://github.com/b/two/issues/11'];
  const client = async (id,text) => id === 'parallel'
    ? { id, status: 'ok', cost: 1000, hits: projects.map(url => ({ url })) } : replay(id,text);
  const input = previous('smart','06');
  const sparse = await route(input, client);
  expect(sparse.groups[0].evidence[0].provider).toBe('exa');
  expect(sparse.groups[0].sources.some(s=>s.url.includes('plankanban/planka'))).toBe(true);
  projects.push('https://gitlab.com/b/two');
  const enough = await route(input, client);
  expect(enough.groups[0].evidence[0]).toEqual({ intent:'discovery', before:null, after:null });
  expect(enough.estimatedMicroUSD).toBe(sparse.estimatedMicroUSD - 4000);
});

test('operator latency limits skip supplemental transport; price caps no longer block it', async () => {
  const env = { NUWA_SEARCH_PROVIDERS:'parallel,jev,exa', NUWA_SEARCH_BUDGET_MICRO_USD:'50000', PARALLEL_API_KEY:'local', TYPESAFE_API_KEY:'local', EXA_API_KEY:'local' };
  const sample = rows.find(r => r.id === '06');
  const client = limits => liveClient({ ...env, ...limits }, async url => {
    if (url.hostname === 'api.parallel.ai') return Response.json({ results: sample.parallel.cli });
    if (url.hostname === 'api.typesafe.ai') return Response.json(sample.jev);
    if (url.hostname === 'api.exa.ai') return Response.json({ results: [{ url: 'https://exa.example/hit', highlights: ['Extra'] }] });
    throw new Error('Unexpected dispatch');
  });
  const priced = await route({ ...previous('smart','06'), limits:{ms:9000, microUSD:5000} }, client({ NUWA_SEARCH_MAX_EXTRA_MICRO_USD:'3999' }));
  expect(priced.groups[0].evidence[0]).toMatchObject({ intent:'discovery', provider:'exa' });
  expect(priced.groups[0].evidence[0].skip).toBeUndefined();
  expect(priced.groups[0].calls.map(c => c.id)).toEqual(['parallel','jev','exa']);
  expect(priced.groups[0].sources.some(s => s.url === 'https://exa.example/hit')).toBe(true);
  for (const limits of [{ NUWA_SEARCH_MAX_EXTRA_MS:'300' }, { NUWA_SEARCH_MAX_EXTRA_MS:'NaN' }]) {
    const { groups: [g] } = await route({ ...previous('smart','06'), limits:{ms:9000, microUSD:5000} }, client(limits));
    expect(g.evidence[0].skip).toBe('latency_limit');
    expect(g.sources[0].url).toBe(sample.parallel.cli[0].url);
    expect(g.calls.map(c => c.id)).toEqual(['parallel','jev']);
  }
});

test('Deep respects the latency ceiling and no longer enforces a cumulative price ceiling', async () => {
  const responses = async id => id === 'jev' ? { id, status:'ok', scores:{ issues:.96, docs:.86, multiple:.95 }, cost:30 }
    : { id, status:'ok', cost:registry[id].price, hits:[{ url: id === 'firecrawl-developer' ? 'https://github.com/a/b/issues/42' : 'https://example.org/article' }] };
  const client = limits => Object.assign((id) => responses(id), { limits });

  const priced = await route(request('deep','Find issue #42 and the API reference.'), client({ microUSD:8000 }));
  expect(priced.groups[0].evidence[0].after).toBeNull();
  expect(priced.groups[0].evidence[1]).toMatchObject({ provider:'context7', after:'no_docs_candidate' });
  expect(priced.groups[0].evidence[1].skip).toBeUndefined();
  expect(priced.groups[0].calls.map(c => c.id)).toEqual(['parallel','jev','firecrawl-developer','context7']);
  expect(priced.groups[0].sources.some(s => s.url.endsWith('/issues/42'))).toBe(true);

  const slow = await route(request('deep','Find issue #42 and the API reference.'), client({ ms:2000 }));
  expect(slow.groups[0].evidence[0].after).toBeNull();
  expect(slow.groups[0].evidence[1]).toMatchObject({ skip:'latency_limit', after:'no_docs_candidate' });
  expect(slow.groups[0].sources[0].url).toEndWith('/issues/42');
  expect(slow.groups[0].calls.map(c => c.id)).not.toContain('context7');
});

test('a quoted phrase must be present in one source, not merely scattered query terms', async () => {
  const call = async id => id === 'jev' ? { id, status:'ok', cost:24, scores:{literal:.95} }
    : { id, status:'ok', cost:registry[id].price, hits:[{ url:`https://example.org/${id}`, snippet:id==='keenable' ? 'The blue   sky at dawn' : 'Blue and sky' }] };
  const r = await route(request('deep','Locate the exact wording','"blue sky"'),call);
  expect(r.groups[0].evidence[0]).toMatchObject({before:'quoted_text_unseen',after:null,provider:'keenable'});
});

test('a denied primary does not block specialists from covering the gap', async () => {
  const seen = [];
  const r = await route(previous('smart','06'),async (id,text) => {
    seen.push(id);
    if (id === 'parallel') return { id,status:'http_403',cost:1000 };
    return replay(id,text);
  });
  const [g] = r.groups;
  expect(g.status).toBe('partial');
  expect(g.calls.map(c => `${c.id}:${c.status}`)).toEqual(['parallel:http_403','jev:ok','exa:ok']);
  expect(g.evidence[0]).toMatchObject({ intent:'discovery', provider:'exa', after:null });
  expect(g.evidence[0].skip).toBeUndefined();
  expect(seen).toContain('exa');
  expect(g.sources.length).toBeGreaterThan(0);
});
