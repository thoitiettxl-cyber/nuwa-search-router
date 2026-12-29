import { register } from '../index.js';
import { registry } from '../providers.js';
import captures from './recordings.json' with { type: 'json' };

export const { rows, questions } = captures;
const byGoal = new Map(rows.map(row => [row.goal, row]));
const byQuery = new Map(rows.map(row => [row.query, row]));

// No network fallback. In particular, the CLI recordings are not raw HTTP responses.
export async function replay(id, text, signal) {
  signal?.throwIfAborted();
  const provider = registry[id];
  if (id === 'jev') {
    const row = byGoal.get(text);
    if (!row) throw new Error('Unrecorded classification');
    const { tokens, scores } = provider.read(row.jev);
    return { id, status: 'ok', cost: Math.ceil(tokens * 42 / 1000), scores };
  }
  const row = byQuery.get(text);
  if (!row || (id !== 'parallel' && provider.intent !== row.route)) throw new Error('Unrecorded search');
  const data = id === 'parallel' ? row.parallel : row.specialist;
  const hits = data.cli ?? provider.read(data);
  return { id, status: 'ok', cost: provider.price, hits };
}

export default function recordedExtension(pi) {
  register(pi, replay);
}
