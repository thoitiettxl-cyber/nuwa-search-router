import { classify, gap, isFailoverStatus, isPrimaryFailoverStatus, planExtras, PRIMARY_AUTH_FAILOVER_STATUSES } from './evidence.js';

const LIMITS = { fast: 4, smart: 4, deep: 4 };
const FRESH_CUE = /(?<![\p{L}\p{N}_])(?:today|yesterday|latest|breaking news|just released|recent updates?|as of now|(?:past|last)\s+\d+\s+(?:hours?|days?)|hôm nay|hôm qua|mới nhất|vừa công bố|vừa phát hành|vừa ra mắt|tin nóng|hiện tại|(?:\d+\s+(?:giờ|ngày)|tuần)\s+(?:vừa\s+)?qua)(?![\p{L}\p{N}_])/iu;
const NEGATED_FRESH = /(?:\bnot\s+(?:the\s+)?latest\b|\bno\s+(?:need\s+for\s+)?latest\b|không\s+(?:cần|phải)\s+(?:thông tin\s+)?mới\s+nhất|không\s+(?:cần|phải)\s+(?:tin\s+)?nóng)/giu;
const HISTORICAL_CUE = /(?:\b(?:in|from|during)\s+(?:19|20)\d{2}\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{4}\b|(?:tháng|năm)\s+\d{1,4}\s+năm\s+\d{4}|năm\s+\d{4})/iu;
const EXPLICIT_NOW = /(?<![\p{L}\p{N}_])(?:today|now|as of now|hôm nay|hiện tại)(?![\p{L}\p{N}_])/iu;

function isFreshInput({ goal, query }) {
  for (const text of [goal, query]) {
    const normalized = String(text).normalize('NFC').replace(NEGATED_FRESH, ' ');
    if (!FRESH_CUE.test(normalized)) continue;
    if (HISTORICAL_CUE.test(normalized) && !EXPLICIT_NOW.test(normalized)) continue;
    return true;
  }
  return false;
}

function orderPrimaries(primaries, input, call) {
  const fresh = typeof call.freshPrimary === 'string' ? call.freshPrimary.trim() : '';
  if (!fresh || !primaries.includes(fresh) || !isFreshInput(input)) return primaries;
  return [fresh, ...primaries.filter(id => id !== fresh)];
}

