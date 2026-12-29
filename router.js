import { classify, gap, planExtras } from './evidence.js';

const LIMITS = { fast: 1, smart: 1, deep: 4 };

function validate({ mode = 'fast', goals }) {
  if (!Object.hasOwn(LIMITS, mode) || !Array.isArray(goals) || !goals.length || goals.length > LIMITS[mode]) {
    throw new RangeError('Use one goal for fast/smart or 1–4 explicit goals for deep.');
  }
  const checked = goals.map(({ goal, query = goal }) => {
    for (const s of [goal, query]) {
      if (typeof s !== 'string' || !s.trim() || s.length > 500 || /[\x00-\x1f\x7f]/.test(s)) throw new RangeError('Expected a public, single-line goal/query (1–500 characters).');
      if (/https?:\/\/|file:\/\/|localhost\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|[\w.+-]+@[\w.-]+\.|\b(?:token|api[_-]?key|password|secret)\s*[:=]|\bbearer\s+\S+|\b(?:sk-|ghp_|github_pat_)[\w-]{12,}/i.test(s)) {
        throw new RangeError('Do not submit URLs, private identifiers or credentials.');
      }
      if (/(?:^|\s)-?(?:site|from|after|before|inurl|intitle|filetype):|\b(?:x\.com|twitter\.com|news\.ycombinator\.com)\b/i.test(s)) {
        throw new RangeError('Use the native search route for constrained or dedicated social searches.');
      }
    }
    return { goal: goal.trim(), query: query.trim() };
  });
  if (new Set(checked.map(g => g.query)).size !== checked.length) throw new RangeError('Provide distinct queries for each goal.');
  return { mode, goals: checked };
}

function clean(text, max) {
  return typeof text === 'string' ? text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max) : '';
}

function identity(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || !URL.canParse(raw) || /[\x00-\x20\x7f]/.test(raw)) return;
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  // Keep semantic parameters (including IDs) and the untouched citation returned to the caller.
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) if (/^(utm_.*|gclid|fbclid)$/i.test(name)) url.searchParams.delete(name);
  return url.href;
}

// Reciprocal rank fusion, one vote per provider per URL. A single-source tie
// goes to the specialist before Parallel, independent of completion order.
function fuse(responses, limit) {
  const items = new Map();
  for (const result of responses) {
    for (const [i, hit] of (result.hits || []).entries()) {
      const key = identity(hit.url);
      if (!key) { result.status = 'partial'; continue; }
      let item = items.get(key);
      if (!item) {
        item = { url: hit.url, title: clean(hit.title, 220), snippet: clean(hit.snippet, 400), ranks: {}, score: 0 };
        items.set(key, item);
      }
      if (Object.hasOwn(item.ranks, result.id)) continue;
      item.ranks[result.id] = i + 1;
      item.score += 1 / (5 + i + 1);
      if (!item.snippet) item.snippet = clean(hit.snippet, 400);
    }
  }
  const sources = [...items.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  return { sources: sources.map(({ score, ...rest }) => rest), unique: items.size };
}

async function oneGoal(mode, input, call, signal) {
  const [primary, judge] = await Promise.all([
    call('parallel', input.query, signal),
    mode === 'fast' ? undefined : call('jev', input.goal, signal),
  ]);
  signal?.throwIfAborted();
  let merged = fuse([primary], 5);
  const evidence = [];
  let extras = [];
  let clarify = false;
  if (judge?.scores) {
    const intents = classify(input.goal, judge.scores, mode);
    clarify = intents[0] === 'clarify';
    const { selected, decisions } = planExtras(mode, input, intents, merged.sources, call.limits);
    if (!['ok', 'partial', 'empty'].includes(primary.status)) {
      selected.clear();
      for (const d of decisions) if (d.provider) d.skip = 'primary_unavailable';
    }
    if (selected.size) {
      extras = await Promise.all([...selected].map(id => call(id, input.query, signal)));
      signal?.throwIfAborted();
      merged = fuse([...extras, primary], mode === 'deep' ? 10 : 5);
    }
    for (const decision of decisions) {
      const after = extras.length ? gap(decision.intent, input, merged.sources) : decision.before;
      evidence.push({ ...decision, after });
    }
  }
  const calls = [primary, judge, ...extras].filter(Boolean).map(({ id, status, cost }) => ({ id, status, cost }));
  const degraded = calls.some(c => c.status !== 'ok' && c.status !== 'empty');
  const status = clarify ? 'clarify' : degraded ? (merged.sources.length ? 'partial' : 'failed') : merged.sources.length ? 'ok' : 'empty';
  return { status, calls, evidence, ...merged };
}

export async function route(request, call, signal) {
  const { mode, goals } = validate(request);
  const groups = [];
  // Serialize goals for predictable budget order; overlap independent work inside each goal.
  for (const goal of goals) {
    signal?.throwIfAborted();
    groups.push(await oneGoal(mode, goal, call, signal));
  }
  const estimatedMicroUSD = groups.reduce((sum, g) => g.calls.reduce((n, c) => n + c.cost, sum), 0);
  return { mode, estimatedMicroUSD, groups };
}
