import { INTENT_PRIORITY } from './intents.js';
import { registry, specialists } from './providers.js';

const cutoff = 0.70;
const release = /\b(?:announcement|press release|news release|newsroom)\b|thông cáo|thông báo ra mắt|bản tin.{0,60}công bố/iu;
const current = /\b(?:today|latest|breaking|yesterday|past \d+ (?:hours|days))\b|hôm nay|mới nhất|vừa qua/iu;

export const FAILOVER_STATUSES = Object.freeze(new Set([
  'http_402',
  'http_429',
  'timeout',
  'transport',
  'provider_error',
  'invalid_response',
]));

export const PRIMARY_AUTH_FAILOVER_STATUSES = Object.freeze(new Set([
  'http_401',
  'http_403',
]));

export function isFailoverStatus(status) {
  return typeof status === 'string' && (FAILOVER_STATUSES.has(status) || /^http_5\d\d$/.test(status));
}

export function isPrimaryFailoverStatus(status) {
  return isFailoverStatus(status) || PRIMARY_AUTH_FAILOVER_STATUSES.has(status) || status === 'missing_key';
}

// Jev's news score means *recent reporting*. A request for a publisher's
// announcement, including an older release, is a separate retrieval intent.
export function classify(goal, scores, mode) {
  if (!scores) return ['general'];
  if (scores.clarify >= cutoff) return ['clarify'];
  const intents = INTENT_PRIORITY.filter(k => scores[k] >= cutoff);
  const positive = goal.split(/(?:\bnot\b|\bexcluding\b|không phải|không cần)/iu, 1)[0];
  if (release.test(positive)) {
    const exact = /exact (?:quote|phrase|wording|text)|verbatim|nguyên văn|chính xác cụm/iu.test(positive);
    if (!(exact && intents.includes('literal'))) {
      const news = intents.indexOf('news');
      if (news !== -1) intents.splice(news, 1);
      intents.unshift(current.test(positive) ? 'news' : 'announcement');
    }
  }
  if (!intents.length) return ['general'];
  return intents.slice(0, mode === 'deep' && scores.multiple >= cutoff ? 2 : 1);
}

const repoHost = /^(?:www\.)?(?:github\.com|gitlab\.com|codeberg\.org|bitbucket\.org)$/i;
const paperHost = /^(?:[\w-]+\.)*(?:arxiv\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|pmc\.ncbi\.nlm\.nih\.gov|openreview\.net|acm\.org|ieeexplore\.ieee\.org|neurips\.cc|openaccess\.thecvf\.com|academic\.oup\.com|link\.springer\.com|sciencedirect\.com|nature\.com|bmj\.com|onlinelibrary\.wiley\.com|aclanthology\.org|thelancet\.com|jamanetwork\.com|nejm\.org|cell\.com|plos\.org|frontiersin\.org|biorxiv\.org|medrxiv\.org|ssrn\.com)$/i;
const docHost = /^(?:(?:docs?|developers?|reference)\.|(?:www\.)?(?:docs\.rs|pkg\.go\.dev|devdocs\.io|man7\.org)$)/i;
const docPath = /\/(?:docs?|reference|api|manual|library|documentation|handbook|guides?)(?:\/|$)/i;
const announcementPath = /\/(?:press(?:-releases?)?|news(?:room|-release)?|announcements?|blog|thong-cao)(?:[./-]|$)|\/(?:decisions|statements)(?:[./]|$)/i;
const govIntHost = /(?:^|\.)(?:gov(?:\.[a-z]{2})?|int)$/i;
const normalize = text => text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