function validate({ mode = 'fast', goals }) {
  if (!Object.hasOwn(LIMITS, mode) || !Array.isArray(goals) || !goals.length || goals.length > LIMITS[mode]) {
    throw new RangeError('Use mode fast, smart or deep with 1–4 explicit goals.');
  }
  const checked = goals.map(({ goal, query = goal }) => {
    for (const s of [goal, query]) {
      if (typeof s !== 'string' || !s.trim() || s.length > 500 || /[\x00-\x1f\x7f]/.test(s)) throw new RangeError('Expected a public, single-line goal/query (1–500 characters).');
      if (/https?:\/\/|file:\/\/|localhost\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|[\w.+-]+@[\w.-]+\.|\b(?:token|api[_-]?key|password|secret)\s*[:=]|\bbearer\s+\S+|\b(?:sk-|ghp_|github_pat_)[\w-]{12,}/i.test(s)) {
        throw new RangeError('Do not submit URLs, private identifiers or credentials.');
      }
      if (/(?:^|\s)-?(?:site|from|after|before|inurl|intitle|filetype):|\b(?:x\.com|twitter\.com|news\.ycombinator\.com)\b/i.test(s)) {
        throw new RangeError('Use a dedicated route (web_search for operators/HN, or X routes per search-playbook) instead of search_router.');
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
  url.hostname = url.hostname.replace(/^www\./, '');
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '') || '/';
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

async function runPrimary(primaries, query, goal, call, signal) {
  const attempts = [];
  const warnings = [];
  const hasKey = typeof call.hasKey === 'function' ? call.hasKey : null;
  const anyKeyed = hasKey ? primaries.some(id => hasKey(id)) : false;
  let current;
  for (let i = 0; i < primaries.length; i++) {
    const id = primaries[i];
    if (anyKeyed && !hasKey(id)) {
      warnings.push(`primary_missing_key:${id}`);
      continue;
    }
    signal?.throwIfAborted();
    current = await call(id, query, signal, goal);
    attempts.push(current);
    if (PRIMARY_AUTH_FAILOVER_STATUSES.has(current.status)) {
      warnings.push(`primary_auth_failed:${id}:${current.status}`);
    } else if (current.status === 'missing_key') {
      warnings.push(`primary_missing_key:${id}`);
    }
    if (i + 1 >= primaries.length || !isPrimaryFailoverStatus(current.status)) break;
  }
  return { primary: current, attempts, warnings };
}

async function runDecisionFailover(decision, initialResult, backupIds, tried, recovered, query, goal, call, signal) {
  const reusable = recovered.find(res => call.catalog?.[res.id]?.capabilities?.includes(decision.intent));
  if (reusable) {
    return { final: reusable, attempts: [] };
  }
  const attempts = [];
  let current = initialResult;
  while (isFailoverStatus(current.status)) {
    const nextId = backupIds.find(id => !tried.has(id));
    if (!nextId) break;
    tried.add(nextId);
    signal?.throwIfAborted();
    current = await call(nextId, query, signal, goal);
    attempts.push(current);
    if ((current.status === 'ok' || current.status === 'partial') && (current.hits?.length ?? 0) > 0) {
      recovered.push(current);
      break;
    }
  }
  return { final: current, attempts };
}

async function oneGoal(mode, input, call, signal) {
  const configuredPrimaries = Array.isArray(call.primaries) && call.primaries.length ? call.primaries : ['parallel'];
  const primaries = orderPrimaries(configuredPrimaries, input, call);
  const invoke = Object.assign(async (...args) => {
    try {
      return await call(...args);
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      return { id: args[0], status: 'provider_error', cost: 0 };
    }
  }, call);
  const [{ primary, attempts: primaryCalls, warnings: primaryWarnings }, judge] = await Promise.all([
    runPrimary(primaries, input.query, input.goal, invoke, signal),
    mode === 'fast' ? undefined : invoke('jev', input.goal, signal, input.goal),
  ]);
  signal?.throwIfAborted();
  let merged = fuse([primary], 5);
  const evidence = [];
  let extraCalls = [];
  let finalExtras = [];
  let clarify = false;
  if (judge?.scores) {
    const intents = classify(input.goal, judge.scores, mode);
    clarify = intents[0] === 'clarify';
    const used = new Set([...primaryCalls, judge].filter(Boolean).map(c => c.id));
    const planOptions = call.catalog && call.allowed
      ? { catalog: call.catalog, allowed: call.allowed, hasKey: call.hasKey, exclude: used }
      : undefined;
    const { selected, decisions, backups } = planExtras(mode, input, intents, merged.sources, call.limits, planOptions);
    if (selected.size) {
      const initialList = await Promise.all([...selected].map(id => invoke(id, input.query, signal, input.goal)));
      signal?.throwIfAborted();
      const initialById = new Map(initialList.map(r => [r.id, r]));
      extraCalls = [...initialList];
      const finalByDecision = new Map();
      const plannedDecisions = decisions.filter(d => d.provider && !d.skip);
      for (const d of plannedDecisions) finalByDecision.set(d, initialById.get(d.provider));

      if (call.fallback === true) {
        const tried = new Set([...selected, ...used]);
        const recovered = [];
        for (const d of plannedDecisions) {
          const initialResult = initialById.get(d.provider);
          if (!isFailoverStatus(initialResult.status)) continue;
          const { final, attempts } = await runDecisionFailover(
            d,
            initialResult,
            backups.get(d.intent) ?? [],
            tried,
            recovered,
            input.query,
            input.goal,
            invoke,
            signal,
          );
          extraCalls.push(...attempts);
          finalByDecision.set(d, final);
          if (final.id !== d.provider && ['ok', 'partial', 'empty'].includes(final.status)) {
            const winner = call.catalog?.[final.id];
            if (!winner || winner.capabilities.includes(d.intent)) {
              d.provider = final.id;
              if (winner) {
                d.price = winner.price;
                d.medianMs = winner.medianMs;
              }
            }
          }
        }
      }

      const seenFinal = new Set();
      finalExtras = [];
      for (const res of finalByDecision.values()) {
        if (!seenFinal.has(res)) {
          seenFinal.add(res);
          finalExtras.push(res);
        }
      }
      merged = fuse([...finalExtras, primary], mode === 'deep' ? 10 : 5);
    }
    for (const decision of decisions) {
      const after = finalExtras.length ? gap(decision.intent, input, merged.sources) : decision.before;
      evidence.push({ ...decision, after });
    }
  }
  const calls = [...primaryCalls, judge, ...extraCalls].filter(Boolean).map(({ id, status, cost }) => ({ id, status, cost }));
  const resolved = [primary, judge, ...finalExtras].filter(Boolean);
  const degraded = resolved.some(c => c.status !== 'ok' && c.status !== 'empty');
  const status = clarify ? 'clarify' : degraded ? (merged.sources.length ? 'partial' : 'failed') : merged.sources.length ? 'ok' : 'empty';
  const group = { status, calls, evidence, ...merged };
  if (primaryWarnings.length) group.warnings = primaryWarnings;
  return group;
}

export async function route(request, call, signal) {
  const { mode, goals } = validate(request);
  const groups = await Promise.all(goals.map(async goal => {
    signal?.throwIfAborted();
    try {
      return await oneGoal(mode, goal, call, signal);
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      return { status: 'failed', calls: [], evidence: [], sources: [], unique: 0 };
    }
  }));
  const estimatedMicroUSD = groups.reduce((sum, g) => g.calls.reduce((n, c) => n + c.cost, sum), 0);
  return { mode, estimatedMicroUSD, groups };
}
