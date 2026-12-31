import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify, FAILOVER_STATUSES, gap, isFailoverStatus, planExtras } from '../evidence.js';
import { INTENT_PRIORITY, JEV_QUESTIONS, VALID_CAPABILITIES } from '../intents.js';
import { builtinCatalog, liveClient, loadCatalog, MODEL, registry, specialists } from '../providers.js';
import { route } from '../router.js';
import { compileSpec, loadJsonDir } from '../spec.js';

const tempDirs = [];
function makeTempDir(prefix = 'nuwa-mod-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSpec(dir, filename, obj) {
  const filePath = path.join(dir, filename);
  writeFileSync(filePath, JSON.stringify(obj, null, 2), { mode: 0o644 });
  return filePath;
}

function validSpec(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'custom-news',
    role: 'specialist',
    core: false,
    capabilities: ['news'],
    key: 'CUSTOM_NEWS_KEY',
    price: 1200,
    medianMs: 650,
    timeoutMs: 8000,
    request: {
      method: 'POST',
      url: 'https://api.custom-news.example/v1/search',
      auth: { type: 'header', name: 'X-API-KEY' },
      headers: { accept: 'application/json' },
      body: { q: '$query', num: 5 },
    },
    response: {
      items: 'results',
      maxItems: 5,
      url: 'url',
      title: 'title',
      snippet: 'snippet',
    },
    ...overrides,
  };
}

function jevResponse(scores, tokens = 500) {
  const answers = {};
  for (const key of Object.keys(JEV_QUESTIONS)) {
    answers[key] = { type: 'noul', noul: scores[key] ?? 0.01 };
  }
  return Response.json({ model: MODEL, usage: { input_tokens: tokens }, answers });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      chmodSync(dir, 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Slice 1: v0.2.1 dedup & evidence heuristics', () => {
  test('identity() deduplicates trailing slashes and leading www., combining RRF votes while preserving winning citation', async () => {
    const fastClient = async id => ({
      id,
      status: 'ok',
      cost: 1000,
      hits: [
        { url: 'https://www.a.example/x/', title: 'First', snippet: 'First snippet' },
        { url: 'https://a.example/x', title: 'Duplicate without www or slash', snippet: 'Second snippet' },
        { url: 'https://b.example/y', title: 'Other', snippet: 'Other snippet' },
      ],
    });
    const fast = await route({ mode: 'fast', goals: [{ goal: 'Find example x' }] }, fastClient);
    expect(fast.groups[0].unique).toBe(2);
    expect(fast.groups[0].sources.map(s => s.url)).toEqual([
      'https://www.a.example/x/',
      'https://b.example/y',
    ]);
    expect(fast.groups[0].sources[0].ranks).toEqual({ parallel: 1 });
    expect(fast.groups[0].sources[0].snippet).toBe('First snippet');

    const smartClient = async id => {
      if (id === 'jev') return { id, status: 'ok', cost: 25, scores: { discovery: 0.95 } };
      if (id === 'parallel') {
        return {
          id,
          status: 'ok',
          cost: 1000,
          hits: [
            { url: 'https://a.example/path', title: 'Parallel hit', snippet: 'From parallel' },
            { url: 'https://solo.example/one', title: 'Solo', snippet: 'Solo' },
          ],
        };
      }
      return {
        id,
        status: 'ok',
        cost: 4000,
        hits: [
          { url: 'https://other.example/first', title: 'Other first', snippet: 'First' },
          { url: 'https://www.a.example/path/?utm_source=feed#top', title: 'Exa hit', snippet: '' },
        ],
      };
    };
    const smart = await route({ mode: 'smart', goals: [{ goal: 'Find project alternatives' }] }, smartClient);
    const [g] = smart.groups;
    expect(g.unique).toBe(3);
    expect(g.sources[0].url).toBe('https://www.a.example/path/?utm_source=feed#top');
    expect(g.sources[0].ranks).toEqual({ exa: 2, parallel: 1 });
    expect(g.sources[0].snippet).toBe('From parallel');
  });

  test('evidence.js papers recognizes expanded academic publishers and preprints while rejecting roots/non-papers', () => {
    const input = { goal: 'Find peer-reviewed studies', query: 'clinical trial' };
    const paperUrls = [
      'https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/',
      'https://academic.oup.com/bioinformatics/article/40/1/1',
      'https://link.springer.com/article/10.1007/s00134-024-07300-1',
      'https://www.sciencedirect.com/science/article/pii/S0140673624000011',
      'https://www.nature.com/articles/s41586-024-00001-0',
      'https://www.bmj.com/content/384/bmj-2023-077001',
      'https://onlinelibrary.wiley.com/doi/10.1002/abc.123',
      'https://aclanthology.org/2024.acl-long.1/',
      'https://www.thelancet.com/journals/lancet/article/PIIS0140-6736(24)00001-X/fulltext',
      'https://jamanetwork.com/journals/jama/fullarticle/2810000',
      'https://www.nejm.org/doi/full/10.1056/NEJMoa2400001',
      'https://www.cell.com/cell/fulltext/S0092-8674(24)00001-0',
      'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0123456',
      'https://www.frontiersin.org/articles/10.3389/fnins.2024.00001/full',
      'https://www.biorxiv.org/content/10.1101/2024.01.01.573800v1',
      'https://www.medrxiv.org/content/10.1101/2024.01.01.24300001v1',
      'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4700000',
    ];
    for (const url of paperUrls) {
      expect(gap('papers', input, [{ url, title: 'Study', snippet: '' }])).toBeNull();
    }
    for (const url of ['https://www.nature.com/', 'https://evil-nature.com/articles/1', 'https://example.org/paper']) {
      expect(gap('papers', input, [{ url, title: 'Not a paper', snippet: '' }])).toBe('no_papers_candidate');
    }
  });

  test('evidence.js docs recognizes expanded doc hubs and paths without matching /document, /article, or /issues', () => {
    const input = { goal: 'Find API docs', query: 'api docs' };
    const docUrls = [
      'https://docs.rs/serde/latest/serde/',
      'https://pkg.go.dev/net/http',
      'https://devdocs.io/javascript/global_objects/map',
      'https://man7.org/linux/man-pages/man2/open.2.html',
      'https://developers.cloudflare.com/workers/',
      'https://developers.google.com/search/docs',
      'https://example.org/documentation',
      'https://example.org/en/documentation/v2',
      'https://example.org/handbook/intro',
      'https://example.org/guide',
      'https://example.org/guides/getting-started',
    ];
    for (const url of docUrls) {
      expect(gap('docs', input, [{ url, title: 'Docs', snippet: '' }])).toBeNull();
    }
    for (const url of [
      'https://example.org/document',
      'https://example.org/article',
      'https://github.com/a/b/issues/42',
    ]) {
      expect(gap('docs', input, [{ url, title: 'Page', snippet: '' }])).toBe('no_docs_candidate');
    }
  });

  test('evidence.js announcement gap() recognizes .gov/.gov.vn/.int non-root paths and /decisions/, /statements/ while classify() release trigger stays unchanged', () => {
    const input = { goal: 'Find the official announcement', query: 'official announcement' };
    const positiveUrls = [
      'https://www.whitehouse.gov/briefing-room/2025/01/order/',
      'https://chinhphu.gov.vn/chi-dao-dieu-hanh/nghi-dinh-01',
      'https://www.who.int/director-general/speeches/detail/opening',
      'https://example.org/decisions/2025-042',
      'https://example.org/statements/official-response',
    ];
    for (const url of positiveUrls) {
      expect(gap('announcement', input, [{ url, title: 'Official page', snippet: '' }])).toBeNull();
    }
    const negativeUrls = [
      'https://www.whitehouse.gov/',
      'https://chinhphu.gov.vn/',
      'https://www.who.int/',
      'https://example.org/about',
    ];
    for (const url of negativeUrls) {
      expect(gap('announcement', input, [{ url, title: 'Homepage', snippet: '' }])).toBe('no_announcement_candidate');
    }

    expect(classify('Find the regulator decision on merger', { news: 0.2 }, 'smart')).toEqual(['general']);
    expect(classify('Find the official statement from agency.gov', { papers: 0.85 }, 'smart')).toEqual(['papers']);
    expect(classify('Find the official press release', { news: 0.85 }, 'smart')).toEqual(['announcement']);
  });
});

