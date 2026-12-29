export const INTENT_PRIORITY = Object.freeze([
  'papers',
  'issues',
  'docs',
  'literal',
  'news',
  'discovery',
]);

export const VALID_CAPABILITIES = Object.freeze(
  new Set(['general', 'announcement', ...INTENT_PRIORITY]),
);

export const JEV_QUESTIONS = Object.freeze({
  clarify: Object.freeze({
    type: 'noul',
    instructions: 'Does a name in the request have multiple plausible referents that would lead to different answers, with too little context to identify the intended one?',
  }),
  multiple: Object.freeze({
    type: 'noul',
    instructions: 'Does the user ask for distinct kinds of source material as separate deliverables? Multiple constraints on a single answer do not count.',
  }),
  papers: Object.freeze({
    type: 'noul',
    instructions: 'Does the requested evidence consist of scientific studies? A scientific topic by itself is insufficient.',
  }),
  issues: Object.freeze({
    type: 'noul',
    instructions: 'Does the user want a record from software development history, such as a bug report or code review?',
  }),
  docs: Object.freeze({
    type: 'noul',
    instructions: 'Does the user want the reference documentation for a software interface? Mentioning an API as the subject of a change is not enough.',
  }),
  literal: Object.freeze({
    type: 'noul',
    instructions: 'Does the user need an exact text match rather than merely information about the named subject?',
  }),
  news: Object.freeze({
    type: 'noul',
    instructions: 'Does the user want recent reporting on events? A version number alone is not news.',
  }),
  discovery: Object.freeze({
    type: 'noul',
    instructions: 'Is the goal to discover candidates by describing the desired concept? This includes finding alternatives, not ordinary factual explanations.',
  }),
});
