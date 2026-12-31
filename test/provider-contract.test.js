import { describe, expect, test } from 'bun:test';
import { liveClient } from '../providers.js';
import { compileSpec } from '../spec.js';

const env = {
  NUWA_SEARCH_PROVIDERS: 'parallel,keenable',
  PARALLEL_API_KEY: 'test-parallel-key',
  KEENABLE_API_KEY: 'test-keenable-key',
};

const parallelPayload = {
  results: [{ url: 'https://example.com/a', title: 'A', excerpts: ['one', 'two'] }],
};
const keenablePayload = {
  results: [{ url: 'https://example.com/b', title: 'B', snippet: 'snippet' }],
};

function okResponse(data) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  };
}

function errorResponse(status, retryAfter) {
  let cancelled = 0;
  return {
    response: {
      ok: false,
      status,
      headers: { get: name => (name.toLowerCase() === 'retry-after' ? retryAfter : null) },
      body: { cancel: async () => { cancelled += 1; } },
    },
    wasCancelled: () => cancelled,
  };
}

describe('provider $goal contract', () => {
  test('Parallel receives distinct query and goal in JSON body', async () => {
    const seen = [];
    const call = liveClient(env, async (url, opts) => {
      seen.push({ url: String(url), body: JSON.parse(opts.body) });
      return okResponse(parallelPayload);
    });

    const result = await call('parallel', 'parallel query', undefined, 'parallel objective');
    expect(result.status).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.parallel.ai/v1/search');
    expect(seen[0].body.objective).toBe('parallel objective');
    expect(seen[0].body.search_queries).toEqual(['parallel query']);
  });

  test('Keenable receives distinct query and goal in JSON body', async () => {
    const seen = [];
    const call = liveClient(env, async (url, opts) => {
      seen.push({ url: String(url), body: JSON.parse(opts.body) });
      return okResponse(keenablePayload);
    });

    const result = await call('keenable', 'literal query', undefined, 'literal objective');
    expect(result.status).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.keenable.ai/v1/search');
    expect(seen[0].body.query).toBe('literal query');
    expect(seen[0].body.objective).toBe('literal objective');
    expect(seen[0].body.max_results).toBe(5);
  });

  test('missing goal falls back to query for both providers', async () => {
    const seen = [];
    const call = liveClient(env, async (url, opts) => {
      const body = JSON.parse(opts.body);
      seen.push({ host: new URL(url).hostname, body });
      return okResponse(new URL(url).hostname === 'api.parallel.ai' ? parallelPayload : keenablePayload);
    });

    await call('parallel', 'fallback text', undefined);
    await call('keenable', 'fallback text', undefined);

    const parallel = seen.find(s => s.host === 'api.parallel.ai');
    const keenable = seen.find(s => s.host === 'api.keenable.ai');
    expect(parallel.body.objective).toBe('fallback text');
    expect(parallel.body.search_queries).toEqual(['fallback text']);
    expect(keenable.body.query).toBe('fallback text');
    expect(keenable.body.objective).toBe('fallback text');
  });

  test('JSON substitution keeps special characters inside string values', async () => {
    const seen = [];
    const call = liveClient(env, async (url, opts) => {
      seen.push(JSON.parse(opts.body));
      return okResponse(parallelPayload);
    });

    const goal = 'objective with "quotes" and \\ backslash';
    const query = 'query with "quotes"';
    await call('parallel', query, undefined, goal);
    expect(seen[0].objective).toBe(goal);
    expect(seen[0].search_queries).toEqual([query]);
  });

  test('GET params support $goal with fallback to query', () => {
    const spec = compileSpec({
      schemaVersion: 1,
      id: 'example',
      capabilities: ['general'],
      key: 'EXAMPLE_API_KEY',
      price: 1,
      medianMs: 100,
      request: {
        method: 'GET',
        url: 'https://api.example.com/search',
        auth: { type: 'bearer' },
        params: { q: '$query', objective: '$goal', fixed: 7 },
      },
      response: { items: 'results', url: 'url', title: 'title', snippet: 'snippet' },
    });

    expect(spec.params('only query')).toEqual({
      q: 'only query',
      objective: 'only query',
      fixed: '7',
    });
    expect(spec.params('a query', 'a goal')).toEqual({
      q: 'a query',
      objective: 'a goal',
      fixed: '7',
    });
  });
});

describe('provider pricing and cooldown contract', () => {
  test('provider price no longer blocks calls when budget is low or unset', async () => {
    let fetches = 0;
    const call = liveClient(
      { ...env, NUWA_SEARCH_BUDGET_MICRO_USD: '1' },
      async () => {
        fetches += 1;
        return okResponse(parallelPayload);
      },
    );

    const result = await call('parallel', 'query');
    expect(result.status).toBe('ok');
    expect(result.cost).toBe(1000);
    expect(fetches).toBe(1);
  });

  test('numeric Retry-After triggers cooldown skip with cost 0 and no fetch', async () => {
    let fetches = 0;
    const error = errorResponse(429, '30');
    const call = liveClient(env, async () => {
      fetches += 1;
      return error.response;
    });

    const first = await call('parallel', 'query');
    expect(first).toEqual({ id: 'parallel', status: 'http_429', cost: 1000 });
    expect(error.wasCancelled()).toBe(1);

    const second = await call('parallel', 'query');
    expect(second).toEqual({ id: 'parallel', status: 'cooldown', cost: 0 });
    expect(fetches).toBe(1);
  });

  test('HTTP-date Retry-After triggers cooldown skip with cost 0 and no fetch', async () => {
    let fetches = 0;
    const retryAt = new Date(Date.now() + 60_000).toUTCString();
    const error = errorResponse(503, retryAt);
    const call = liveClient(env, async () => {
      fetches += 1;
      return error.response;
    });

    const first = await call('keenable', 'query');
    expect(first).toEqual({ id: 'keenable', status: 'http_503', cost: 4000 });
    expect(error.wasCancelled()).toBe(1);

    const second = await call('keenable', 'query');
    expect(second).toEqual({ id: 'keenable', status: 'cooldown', cost: 0 });
    expect(fetches).toBe(1);
  });

  test('partial response with no hits normalizes to empty', async () => {
    const call = liveClient(env, async () => okResponse({ partial: true, results: [] }));
    const result = await call('parallel', 'query');
    expect(result).toMatchObject({ id: 'parallel', status: 'empty', hits: [] });
  });

  test('non-finite Retry-After does not permanently disable a provider', async () => {
    let fetches = 0;
    const call = liveClient(env, async () => {
      fetches += 1;
      return errorResponse(429, '9'.repeat(400)).response;
    });

    expect((await call('parallel', 'query')).status).toBe('http_429');
    expect((await call('parallel', 'query')).status).toBe('http_429');
    expect(fetches).toBe(2);
  });

  test('cooldown expires automatically', async () => {
    let fetches = 0;
    const error = errorResponse(429, '1');
    const call = liveClient(env, async () => {
      fetches += 1;
      if (fetches === 1) return error.response;
      return okResponse(parallelPayload);
    });

    const first = await call('parallel', 'query');
    expect(first.status).toBe('http_429');
    const during = await call('parallel', 'query');
    expect(during).toEqual({ id: 'parallel', status: 'cooldown', cost: 0 });

    await Bun.sleep(1100);
    const after = await call('parallel', 'query');
    expect(after.status).toBe('ok');
    expect(fetches).toBe(2);
  });
});