describe('Slice 2: Modular provider engine', () => {
  test('drop-in external JSON providers (GET + POST) load synchronously via NUWA_SEARCH_PROVIDER_DIRS with zero Jev question inflation', async () => {
    expect(INTENT_PRIORITY).toEqual(['papers', 'issues', 'docs', 'literal', 'news', 'discovery']);
    expect([...VALID_CAPABILITIES]).toEqual(['general', 'announcement', ...INTENT_PRIORITY]);
    expect(specialists).toEqual(['firecrawl-research', 'firecrawl-developer', 'context7', 'keenable', 'youcom', 'exa']);
    expect(Object.isFrozen(builtinCatalog)).toBe(true);

    const dir = makeTempDir();
    writeSpec(dir, 'ext-get.json', {
      schemaVersion: 1,
      id: 'ext-get',
      role: 'specialist',
      capabilities: ['docs'],
      key: 'EXT_GET_KEY',
      price: 1500,
      medianMs: 400,
      timeoutMs: 6000,
      request: {
        method: 'GET',
        url: 'https://docs.ext.example/v1/search',
        auth: { type: 'bearer' },
        headers: { accept: 'application/json', 'x-client': 'nuwa-test' },
        params: { q: '$query', limit: 5, exact: true },
      },
      response: {
        items: 'output.results',
        maxItems: 5,
        url: 'link',
        title: ['headline', 'title'],
        snippet: [{ path: 'highlights', join: ' | ' }, 'summary'],
      },
    });
    writeSpec(dir, 'ext-post.json', {
      schemaVersion: 1,
      id: 'ext-post',
      role: 'specialist',
      capabilities: ['news', 'announcement'],
      key: 'EXT_POST_KEY',
      price: 1000,
      medianMs: 500,
      request: {
        method: 'POST',
        url: 'https://news.ext.example/v2/news',
        auth: { type: 'header', name: 'X-API-KEY' },
        headers: { accept: 'application/json' },
        body: { q: '$query', meta: { label: 'query:$query' }, num: 5 },
      },
      response: {
        okField: 'code',
        okValue: 200,
        items: 'news',
        maxItems: 5,
        url: 'link',
        title: 'title',
        snippet: ['snippet', { path: 'highlights', join: ' ' }],
      },
    });

    const env = {
      NUWA_SEARCH_PROVIDER_DIRS: dir,
      NUWA_SEARCH_PROVIDERS: 'parallel,jev,ext-get,ext-post',
      NUWA_SEARCH_BUDGET_MICRO_USD: '50000',
      PARALLEL_API_KEY: 'p-key',
      TYPESAFE_API_KEY: 'j-key',
      EXT_GET_KEY: 'get-secret',
      EXT_POST_KEY: 'post-secret',
    };

    const loaded = loadCatalog(env);
    expect(loaded.errors).toEqual([]);
    expect(loaded.catalog['ext-get'].id).toBe('ext-get');
    expect(loaded.catalog['ext-post'].id).toBe('ext-post');
    // Core registry & Jev questions stay frozen (zero token inflation)
    expect(Object.keys(registry)).toEqual([
      'parallel', 'firecrawl-research', 'firecrawl-developer', 'context7', 'keenable', 'youcom', 'exa', 'jev',
    ]);
    expect(Object.keys(registry.jev.body('check').questions)).toEqual([
      'clarify', 'multiple', 'papers', 'issues', 'docs', 'literal', 'news', 'discovery',
    ]);

    let postCode = 200;
    const seenGetQueries = [];
    const call = liveClient(env, async (url, opts) => {
      if (url.hostname === 'api.parallel.ai') {
        return Response.json({ results: [{ url: 'https://example.org/blog-post', title: 'Blog', excerpts: ['Overview'] }] });
      }
      if (url.hostname === 'api.typesafe.ai') {
        return jevResponse({ docs: 0.92 });
      }
      if (url.hostname === 'docs.ext.example') {
        seenGetQueries.push(url.searchParams.get('q'));
        expect(opts.method).toBe('GET');
        expect(opts.headers.authorization).toBe('Bearer get-secret');
        expect(opts.headers['x-client']).toBe('nuwa-test');
        expect(url.searchParams.get('limit')).toBe('5');
        expect(url.searchParams.get('exact')).toBe('true');
        return Response.json({
          output: {
            results: [
              { link: 'https://docs.rs/crate/1.0', title: 'Fallback Title', highlights: ['Part A', 'Part B'] },
              { link: 'https://docs.rs/crate/2.0', headline: 'Headline Wins', highlights: [], summary: 'Fallback Summary' },
            ],
          },
        });
      }
      if (url.hostname === 'news.ext.example') {
        expect(opts.method).toBe('POST');
        expect(opts.headers['X-API-KEY']).toBe('post-secret');
        expect(opts.headers.accept).toBe('application/json');
        expect(JSON.parse(opts.body)).toEqual({
          q: 'latest release',
          meta: { label: 'query:latest release' },
          num: 5,
        });
        return Response.json({
          code: postCode,
          news: [
            { link: 'https://news.example/1', title: 'Breaking', highlights: ['Line 1', 'Line 2'] },
          ],
        });
      }
      throw new Error('Unexpected URL: ' + url.href);
    });

    expect(Object.isFrozen(call.catalog)).toBe(true);
    expect(Object.isFrozen(call.allowed)).toBe(true);
    expect(Object.isFrozen(call.primaries)).toBe(true);
    expect(call.hasKey('ext-get')).toBe(true);
    expect(call.hasKey('exa')).toBe(false);

    // Direct GET dispatch with $-metacharacters in query
    const getRes = await call('ext-get', 'price $& rust');
    expect(getRes.status).toBe('ok');
    expect(seenGetQueries).toContain('price $& rust');
    expect(getRes.hits).toEqual([
      { url: 'https://docs.rs/crate/1.0', title: 'Fallback Title', snippet: 'Part A | Part B' },
      { url: 'https://docs.rs/crate/2.0', title: 'Headline Wins', snippet: 'Fallback Summary' },
    ]);

    // End-to-end Deep routing automatically selects drop-in ext-get for docs
    const routed = await route({ mode: 'deep', goals: [{ goal: 'Find crate API reference' }] }, call);
    expect(routed.groups[0].evidence[0]).toMatchObject({ intent: 'docs', provider: 'ext-get', after: null });
    expect(routed.groups[0].calls.map(c => c.id)).toEqual(['parallel', 'jev', 'ext-get']);

    // Direct POST dispatch with okField/okValue check
    const postOk = await call('ext-post', 'latest release');
    expect(postOk.status).toBe('ok');
    expect(postOk.hits).toEqual([
      { url: 'https://news.example/1', title: 'Breaking', snippet: 'Line 1 Line 2' },
    ]);

    postCode = 500;
    const postErr = await call('ext-post', 'latest release');
    expect(postErr.status).toBe('provider_error');
    expect(postErr.cost).toBe(1000);
  });

  test('security hardening of spec.js & loadJsonDir rejects unsafe URLs, headers, proto pollution, symlinks, perms, oversize, shadowing, core/classifier', () => {
    const badUrls = [
      'http://api.example.com/search',
      'https://localhost/search',
      'https://sub.localhost/search',
      'https://127.0.0.1/search',
      'https://10.0.0.1/search',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.5/search',
      'https://[::1]/search',
      'https://service.local/search',
      'https://api.internal/search',
      'https://8.8.8.8/search',
      'https://user:pass@api.example.com/search',
      'https://user@api.example.com/search',
    ];
    for (const url of badUrls) {
      expect(() => compileSpec(validSpec({ request: { ...validSpec().request, url } }))).toThrow();
    }

    for (const badAuthHeader of ['host', 'cookie', 'content-type', 'content-length', 'transfer-encoding', 'connection', 'proxy-authorization']) {
      expect(() => compileSpec(validSpec({
        request: { ...validSpec().request, auth: { type: 'header', name: badAuthHeader } },
      }))).toThrow();
    }
    for (const badStaticHeader of ['host', 'cookie', 'content-type', 'authorization', 'x-api-key']) {
      expect(() => compileSpec(validSpec({
        request: { ...validSpec().request, headers: { [badStaticHeader]: 'val' } },
      }))).toThrow();
    }
    expect(() => compileSpec(validSpec({
      request: { ...validSpec().request, headers: { 'x-ok': 'line1\r\nInjected: 1' } },
    }))).toThrow();

    for (const protoPath of ['__proto__.polluted', 'constructor.prototype', 'a.prototype.b', '__proto__']) {
      expect(() => compileSpec(validSpec({ response: { ...validSpec().response, items: protoPath } }))).toThrow();
      expect(() => compileSpec(validSpec({ response: { ...validSpec().response, url: protoPath } }))).toThrow();
      expect(() => compileSpec(validSpec({ response: { ...validSpec().response, snippet: { path: protoPath, join: ' ' } } }))).toThrow();
      expect(() => compileSpec(validSpec({ response: { ...validSpec().response, okField: protoPath, okValue: 200 } }))).toThrow();
    }

    expect(() => compileSpec(validSpec({ core: true }), { allowCore: false })).toThrow();
    expect(() => compileSpec(validSpec({ role: 'classifier' }))).toThrow();
    expect(() => compileSpec(validSpec({ request: { ...validSpec().request, method: 'GET', body: { q: '$query' } } }))).toThrow();
    expect(() => compileSpec(validSpec({ request: { ...validSpec().request, method: 'POST', params: { q: '$query' } } }))).toThrow();

    // Filesystem hardening via loadJsonDir / loadCatalog
    const relLoaded = loadJsonDir('relative/path/not/abs');
    expect(relLoaded.errors.length).toBeGreaterThan(0);

    const outsideDir = makeTempDir('nuwa-outside-');
    const outsideFile = writeSpec(outsideDir, 'escaped.json', validSpec({ id: 'escaped' }));

    const extDir = makeTempDir('nuwa-ext-');
    writeSpec(extDir, 'good-ext.json', validSpec({ id: 'good-ext' }));
    symlinkSync(outsideFile, path.join(extDir, 'escaped.json'));

    const wwFile = writeSpec(extDir, 'world-write.json', validSpec({ id: 'world-write' }));
    chmodSync(wwFile, 0o666);

    const oversized = validSpec({ id: 'too-big', request: { ...validSpec().request, body: { q: '$query', pad: 'a'.repeat(33000) } } });
    writeSpec(extDir, 'too-big.json', oversized);

    writeSpec(extDir, 'wrong-name.json', validSpec({ id: 'different-id' }));
    writeSpec(extDir, 'parallel.json', validSpec({ id: 'parallel', role: 'primary', capabilities: ['general'] }));
    writeSpec(extDir, 'exa.json', validSpec({ id: 'exa', capabilities: ['discovery'] }));
    writeSpec(extDir, 'fake-core.json', validSpec({ id: 'fake-core', core: true }));
    writeSpec(extDir, 'fake-cls.json', validSpec({ id: 'fake-cls', role: 'classifier' }));

    const wwDir = makeTempDir('nuwa-wwdir-');
    writeSpec(wwDir, 'in-ww-dir.json', validSpec({ id: 'in-ww-dir' }));
    chmodSync(wwDir, 0o777);

    const res = loadCatalog({ NUWA_SEARCH_PROVIDER_DIRS: `${extDir}:${wwDir}` });
    expect(res.catalog['good-ext']).toBeDefined();
    expect(res.catalog.escaped).toBeUndefined();
    expect(res.catalog['world-write']).toBeUndefined();
    expect(res.catalog['too-big']).toBeUndefined();
    expect(res.catalog['wrong-name']).toBeUndefined();
    expect(res.catalog['different-id']).toBeUndefined();
    expect(res.catalog['fake-core']).toBeUndefined();
    expect(res.catalog['fake-cls']).toBeUndefined();
    expect(res.catalog['in-ww-dir']).toBeUndefined();
    // Built-ins must never be shadowed
    expect(res.catalog.parallel.url).toBe('https://api.parallel.ai/v1/search');
    expect(res.catalog.exa.url).toBe('https://api.exa.ai/search');
    expect(res.errors.length).toBeGreaterThanOrEqual(8);
  });

  test('multi-provider planExtras ranks by (hasKey DESC if >=1 keyed, medianMs ASC, allowlistIndex ASC)', () => {
    const catalog = {
      'cheap-nokey': { id: 'cheap-nokey', role: 'specialist', capabilities: ['news'], price: 500, medianMs: 200 },
      'pricy-key': { id: 'pricy-key', role: 'specialist', capabilities: ['news'], price: 4000, medianMs: 1200 },
      'cheap-slow': { id: 'cheap-slow', role: 'specialist', capabilities: ['news'], price: 1000, medianMs: 1500 },
      'cheap-fast-a': { id: 'cheap-fast-a', role: 'specialist', capabilities: ['news'], price: 1000, medianMs: 500 },
      'cheap-fast-b': { id: 'cheap-fast-b', role: 'specialist', capabilities: ['news'], price: 1000, medianMs: 500 },
    };
    const input = { goal: 'Latest news today', query: 'latest news' };
    const sources = [{ url: 'https://example.org/a', title: 'A', snippet: '' }];

    // 1. Keyed provider beats cheaper unkeyed provider
    const rKey = planExtras('deep', input, ['news'], sources, {}, {
      catalog,
      allowed: ['cheap-nokey', 'pricy-key'],
      hasKey: id => id === 'pricy-key',
    });
    expect(rKey.decisions[0].provider).toBe('pricy-key');
    expect(rKey.backups.get('news')).toBeUndefined();

    // 2. When no provider is keyed, falls back to fastest
    const rNoneKeyed = planExtras('deep', input, ['news'], sources, {}, {
      catalog,
      allowed: ['pricy-key', 'cheap-nokey'],
      hasKey: () => false,
    });
    expect(rNoneKeyed.decisions[0].provider).toBe('cheap-nokey');

    // 3. medianMs ASC, then allowlistIndex ASC (price is ignored)
    const rPriceLatency = planExtras('deep', input, ['news'], sources, {}, {
      catalog,
      allowed: ['pricy-key', 'cheap-slow', 'cheap-fast-a'],
      hasKey: () => true,
    });
    expect(rPriceLatency.decisions[0].provider).toBe('cheap-fast-a');
    expect(rPriceLatency.backups.get('news')).toEqual(['pricy-key', 'cheap-slow']);

    // 4. Tie-break by allowlistIndex ASC (both orders)
    const rTieAB = planExtras('deep', input, ['news'], sources, {}, {
      catalog,
      allowed: ['cheap-fast-a', 'cheap-fast-b'],
      hasKey: () => true,
    });
    expect(rTieAB.decisions[0].provider).toBe('cheap-fast-a');
    expect(rTieAB.backups.get('news')).toEqual(['cheap-fast-b']);

    const rTieBA = planExtras('deep', input, ['news'], sources, {}, {
      catalog,
      allowed: ['cheap-fast-b', 'cheap-fast-a'],
      hasKey: () => true,
    });
    expect(rTieBA.decisions[0].provider).toBe('cheap-fast-b');
    expect(rTieBA.backups.get('news')).toEqual(['cheap-fast-a']);
  });

  test('opt-in primary chain failover (NUWA_SEARCH_PRIMARY) fails over on transient/quota/5xx/empty/cooldown, pre-skips missing_key, warns on 401/403, and never fails over on disabled', async () => {
    expect([...FAILOVER_STATUSES]).toEqual(['http_402', 'http_429', 'timeout', 'transport', 'provider_error', 'invalid_response', 'cooldown', 'empty']);
    expect(isFailoverStatus('http_500')).toBe(true);
    expect(isFailoverStatus('http_503')).toBe(true);
    expect(isFailoverStatus('cooldown')).toBe(true);
    expect(isFailoverStatus('empty')).toBe(true);
    expect(isFailoverStatus('http_401')).toBe(false);
    expect(isFailoverStatus('http_403')).toBe(false);

    const dir = makeTempDir();
    writeSpec(dir, 'backup-gen.json', {
      schemaVersion: 1,
      id: 'backup-gen',
      role: 'primary',
      capabilities: ['general'],
      key: 'BACKUP_GEN_KEY',
      price: 1500,
      medianMs: 700,
      timeoutMs: 5000,
      request: {
        method: 'POST',
        url: 'https://backup.gen.example/v1/search',
        auth: { type: 'bearer' },
        body: { q: '$query' },
      },
      response: {
        items: 'results',
        maxItems: 5,
        url: 'url',
        title: 'title',
        snippet: 'snippet',
      },
    });
    writeSpec(dir, 'fast-timeout.json', {
      schemaVersion: 1,
      id: 'fast-timeout',
      role: 'primary',
      capabilities: ['general'],
      key: 'FAST_TIMEOUT_KEY',
      price: 1000,
      medianMs: 300,
      timeoutMs: 500,
      request: {
        method: 'POST',
        url: 'https://slow.primary.example/search',
        auth: { type: 'bearer' },
        body: { q: '$query' },
      },
      response: { items: 'results', url: 'url', title: 'title', snippet: 'snippet' },
    });

    const baseEnv = {
      NUWA_SEARCH_PROVIDER_DIRS: dir,
      NUWA_SEARCH_PROVIDERS: 'parallel,backup-gen,fast-timeout',
      NUWA_SEARCH_PRIMARY: 'parallel,backup-gen',
      NUWA_SEARCH_BUDGET_MICRO_USD: '50000',
      PARALLEL_API_KEY: 'p-key',
      BACKUP_GEN_KEY: 'b-key',
      FAST_TIMEOUT_KEY: 'ft-key',
    };

    const failoverCases = [
      ['http_429', () => new Response('rate limited', { status: 429 })],
      ['http_402', () => new Response('payment required', { status: 402 })],
      ['http_503', () => new Response('unavailable', { status: 503 })],
      ['provider_error', () => Response.json({ success: false })],
      ['invalid_response', () => Response.json({ wrong: true })],
      ['transport', () => { throw new TypeError('network down'); }],
      ['empty', () => Response.json({ results: [] })],
    ];

    for (const [expectedStatus, makePrimary] of failoverCases) {
      let backupCalled = 0;
      const call = liveClient(baseEnv, async url => {
        if (url.hostname === 'api.parallel.ai') return makePrimary();
        if (url.hostname === 'backup.gen.example') {
          backupCalled++;
          return Response.json({
            results: [{ url: 'https://backup.example/hit', title: 'Backup Hit', snippet: 'Recovered' }],
          });
        }
        throw new Error('Unexpected host ' + url.hostname);
      });
      const res = await route({ mode: 'fast', goals: [{ goal: 'Test primary failover' }] }, call);
      const [g] = res.groups;
      expect(backupCalled).toBe(1);
      expect(g.status).toBe('ok');
      expect(g.sources[0].url).toBe('https://backup.example/hit');
      expect(g.calls).toEqual([
        { id: 'parallel', status: expectedStatus, cost: 1000 },
        { id: 'backup-gen', status: 'ok', cost: 1500 },
      ]);
      expect(res.estimatedMicroUSD).toBe(2500);
    }

    // Real timeout failover via short-timeout primary
    const timeoutCall = liveClient({
      ...baseEnv,
      NUWA_SEARCH_PRIMARY: 'fast-timeout,backup-gen',
    }, async (url, opts) => {
      if (url.hostname === 'slow.primary.example') {
        return await new Promise((_r, rej) => opts.signal.addEventListener('abort', () => rej(opts.signal.reason), { once: true }));
      }
      return Response.json({ results: [{ url: 'https://backup.example/after-timeout', title: 'After Timeout', snippet: 'OK' }] });
    });
    const timeoutRes = await route({ mode: 'fast', goals: [{ goal: 'Test primary timeout failover' }] }, timeoutCall);
    expect(timeoutRes.groups[0].status).toBe('ok');
    expect(timeoutRes.groups[0].calls).toEqual([
      { id: 'fast-timeout', status: 'timeout', cost: 1000 },
      { id: 'backup-gen', status: 'ok', cost: 1500 },
    ]);

    // Cooldown from Retry-After fails over with zero cost and no transport call
    {
      let parallelSends = 0;
      let backupCalled = 0;
      const call = liveClient(baseEnv, async url => {
        if (url.hostname === 'api.parallel.ai') {
          parallelSends++;
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '60' } });
        }
        if (url.hostname === 'backup.gen.example') {
          backupCalled++;
          return Response.json({
            results: [{ url: 'https://backup.example/cooldown', title: 'Cooldown Backup', snippet: 'OK' }],
          });
        }
        throw new Error('Unexpected host ' + url.hostname);
      });
      const warm = await route({ mode: 'fast', goals: [{ goal: 'Test cooldown warmup' }] }, call);
      expect(warm.groups[0].status).toBe('ok');
      const cooled = await route({ mode: 'fast', goals: [{ goal: 'Test cooldown failover' }] }, call);
      expect(cooled.groups[0].status).toBe('ok');
      expect(parallelSends).toBe(1);
      expect(backupCalled).toBe(2);
      expect(cooled.groups[0].calls).toEqual([
        { id: 'parallel', status: 'cooldown', cost: 0 },
        { id: 'backup-gen', status: 'ok', cost: 1500 },
      ]);
      expect(cooled.groups[0].sources[0].url).toBe('https://backup.example/cooldown');
    }

    // Primary auth denials (http_401/http_403) MUST fail over AND emit explicit warnings
    for (const [expectedStatus, makePrimary] of [
      ['http_401', () => new Response('unauth', { status: 401 })],
      ['http_403', () => new Response('forbidden', { status: 403 })],
    ]) {
      let backupCalled = 0;
      const call = liveClient(baseEnv, async url => {
        if (url.hostname === 'api.parallel.ai') return makePrimary();
        if (url.hostname === 'backup.gen.example') {
          backupCalled++;
          return Response.json({
            results: [{ url: 'https://backup.example/auth-recovered', title: 'Auth Recovered', snippet: 'Backup OK' }],
          });
        }
        throw new Error('Unexpected host ' + url.hostname);
      });
      const res = await route({ mode: 'fast', goals: [{ goal: 'Test auth failover' }] }, call);
      expect(backupCalled).toBe(1);
      expect(res.groups[0].status).toBe('ok');
      expect(res.groups[0].calls).toEqual([
        { id: 'parallel', status: expectedStatus, cost: 1000 },
        { id: 'backup-gen', status: 'ok', cost: 1500 },
      ]);
      expect(res.groups[0].warnings).toEqual([`primary_auth_failed:parallel:${expectedStatus}`]);
    }

    // Missing primary key is pre-skipped when a keyed backup primary exists, emitting explicit warning
    {
      const envNoParallelKey = { ...baseEnv };
      delete envNoParallelKey.PARALLEL_API_KEY;
      let backupCalled = 0;
      const call = liveClient(envNoParallelKey, async url => {
        if (url.hostname === 'backup.gen.example') {
          backupCalled++;
          return Response.json({
            results: [{ url: 'https://backup.example/preskip-ok', title: 'Pre-skip OK', snippet: 'Keyed backup' }],
          });
        }
        throw new Error('Unexpected host ' + url.hostname);
      });
      const res = await route({ mode: 'fast', goals: [{ goal: 'Test primary missing_key pre-skip' }] }, call);
      expect(backupCalled).toBe(1);
      expect(res.groups[0].status).toBe('ok');
      expect(res.groups[0].calls).toEqual([{ id: 'backup-gen', status: 'ok', cost: 1500 }]);
      expect(res.groups[0].warnings).toEqual(['primary_missing_key:parallel']);
    }

    // Non-failover statuses MUST NOT call backup-gen
    const noFailoverCases = [
      ['disabled', { ...baseEnv, NUWA_SEARCH_PROVIDERS: 'backup-gen' }, () => { throw new Error('Should not send'); }],
    ];
    for (const [expectedStatus, env, makePrimary] of noFailoverCases) {
      let backupCalled = 0;
      const call = liveClient(env, async url => {
        if (url.hostname === 'api.parallel.ai') return makePrimary();
        backupCalled++;
        throw new Error('Backup must not be called on ' + expectedStatus);
      });
      const res = await route({ mode: 'fast', goals: [{ goal: 'Test no failover' }] }, call);
      expect(backupCalled).toBe(0);
      expect(res.groups[0].calls.map(c => c.id)).toEqual(['parallel']);
      expect(res.groups[0].calls[0].status).toBe(expectedStatus);
      expect(res.groups[0].warnings).toBeUndefined();
    }
  });

  test('opt-in specialist failover (NUWA_SEARCH_FALLBACK=1) recovers on http_429/timeout and records all calls & spend; disabled by default', async () => {
    const dir = makeTempDir();
    writeSpec(dir, 'cheap-news.json', {
      schemaVersion: 1,
      id: 'cheap-news',
      role: 'specialist',
      capabilities: ['news', 'announcement'],
      key: 'CHEAP_NEWS_KEY',
      price: 1000,
      medianMs: 400,
      timeoutMs: 500,
      request: {
        method: 'POST',
        url: 'https://cheap.news.example/v1/news',
        auth: { type: 'header', name: 'X-API-KEY' },
        body: { q: '$query' },
      },
      response: { items: 'news', url: 'link', title: 'title', snippet: 'snippet' },
    });

    const baseEnv = {
      NUWA_SEARCH_PROVIDER_DIRS: dir,
      NUWA_SEARCH_PROVIDERS: 'parallel,jev,cheap-news,youcom',
      NUWA_SEARCH_BUDGET_MICRO_USD: '50000',
      PARALLEL_API_KEY: 'p-key',
      TYPESAFE_API_KEY: 'j-key',
      CHEAP_NEWS_KEY: 'cn-key',
      YDC_API_KEY: 'y-key',
    };

    const makeSend = (mode) => async (url, opts) => {
      if (url.hostname === 'api.parallel.ai') {
        return Response.json({ results: [{ url: 'https://example.org/base', title: 'Base', excerpts: ['Base text'] }] });
      }
      if (url.hostname === 'api.typesafe.ai') return jevResponse({ news: 0.95 });
      if (url.hostname === 'cheap.news.example') {
        if (mode === '429') return new Response('rate limit', { status: 429 });
        if (mode === '401') return new Response('unauth', { status: 401 });
        if (mode === 'timeout') {
          return await new Promise((_r, rej) => opts.signal.addEventListener('abort', () => rej(opts.signal.reason), { once: true }));
        }
      }
      if (url.hostname === 'ydc-index.io') {
        return Response.json({
          results: { web: [{ url: 'https://news.example/recovered', title: 'Recovered News', snippets: ['Fresh update'] }] },
        });
      }
      throw new Error('Unexpected host ' + url.hostname);
    };

    // Default (NUWA_SEARCH_FALLBACK unset): NO failover on 429
    const noFallback = await route(
      { mode: 'deep', goals: [{ goal: 'Latest breaking updates today' }] },
      liveClient(baseEnv, makeSend('429')),
    );
    expect(noFallback.groups[0].status).toBe('partial');
    expect(noFallback.groups[0].calls.map(c => [c.id, c.status])).toEqual([
      ['parallel', 'ok'],
      ['jev', 'ok'],
      ['cheap-news', 'http_429'],
    ]);

    // Enabled (NUWA_SEARCH_FALLBACK=1): NO failover on http_401
    const noFallback401 = await route(
      { mode: 'deep', goals: [{ goal: 'Latest breaking updates today' }] },
      liveClient({ ...baseEnv, NUWA_SEARCH_FALLBACK: '1' }, makeSend('401')),
    );
    expect(noFallback401.groups[0].status).toBe('partial');
    expect(noFallback401.groups[0].calls.map(c => [c.id, c.status])).toEqual([
      ['parallel', 'ok'],
      ['jev', 'ok'],
      ['cheap-news', 'http_401'],
    ]);

    // Enabled (NUWA_SEARCH_FALLBACK=1): fails over to youcom on http_429
    const on429 = await route(
      { mode: 'deep', goals: [{ goal: 'Latest breaking updates today' }] },
      liveClient({ ...baseEnv, NUWA_SEARCH_FALLBACK: '1' }, makeSend('429')),
    );
    expect(on429.groups[0].status).toBe('ok');
    expect(on429.groups[0].calls.map(c => [c.id, c.status])).toEqual([
      ['parallel', 'ok'],
      ['jev', 'ok'],
      ['cheap-news', 'http_429'],
      ['youcom', 'ok'],
    ]);
    expect(on429.groups[0].evidence[0].provider).toBe('youcom');
    expect(on429.groups[0].sources.some(s => s.url === 'https://news.example/recovered')).toBe(true);
    expect(on429.estimatedMicroUSD).toBe(1000 + Math.ceil(500 * 42 / 1000) + 1000 + 5000);

    // Enabled (NUWA_SEARCH_FALLBACK=1): fails over to youcom on timeout
    const onTimeout = await route(
      { mode: 'deep', goals: [{ goal: 'Latest breaking updates today' }] },
      liveClient({ ...baseEnv, NUWA_SEARCH_FALLBACK: '1' }, makeSend('timeout')),
    );
    expect(onTimeout.groups[0].status).toBe('ok');
    expect(onTimeout.groups[0].calls.map(c => [c.id, c.status])).toEqual([
      ['parallel', 'ok'],
      ['jev', 'ok'],
      ['cheap-news', 'timeout'],
      ['youcom', 'ok'],
    ]);
    expect(onTimeout.estimatedMicroUSD).toBe(1000 + Math.ceil(500 * 42 / 1000) + 1000 + 5000);
  });

  test('review regressions: shared multi-intent specialist failover recovers both intents without misattribution', async () => {
    const dir = makeTempDir();
    writeSpec(dir, 'combo-pd.json', {
      schemaVersion: 1,
      id: 'combo-pd',
      role: 'specialist',
      capabilities: ['papers', 'docs'],
      key: 'COMBO_PD_KEY',
      price: 500,
      medianMs: 400,
      request: {
        method: 'POST',
        url: 'https://combo.pd.example/search',
        auth: { type: 'bearer' },
        body: { q: '$query' },
      },
      response: { items: 'results', url: 'url', title: 'title', snippet: 'snippet' },
    });
    writeSpec(dir, 'backup-papers.json', {
      schemaVersion: 1,
      id: 'backup-papers',
      role: 'specialist',
      capabilities: ['papers'],
      key: 'BACKUP_PAPERS_KEY',
      price: 1000,
      medianMs: 600,
      request: {
        method: 'POST',
        url: 'https://papers.backup.example/search',
        auth: { type: 'bearer' },
        body: { q: '$query' },
      },
      response: { items: 'results', url: 'url', title: 'title', snippet: 'snippet' },
    });
    writeSpec(dir, 'backup-docs.json', {
      schemaVersion: 1,
      id: 'backup-docs',
      role: 'specialist',
      capabilities: ['docs'],
      key: 'BACKUP_DOCS_KEY',
      price: 1000,
      medianMs: 700,
      request: {
        method: 'POST',
        url: 'https://docs.backup.example/search',
        auth: { type: 'bearer' },
        body: { q: '$query' },
      },
      response: { items: 'results', url: 'url', title: 'title', snippet: 'snippet' },
    });

    const env = {
      NUWA_SEARCH_PROVIDER_DIRS: dir,
      NUWA_SEARCH_PROVIDERS: 'parallel,jev,combo-pd,backup-papers,backup-docs',
      NUWA_SEARCH_FALLBACK: '1',
      NUWA_SEARCH_BUDGET_MICRO_USD: '50000',
      PARALLEL_API_KEY: 'p-key',
      TYPESAFE_API_KEY: 'j-key',
      COMBO_PD_KEY: 'c-key',
      BACKUP_PAPERS_KEY: 'bp-key',
      BACKUP_DOCS_KEY: 'bd-key',
    };

    const call = liveClient(env, async url => {
      if (url.hostname === 'api.parallel.ai') {
        return Response.json({ results: [{ url: 'https://example.org/overview', title: 'Overview', excerpts: ['Summary'] }] });
      }
      if (url.hostname === 'api.typesafe.ai') {
        return jevResponse({ papers: 0.95, docs: 0.92, multiple: 0.91 });
      }
      if (url.hostname === 'combo.pd.example') {
        return new Response('rate limited', { status: 429 });
      }
      if (url.hostname === 'papers.backup.example') {
        return Response.json({ results: [{ url: 'https://arxiv.org/abs/2612.99999', title: 'Paper', snippet: 'Study' }] });
      }
      if (url.hostname === 'docs.backup.example') {
        return Response.json({ results: [{ url: 'https://docs.rs/demo/latest', title: 'Docs', snippet: 'API ref' }] });
      }
      throw new Error('Unexpected URL ' + url.href);
    });

    const out = await route(
      { mode: 'deep', goals: [{ goal: 'Find both academic papers and official API docs.' }] },
      call,
    );
    const [g] = out.groups;
    expect(g.status).toBe('ok');
    expect(g.evidence).toEqual([
      expect.objectContaining({ intent: 'papers', provider: 'backup-papers', after: null }),
      expect.objectContaining({ intent: 'docs', provider: 'backup-docs', after: null }),
    ]);
    expect(g.calls.map(c => `${c.id}:${c.status}`)).toEqual([
      'parallel:ok',
      'jev:ok',
      'combo-pd:http_429',
      'backup-papers:ok',
      'backup-docs:ok',
    ]);
  });

  test('security audit regressions: reject non-443 ports, double-dot/empty DNS labels, forbidden IDs/headers, maxItems>5, and subdir symlinks', async () => {
    const { compileSpec, loadJsonDir, validateEndpointUrl } = await import('../spec.js');
    const { mkdirSync, symlinkSync, chmodSync } = await import('node:fs');
    const { join } = await import('node:path');

    // Non-default ports, double-dot hex IP, empty labels
    for (const badUrl of [
      'https://api.example.com:8443/search',
      'https://api.example.com:6443/api',
      'https://0x7f.0.0.1../search',
      'https://a..b/search',
    ]) {
      expect(() => validateEndpointUrl(badUrl)).toThrow();
    }
    // Default :443 normalizes cleanly
    expect(validateEndpointUrl('https://api.example.com:443/search')).toBe('https://api.example.com/search');

    const baseSpec = {
      schemaVersion: 1,
      id: 'valid-id',
      role: 'specialist',
      capabilities: ['docs'],
      key: 'VALID_KEY',
      price: 1000,
      medianMs: 500,
      request: {
        method: 'POST',
        url: 'https://api.example.com/search',
        auth: { type: 'bearer' },
        body: { q: '$query' },
      },
      response: { items: 'results', url: 'url', title: 'title', snippet: 'snippet' },
    };

    // Forbidden IDs and auth header names
    expect(() => compileSpec({ ...baseSpec, id: 'constructor' })).toThrow();
    expect(() => compileSpec({ ...baseSpec, id: 'prototype' })).toThrow();
    expect(() => compileSpec({ ...baseSpec, request: { ...baseSpec.request, auth: { type: 'header', name: 'constructor' } } })).toThrow();
    expect(() => compileSpec({ ...baseSpec, request: { ...baseSpec.request, headers: { upgrade: 'websocket' } } })).toThrow();
    expect(() => compileSpec({ ...baseSpec, request: { ...baseSpec.request, headers: { 'x-bad': 'val\x07bell' } } })).toThrow();
    expect(() => compileSpec({ ...baseSpec, response: { ...baseSpec.response, maxItems: 10 } })).toThrow();

    // Subdirectory symlink inside world-writable subdir MUST be rejected
    const dir = makeTempDir();
    const sub = join(dir, 'sub');
    mkdirSync(sub, { mode: 0o777 });
    chmodSync(sub, 0o777);
    writeSpec(sub, 'sub-link.json', { ...baseSpec, id: 'sub-link' });
    symlinkSync(join(sub, 'sub-link.json'), join(dir, 'sub-link.json'));

    const loaded = loadJsonDir(dir, { allowCore: false, checkPerms: true });
    expect(loaded.providers['sub-link']).toBeUndefined();
    expect(loaded.errors.some(e => e.includes('sub-link.json'))).toBe(true);

    // Apex gov.uk announcement candidate recognized
    const { gap } = await import('../evidence.js');
    expect(gap('announcement', { goal: 'Official announcement', query: 'policy' }, [
      { url: 'https://gov.uk/government/news/update', title: 'Update', snippet: 'Text' },
    ])).toBeNull();
    expect(gap('announcement', { goal: 'Official announcement', query: 'policy' }, [
      { url: 'https://gov.uk/policy-statement', title: 'Update', snippet: 'Text' },
    ])).toBeNull();
  });
});
