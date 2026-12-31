import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { route } from '../router.js';

const request = (mode, ...goals) => ({
  mode,
  goals: goals.map(goal => (typeof goal === 'string' ? { goal, query: goal } : goal)),
});

const hit = (url, title = 'Result', snippet = 'Snippet') => ({ url, title, snippet });
const ok = (id, url, cost = 0) => ({ id, status: 'ok', cost, hits: [hit(url)] });

test('empty primary fails over to the next primary', async () => {
  const call = async id => {
    if (id === 'parallel') return { id, status: 'empty', cost: 0, hits: [] };
    if (id === 'exa') return ok(id, 'https://example.org/secondary');
    throw new Error(`Unexpected provider ${id}`);
  };
  call.primaries = ['parallel', 'exa'];

  const { groups: [group] } = await route(request('fast', 'alpha'), call);
  expect(group.status).toBe('ok');
  expect(group.calls.map(c => [c.id, c.status])).toEqual([['parallel', 'empty'], ['exa', 'ok']]);
  expect(group.sources.map(s => s.url)).toEqual(['https://example.org/secondary']);
});

test('all-empty primaries produce an empty group, not a failure', async () => {
  const call = async id => ({ id, status: 'empty', cost: 0, hits: [] });
  call.primaries = ['parallel', 'exa'];

  const { groups: [group] } = await route(request('fast', 'alpha'), call);
  expect(group.status).toBe('empty');
  expect(group.sources).toEqual([]);
  expect(group.calls.map(c => c.id)).toEqual(['parallel', 'exa']);
});

test('cooldown primary fails over to the next primary', async () => {
  const call = async id => {
    if (id === 'parallel') return { id, status: 'cooldown', cost: 0 };
    if (id === 'exa') return ok(id, 'https://example.org/after-cooldown');
    throw new Error(`Unexpected provider ${id}`);
  };
  call.primaries = ['parallel', 'exa'];

  const { groups: [group] } = await route(request('fast', 'alpha'), call);
  expect(group.status).toBe('ok');
  expect(group.calls.map(c => c.status)).toEqual(['cooldown', 'ok']);
  expect(group.sources.map(s => s.url)).toEqual(['https://example.org/after-cooldown']);
});

test('specialist empty and cooldown results fail over to a backup specialist', async () => {
  const catalog = {
    parallel: { role: 'primary', capabilities: ['general'], price: 1000, medianMs: 100 },
    jev: { role: 'classifier', capabilities: [], price: 25, medianMs: 100 },
    docsA: { role: 'specialist', capabilities: ['docs'], price: 4000, medianMs: 10 },
    docsB: { role: 'specialist', capabilities: ['docs'], price: 4000, medianMs: 20 },
  };
  for (const failure of ['empty', 'cooldown']) {
    const seen = [];
    const call = async id => {
      seen.push(id);
      if (id === 'parallel') return ok(id, 'https://example.org/general');
      if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { docs: 0.95 } };
      if (id === 'docsA') return { id, status: failure, cost: 0, hits: [] };
      if (id === 'docsB') return ok(id, 'https://docs.example.org/reference');
      throw new Error(`Unexpected provider ${id}`);
    };
    call.catalog = catalog;
    call.allowed = ['parallel', 'docsA', 'docsB'];
    call.fallback = true;

    const { groups: [group] } = await route(request('deep', 'Explain the API reference'), call);
    expect(group.status).not.toBe('failed');
    expect(seen).toContain('docsB');
    expect(group.sources.some(s => s.url === 'https://docs.example.org/reference')).toBe(true);
  }
});

test('a working specialist rescues a failed primary instead of failing the group', async () => {
  const call = async id => {
    if (id === 'parallel') return { id, status: 'http_429', cost: 1000 };
    if (id === 'jev') return { id, status: 'ok', cost: 25, scores: { docs: 0.95 } };
    if (id === 'context7') return ok(id, 'https://docs.example.org/reference', 5000);
    throw new Error(`Unexpected provider ${id}`);
  };

  const { groups: [group] } = await route(request('deep', 'Explain the API reference'), call);
  expect(group.status).not.toBe('failed');
  expect(group.sources.some(s => s.url === 'https://docs.example.org/reference')).toBe(true);
  expect(group.evidence[0]).toMatchObject({ intent: 'docs', provider: 'context7' });
});

