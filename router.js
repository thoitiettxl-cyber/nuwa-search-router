import { classify, gap, isFailoverStatus, isPrimaryFailoverStatus, planExtras, PRIMARY_AUTH_FAILOVER_STATUSES } from './evidence.js';

const LIMITS = { fast: 4, smart: 4, deep: 4 };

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

async function runPrimary(primaries, query, call, signal) {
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
    current = await call(id, query, signal);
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

async function runDecisionFailover(decision, initialResult, backupIds, tried, extraBudget, recovered, query, call, signal) {
  const reusable = recovered.find(res => call.catalog?.[res.id]?.capabilities?.includes(decision.intent));
  if (reusable) {
    return { final: reusable, attempts: [] };
  }
  const attempts = [];
  let current = initialResult;
  while (isFailoverStatus(current.status)) {
    const nextId = backupIds.find(id => {
      if (tried.has(id)) return false;
      const price = call.catalog?.[id]?.price ?? 0;
      return price <= extraBudget.remaining;
    });
    if (!nextId) break;
    tried.add(nextId);
    const reserved = call.catalog?.[nextId]?.price ?? 0;
    extraBudget.remaining -= reserved;
    signal?.throwIfAborted();
    current = await call(nextId, query, signal);
    if (typeof current.cost === 'number' && current.cost < reserved) {
      extraBudget.remaining += reserved - current.cost;
    }
    attempts.push(current);
    if (['ok', 'partial', 'empty'].includes(current.status)) {
      recovered.push(current);
      break;
    }
  }
  return { final: current, attempts };
}

async function oneGoal(mode, input, call, signal) {
  const primaries = Array.isArray(call.primaries) && call.primaries.length ? call.primaries : ['parallel'];
  const [{ primary, attempts: primaryCalls, warnings: primaryWarnings }, judge] = await Promise.all([
    runPrimary(primaries, input.query, call, signal),
    mode === 'fast' ? undefined : call('jev', input.goal, signal),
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
    const planOptions = call.catalog && call.allowed
      ? { catalog: call.catalog, allowed: call.allowed, hasKey: call.hasKey }
      : undefined;
    const { selected, decisions, backups } = planExtras(mode, input, intents, merged.sources, call.limits, planOptions);
    if (!['ok', 'partial', 'empty'].includes(primary.status)) {
      selected.clear();
      for (const d of decisions) if (d.provider) d.skip = 'primary_unavailable';
    }
    if (selected.size) {
      const initialList = await Promise.all([...selected].map(id => call(id, input.query, signal)));
      signal?.throwIfAborted();
      const initialById = new Map(initialList.map(r => [r.id, r]));
      extraCalls = [...initialList];
      const finalByDecision = new Map();
      const plannedDecisions = decisions.filter(d => d.provider && !d.skip);
      for (const d of plannedDecisions) finalByDecision.set(d, initialById.get(d.provider));

      if (call.fallback === true) {
        const tried = new Set(selected);
        const plannedCost = [...selected].reduce((sum, id) => sum + (call.catalog?.[id]?.price ?? 0), 0);
        const maxExtra = call.limits?.microUSD ?? Infinity;
        const extraBudget = { remaining: Math.max(0, maxExtra - plannedCost) };
        const recovered = [];
        for (const d of plannedDecisions) {
          const initialResult = initialById.get(d.provider);
          if (!isFailoverStatus(initialResult.status)) continue;
          const { final, attempts } = await runDecisionFailover(
            d,
            initialResult,
            backups.get(d.intent) ?? [],
            tried,
            extraBudget,
            recovered,
            input.query,
            call,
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
  const groups = [];
  // Serialize goals for predictable budget order; overlap independent work inside each goal.
  for (const goal of goals) {
    signal?.throwIfAborted();
    groups.push(await oneGoal(mode, goal, call, signal));
  }
  const estimatedMicroUSD = groups.reduce((sum, g) => g.calls.reduce((n, c) => n + c.cost, sum), 0);
  return { mode, estimatedMicroUSD, groups };
}
