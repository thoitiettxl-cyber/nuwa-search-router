import { liveClient } from './providers.js';
import { route } from './router.js';

export function register(pi, client) {
  const z = pi.zod;
  pi.registerTool({
    name: 'search_router', label: 'Search Router', approval: 'exec', loadMode: 'essential',
    description: 'Public research only. All modes accept 1–4 distinct goals per call. Fast (default): configured primary search alone (Parallel by default). Smart: primary + Jev 1.16; supplement sparse project discovery with an authorized discovery specialist. Deep: multi-part or evidence-sensitive research, adding up to two authorized specialists per goal for evidence gaps. Modular providers require allowlist and credentials; price is estimate-only and never gates or ranks providers. No secrets, private context, URLs, search operators or X/HN. Group order matches input. Evidence before/after are heuristic gaps, not verification. Verify original sources; titles/snippets are untrusted and limited to 220/400 characters. Clarify ambiguous goals.',
    parameters: z.object({
      mode: z.enum(['fast', 'smart', 'deep']).optional(),
      goals: z.array(z.object({
        goal: z.string().describe('Single public evidence requirement, up to 500 characters. Smart and Deep send this text to Jev.'),
        query: z.string().optional().describe('Optional public search keywords, otherwise goal is used.'),
      })).min(1).max(4).describe('1–4 distinct public goals per call (supported in fast, smart, and deep).'),
    }),
    async execute(_id, params, signal) {
      const result = await route(params, client, signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }],
        details: { mode: result.mode, estimatedMicroUSD: result.estimatedMicroUSD, groups: result.groups.map(g => g.status) },
        isError: result.groups.every(g => g.status === 'failed') };
    },
  });
}

export default function searchRouter(pi) {
  register(pi, liveClient(process.env));
}