test('goals run in parallel, preserve input order, and isolate one goal failure', async () => {
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const started = [];
  const call = async (id, text) => {
    started.push(text);
    if (started.length === 3) releaseSlow();
    if (text === 'boom') throw new Error('unexpected goal failure');
    if (text === 'slow') await slowGate;
    return ok(id, `https://example.org/${text}`, 10);
  };

  const result = await route(request('fast', 'slow', 'boom', 'fast'), call);
  expect(started).toEqual(['slow', 'boom', 'fast']);
  expect(result.groups.map(g => g.status)).toEqual(['ok', 'failed', 'ok']);
  expect(result.groups[0].sources.map(s => s.url)).toEqual(['https://example.org/slow']);
  expect(result.groups[1]).toMatchObject({
    status: 'failed',
    calls: [{ id: 'parallel', status: 'provider_error', cost: 0 }],
    evidence: [],
    sources: [],
  });
  expect(result.groups[2].sources.map(s => s.url)).toEqual(['https://example.org/fast']);
  expect(result.estimatedMicroUSD).toBe(20);
});

test('specialist failover continues past an empty backup to a working backup', async () => {
  const catalog = {
    parallel: { role: 'primary', capabilities: ['general'], price: 1000, medianMs: 100 },
    jev: { role: 'classifier', capabilities: [], price: 25, medianMs: 100 },
    newsA: { role: 'specialist', capabilities: ['news'], price: 4000, medianMs: 10 },
    newsB: { role: 'specialist', capabilities: ['news'], price: 4000, medianMs: 20 },
    newsC: { role: 'specialist', capabilities: ['news'], price: 4000, medianMs: 30 },
  };
  const seen = [];
  const call = async id => {
    seen.push(id);
    if (id === 'parallel') return ok(id, 'https://example.org/general');
    if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { news: 0.95 } };
    if (id === 'newsA') return { id, status: 'http_429', cost: 0 };
    if (id === 'newsB') return { id, status: 'empty', cost: 0, hits: [] };
    if (id === 'newsC') return ok(id, 'https://news.example.org/working');
    throw new Error(`Unexpected provider ${id}`);
  };
  call.catalog = catalog;
  call.allowed = ['parallel', 'newsA', 'newsB', 'newsC'];
  call.fallback = true;

  const { groups: [group] } = await route(request('deep', 'Latest news today'), call);
  expect(seen).toContain('newsB');
  expect(seen).toContain('newsC');
  expect(group.status).not.toBe('failed');
  expect(group.sources.some(s => s.url === 'https://news.example.org/working')).toBe(true);
});

test('primary provider is excluded from specialist selection and backups for the same goal', async () => {
  const catalog = {
    exa: { role: 'specialist', capabilities: ['discovery'], price: 4000, medianMs: 10 },
    exaPersonal: { role: 'specialist', capabilities: ['discovery'], price: 4000, medianMs: 20 },
    jev: { role: 'classifier', capabilities: [], price: 25, medianMs: 100 },
  };
  const seen = [];
  const call = async id => {
    seen.push(id);
    if (id === 'exa') return ok(id, 'https://example.org/general');
    if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { discovery: 0.95 } };
    if (id === 'exaPersonal') return ok(id, 'https://example.org/personal');
    throw new Error(`Unexpected provider ${id}`);
  };
  call.catalog = catalog;
  call.allowed = ['exa', 'exaPersonal'];
  call.primaries = ['exa'];
  call.fallback = true;

  const { groups: [group] } = await route(request('deep', 'Find alternative open source kanban boards'), call);
  expect(seen.filter(id => id === 'exa')).toHaveLength(1);
  expect(group.calls.filter(c => c.id === 'exa')).toHaveLength(1);
});

