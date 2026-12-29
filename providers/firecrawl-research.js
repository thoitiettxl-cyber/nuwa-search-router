const entry = (url, title, snippet) => ({ url, title, snippet });
const paperSites = {
  arxiv: 'arxiv.org/abs/',
  pmid: 'pubmed.ncbi.nlm.nih.gov/',
  pmcid: 'pmc.ncbi.nlm.nih.gov/articles/',
  doi: 'doi.org/',
};

function paperLink(p) {
  const [kind, ...id] = p.primaryId.split(':');
  if (Object.hasOwn(paperSites, kind) && id.join(':')) return 'https://' + paperSites[kind] + id.join(':');
  for (const [type, path] of Object.entries(paperSites)) {
    const value = p.ids?.[type]?.[0];
    if (value) return 'https://' + path + value;
  }
  return p.url;
}

export default Object.freeze({
  id: 'firecrawl-research',
  role: 'specialist',
  core: true,
  intent: 'papers',
  capabilities: Object.freeze(['papers']),
  key: 'FIRECRAWL_API_KEY',
  price: 0,
  medianMs: 1681,
  method: 'GET',
  url: 'https://api.firecrawl.dev/v2/search/research/papers',
  auth: Object.freeze({ type: 'bearer' }),
  headers: Object.freeze({}),
  params: q => ({ query: q, k: '5' }),
  read: d => d.results.map(p => entry(paperLink(p), p.title, p.abstract)),
});
