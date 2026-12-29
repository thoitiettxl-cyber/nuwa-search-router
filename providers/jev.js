import { JEV_QUESTIONS } from '../intents.js';

export const MODEL = 'jev-1.16.0';

export default Object.freeze({
  id: 'jev',
  role: 'classifier',
  core: true,
  capabilities: Object.freeze([]),
  key: 'TYPESAFE_API_KEY',
  price: Math.ceil(65536 * 42 / 1000),
  timeoutMs: 4000,
  method: 'POST',
  url: 'https://api.typesafe.ai/v1/systemone',
  auth: Object.freeze({ type: 'bearer' }),
  headers: Object.freeze({}),
  body: goal => ({ model: MODEL, state: { public_search_goal: goal }, questions: JEV_QUESTIONS }),
  read(d) {
    const tokens = d.usage.input_tokens;
    if (d.model !== MODEL || !Number.isInteger(tokens) || tokens <= 0 || tokens > 65536) {
      throw new TypeError('Invalid Jev usage');
    }
    const scores = {};
    for (const key of Object.keys(JEV_QUESTIONS)) {
      const answer = d.answers[key];
      if (answer?.type !== 'noul' || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
        throw new TypeError('Invalid score');
      }
      scores[key] = answer.noul;
    }
    return { scores, tokens };
  },
});