test('exa primary fails over to parallel on error or empty', async () => {
  for (const failure of ['http_429', 'empty']) {
    const seen = [];
    const call = async id => {
      seen.push(id);
      if (id === 'exa') return failure === 'empty'
        ? { id, status: 'empty', cost: 4000, hits: [] }
        : { id, status: failure, cost: 4000 };
      if (id === 'parallel') return ok(id, 'https://example.org/fallback', 1000);
      throw new Error(`Unexpected provider ${id}`);
    };
    call.primaries = ['exa', 'parallel'];

    const { groups: [group] } = await route(request('fast', 'alpha'), call);
    expect(group.status).toBe('ok');
    expect(seen).toEqual(['exa', 'parallel']);
    expect(group.sources.map(s => s.url)).toEqual(['https://example.org/fallback']);
  }
});

test('freshness cues promote the configured fresh primary across modes', async () => {
  const fresh = [
    'Latest OpenAI API changes',
    'Tin công nghệ mới nhất',
    'Changes in the last 48 hours',
    'Thông báo trong 24 giờ qua',
    'Find recent updates about Node.js',
  ];
  const nonFresh = [
    'Apple M3 announcement October 2023',
    'Latest Node.js release in October 2023',
    'Best open source code review tools',
    'Không cần thông tin mới nhất',
    'Google AI updates December 2026',
    'Review of Sennheiser Momentum',
  ];
  for (const mode of ['fast', 'smart', 'deep']) {
    for (const goal of fresh) {
      const seen = [];
      const call = async id => {
        seen.push(id);
        if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { general: 0 } };
        return ok(id, 'https://example.org/result');
      };
      call.primaries = ['exa', 'parallel', 'serper'];
      call.freshPrimary = 'parallel';
      await route({ mode, goals: [{ goal, query: goal }] }, call);
      expect(seen).toContain('parallel');
      expect(seen).not.toContain('exa');
    }
    for (const goal of nonFresh) {
      const seen = [];
      const call = async id => {
        seen.push(id);
        if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { general: 0 } };
        return ok(id, 'https://example.org/result');
      };
      call.primaries = ['exa', 'parallel', 'serper'];
      call.freshPrimary = 'parallel';
      await route({ mode, goals: [{ goal, query: goal }] }, call);
      expect(seen).toContain('exa');
      expect(seen).not.toContain('parallel');
    }
  }
});

test('fresh cue in query alone promotes fresh primary; disabled or unknown fresh primary keeps chain', async () => {
  const make = () => {
    const seen = [];
    const call = async id => {
      seen.push(id);
      if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { general: 0 } };
      return ok(id, 'https://example.org/result');
    };
    call.seen = seen;
    call.primaries = ['exa', 'parallel'];
    return call;
  };
  const fromQuery = make();
  fromQuery.freshPrimary = 'parallel';
  await route(request('fast', { goal: 'Find official documentation', query: 'latest Node.js release notes' }), fromQuery);
  expect(fromQuery.seen).toContain('parallel');
  expect(fromQuery.seen).not.toContain('exa');

  const disabled = make();
  disabled.freshPrimary = '';
  await route(request('fast', 'Latest OpenAI API changes'), disabled);
  expect(disabled.seen).toContain('exa');

  const outside = make();
  outside.freshPrimary = 'serper';
  await route(request('fast', 'Latest OpenAI API changes'), outside);
  expect(outside.seen).toContain('exa');
});

test('fresh primary falls back to the next primary on error or empty', async () => {
  for (const failure of ['http_429', 'empty']) {
    const seen = [];
    const call = async id => {
      seen.push(id);
      if (id === 'parallel') return failure === 'empty'
        ? { id, status: 'empty', cost: 0, hits: [] }
        : { id, status: failure, cost: 0 };
      if (id === 'exa') return ok(id, 'https://example.org/fallback');
      throw new Error(`Unexpected provider ${id}`);
    };
    call.primaries = ['exa', 'parallel'];
    call.freshPrimary = 'parallel';
    const { groups: [group] } = await route(request('fast', 'Latest OpenAI API changes'), call);
    expect(seen).toEqual(['parallel', 'exa']);
    expect(group.status).toBe('ok');
    expect(group.sources.map(s => s.url)).toEqual(['https://example.org/fallback']);
  }
});

