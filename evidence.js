import { registry, specialists } from './providers.js';

const cutoff = 0.70;
const priorities = [...new Set(specialists.map(id => registry[id].intent))];
const release = /\b(?:announcement|press release|news release|newsroom)\b|thông cáo|thông báo ra mắt|bản tin.{0,60}công bố/iu;
const current = /\b(?:today|latest|breaking|yesterday|past \d+ (?:hours|days))\b|hôm nay|mới nhất|vừa qua/iu;

// Jev's news score means *recent reporting*. A request for a publisher's
// announcement, including an older release, is a separate retrieval intent.
export function classify(goal, scores, mode) {
  if (!scores) return ['general'];
  if (scores.clarify >= cutoff) return ['clarify'];
  const intents = priorities.filter(k => scores[k] >= cutoff);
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
        if (/^(?:docs?|developer|reference)\./i.test(hostname) || /\/(docs?|reference|api|manual|library)(?:\/|$)/i.test(pathname)) return null;
        break;
      case 'papers':
        if (/^(?:[\w-]+\.)*(?:arxiv\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|openreview\.net|acm\.org|ieeexplore\.ieee\.org|neurips\.cc|openaccess\.thecvf\.com)$/.test(hostname) && pathname !== '/') return null;
        break;
      case 'issues': {
        const record = /\/(issues|pull|merge_requests)\/(\d+)(?:\/|$)/.exec(pathname);
        const number = /#(\d+)\b/.exec(goal)?.[1];
        if (repoHost.test(hostname) && record && (!number || number === record[2]) &&
            (!/\bpull request\b|\bmerge request\b/i.test(goal) || record[1] !== 'issues')) return null;
        break;
      }
      case 'announcement':
        if (/\/(?:press(?:-releases?)?|news(?:room|-release)?|announcements?|blog|thong-cao)(?:[./-]|$)/i.test(pathname) || /^(?:news|blog|press)\./i.test(hostname) || release.test(s.title)) return null;
        break;
    }
  }
  return intent === 'discovery' ? 'fewer_than_two_repositories' : 'no_' + intent + '_candidate';
}

const modes = {
  smart: { microUSD: 4000, medianMs: 1000 },
  deep: { microUSD: 10000, medianMs: 5000 },
};

export function planExtras(mode, input, intents, sources, limits = {}) {
  const policy = modes[mode];
  let budget = Math.min(policy.microUSD, limits.microUSD ?? Infinity);
  const maxMedian = Math.min(policy.medianMs, limits.ms ?? Infinity);
  const selected = new Set();
  const decisions = intents.map(intent => {
    const before = gap(intent, input, sources);
    const decision = { intent, before };
    if (!before || intent === 'clarify' || intent === 'general') return decision;
    if (mode === 'smart' && intent !== 'discovery') return { ...decision, skip: 'deep_only' };
    const candidates = specialists.filter(id => registry[id].capabilities.includes(intent));
    if (!candidates.length) return { ...decision, skip: 'unsupported' };
    const affordable = candidates.filter(id => registry[id].price <= budget || selected.has(id));
    if (!affordable.length) return { ...decision, skip: 'price_limit' };
    const provider = affordable.filter(id => registry[id].medianMs <= maxMedian)
      .sort((a, b) => registry[a].price - registry[b].price || registry[a].medianMs - registry[b].medianMs)[0];
    if (!provider) return { ...decision, skip: 'latency_limit' };
    const { price, medianMs } = registry[provider];
    if (!selected.has(provider)) budget -= price;
    selected.add(provider);
    return { ...decision, provider, price, medianMs };
  });
  return { selected, decisions };
}
