const entry = (url, title, snippet) => ({ url, title, snippet });

export default Object.freeze({
  id: 'context7',
  role: 'specialist',
  core: true,
  intent: 'docs',
  capabilities: Object.freeze(['docs']),
  key: 'CONTEXT7_API_KEY',
  price: 5000,
  medianMs: 4150,
  method: 'GET',
  url: 'https://context7.com/api/v3/search',
  auth: Object.freeze({ type: 'bearer' }),
  headers: Object.freeze({}),
  params: q => ({ type: 'json', query: q }),
  read: d => [...d.codeSnippets, ...d.infoSnippets]
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 5)
    .map(s => entry(s.codeId || s.pageId, s.codeTitle || s.breadcrumb || s.pageTitle, s.codeDescription || s.content)),
});