test('aborted or cancelled requests reject rather than being isolated', async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let called = false;
  await rejects(
    route(request('fast', 'alpha'), async () => { called = true; }, preAborted.signal),
    { name: 'AbortError' },
  );
  expect(called).toBe(false);

  const controller = new AbortController();
  const call = async (id, text, signal) => {
    controller.abort();
    signal.throwIfAborted();
  };
  await rejects(
    route(request('fast', 'alpha', 'beta'), call, controller.signal),
    { name: 'AbortError' },
  );
});

test('price does not exclude or rank specialists; key availability and latency still apply', async () => {
  const catalog = {
    parallel: { role: 'primary', capabilities: ['general'], price: 1000, medianMs: 100 },
    jev: { role: 'classifier', capabilities: [], price: 25, medianMs: 100 },
    fastExpensive: { role: 'specialist', capabilities: ['docs'], price: 999999, medianMs: 10 },
    midPriced: { role: 'specialist', capabilities: ['docs'], price: 50000, medianMs: 50 },
    cheapSlow: { role: 'specialist', capabilities: ['docs'], price: 1, medianMs: 100 },
    tooSlow: { role: 'specialist', capabilities: ['docs'], price: 0, medianMs: 99999 },
  };
  const makeCall = () => {
    const seen = [];
    const call = async id => {
      seen.push(id);
      if (id === 'parallel') return ok(id, 'https://example.org/general');
      if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { docs: 0.95 } };
      return ok(id, `https://docs.example.org/${id}`);
    };
    call.seen = seen;
    call.catalog = catalog;
    call.allowed = ['parallel', 'tooSlow', 'cheapSlow', 'midPriced', 'fastExpensive'];
    return call;
  };

  const unkeyed = makeCall();
  const { groups: [priced] } = await route(request('deep', 'Explain the API reference'), unkeyed);
  expect(priced.evidence[0]).toMatchObject({ provider: 'fastExpensive', price: 999999, medianMs: 10 });
  expect(unkeyed.seen).not.toContain('tooSlow');
  expect(unkeyed.seen).toContain('fastExpensive');

  const keyed = makeCall();
  keyed.hasKey = id => id !== 'fastExpensive';
  const { groups: [preferred] } = await route(request('deep', 'Explain the API reference'), keyed);
  expect(preferred.evidence[0]).toMatchObject({ provider: 'midPriced', price: 50000, medianMs: 50 });
});

test('every provider call receives the goal as its fourth argument', async () => {
  const catalog = {
    parallel: { role: 'primary', capabilities: ['general'], price: 1000, medianMs: 100 },
    exa: { role: 'primary', capabilities: ['general'], price: 1000, medianMs: 100 },
    jev: { role: 'classifier', capabilities: [], price: 25, medianMs: 100 },
    docsA: { role: 'specialist', capabilities: ['docs'], price: 4000, medianMs: 10 },
    docsB: { role: 'specialist', capabilities: ['docs'], price: 4000, medianMs: 20 },
  };
  const goal = 'Explain the docs reference';
  const query = 'docs reference';
  const seen = [];
  const call = async (id, text, signal, receivedGoal) => {
    seen.push({ id, text, goal: receivedGoal });
    if (id === 'parallel') return { id, status: 'http_429', cost: 0 };
    if (id === 'exa') return ok(id, 'https://example.org/general');
    if (id === 'jev') return { id, status: 'ok', cost: 0, scores: { docs: 0.95 } };
    if (id === 'docsA') return { id, status: 'http_429', cost: 0 };
    if (id === 'docsB') return ok(id, 'https://docs.example.org/reference');
    throw new Error(`Unexpected provider ${id}`);
  };
  call.catalog = catalog;
  call.allowed = ['parallel', 'exa', 'docsA', 'docsB'];
  call.primaries = ['parallel', 'exa'];
  call.fallback = true;

  const { groups: [group] } = await route({ mode: 'deep', goals: [{ goal, query }] }, call);
  expect(group.status).not.toBe('failed');
  expect(seen.every(entry => entry.goal === goal)).toBe(true);
  expect(seen.find(entry => entry.id === 'jev')).toMatchObject({ text: goal, goal });
  for (const id of ['parallel', 'exa', 'docsA', 'docsB']) {
    expect(seen.find(entry => entry.id === id)).toMatchObject({ text: query, goal });
  }
});