// A shape match identifies a candidate, never proof of the statement, its date
// or authenticity. Only inspect the public goal and the actual returned sources.
export function gap(intent, { goal, query }, sources) {
  if (intent === 'clarify') return 'ambiguous_goal';
  if (!sources.length) return 'no_usable_sources';
  if (intent === 'general') return null;
  if (intent === 'news') return 'freshness_unverified';
  if (intent === 'literal') {
    const phrases = [...(query + ' ' + goal).matchAll(/["“]([^"”]+)["”]/gu)].map(m => normalize(m[1]));
    if (!phrases.length) return 'exact_text_unspecified';
    return sources.some(s => phrases.every(p => normalize(s.title).includes(p) || normalize(s.snippet).includes(p))) ? null : 'quoted_text_unseen';
  }
  const projects = intent === 'discovery' ? new Set() : undefined;
  for (const s of sources) {
    const { hostname, pathname } = new URL(s.url);
    switch (intent) {
      case 'discovery': {
        const repo = /^\/([^/]+\/[^/]+)\/?$/.exec(pathname);
        if (repo && repoHost.test(hostname)) projects.add(hostname.replace(/^www\./, '') + '/' + repo[1].toLowerCase().replace(/\.git$/, ''));
        if (projects.size >= 2) return null;
        break;
      }
      case 'docs':
        if (docHost.test(hostname) || docPath.test(pathname)) return null;
        break;
      case 'papers':
        if (paperHost.test(hostname) && !/^\/+$/.test(pathname)) return null;
        break;
      case 'issues': {
        const record = /\/(issues|pull|merge_requests)\/(\d+)(?:\/|$)/.exec(pathname);
        const number = /#(\d+)\b/.exec(goal)?.[1];
        if (repoHost.test(hostname) && record && (!number || number === record[2]) &&
            (!/\bpull request\b|\bmerge request\b/i.test(goal) || record[1] !== 'issues')) return null;
        break;
      }
      case 'announcement':
        if (announcementPath.test(pathname) || /^(?:news|blog|press)\./i.test(hostname) || (govIntHost.test(hostname) && !/^\/+$/.test(pathname)) || release.test(s.title)) return null;
        break;
    }
  }
  return intent === 'discovery' ? 'fewer_than_two_repositories' : 'no_' + intent + '_candidate';
}

const modes = {
  smart: { microUSD: 4000, medianMs: 1000 },
  deep: { microUSD: 10000, medianMs: 5000 },
};

export function planExtras(mode, input, intents, sources, limits = {}, options = {}) {
  const policy = modes[mode];
  let budget = Math.min(policy.microUSD, limits.microUSD ?? Infinity);
  const maxMedian = Math.min(policy.medianMs, limits.ms ?? Infinity);
  const useCatalog = Boolean(options?.catalog && Array.isArray(options?.allowed));
  const catalog = useCatalog ? options.catalog : registry;
  const pool = useCatalog
    ? options.allowed.filter(id => Object.hasOwn(catalog, id) && catalog[id].role === 'specialist')
    : specialists;
  const allowIndex = new Map(
    (useCatalog ? options.allowed : specialists).map((id, index) => [id, index]),
  );
  const hasKey = typeof options?.hasKey === 'function' ? options.hasKey : null;

  const selected = new Set();
  const backups = new Map();
  const decisions = intents.map(intent => {
    const before = gap(intent, input, sources);
    const decision = { intent, before };
    if (!before || intent === 'clarify' || intent === 'general') return decision;
    if (mode === 'smart' && intent !== 'discovery') return { ...decision, skip: 'deep_only' };
    const candidates = pool.filter(id => catalog[id].capabilities.includes(intent));
    if (!candidates.length) return { ...decision, skip: 'unsupported' };
    const affordable = candidates.filter(id => catalog[id].price <= budget || selected.has(id));
    if (!affordable.length) return { ...decision, skip: 'price_limit' };
    const fastEnough = affordable.filter(id => catalog[id].medianMs <= maxMedian);
    if (!fastEnough.length) return { ...decision, skip: 'latency_limit' };

    const anyKeyed = hasKey ? fastEnough.some(id => hasKey(id)) : false;
    const ranked = [...fastEnough].sort((a, b) => {
      if (anyKeyed) {
        const keyDiff = Number(Boolean(hasKey(b))) - Number(Boolean(hasKey(a)));
        if (keyDiff) return keyDiff;
      }
      return (
        catalog[a].price - catalog[b].price ||
        catalog[a].medianMs - catalog[b].medianMs ||
        (allowIndex.get(a) ?? Infinity) - (allowIndex.get(b) ?? Infinity)
      );
    });

    const provider = ranked[0];
    const { price, medianMs } = catalog[provider];
    if (!selected.has(provider)) budget -= price;
    selected.add(provider);

    const backupIds = ranked.slice(1).filter(id => !hasKey || hasKey(id));
    if (backupIds.length) {
      backups.set(intent, backupIds);
    }

    return { ...decision, provider, price, medianMs };
  });
  return { selected, decisions, backups };
}
