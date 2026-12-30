/**
 * Test design techniques the user can ask for, in `from-spec` and in `discover` (with an LLM). A technique is guidance in the
 * prompt; every test says which one produced it and is tagged with it (`@boundary`, ...), so they can be filtered and run.
 */
export const TECHNIQUES = ['positive-negative', 'boundary', 'equivalence', 'edge', 'decision-table', 'state-transition', 'pairwise', 'use-case', 'error-guessing', 'security', 'smoke'] as const;
/** Longest free-text instructions of the user. */
export const MAX_INSTRUCTIONS = 1000;
export type Technique = (typeof TECHNIQUES)[number];

const GUIDE: Record<Technique, { tags: string[]; text: string }> = {
  'positive-negative': {
    tags: ['positive', 'negative'],
    text: 'Positive and negative testing: the successful path with valid input ("positive"), and what happens with invalid, missing or refused input ("negative").',
  },
  boundary: {
    tags: ['boundary'],
    text: 'Boundary value analysis ("boundary"): where there is a limit (a length, a quantity, an amount, a date), test the value on the limit and the values just inside and just outside it.',
  },
  equivalence: {
    tags: ['equivalence'],
    text: 'Equivalence partitioning ("equivalence"): divide each input into classes that should be treated alike (valid, too short, wrong format, ...) and test ONE representative of each class, never two of the same class.',
  },
  edge: {
    tags: ['edge'],
    text: 'Edge cases ("edge"): unusual but possible situations, such as an empty state, special characters or very long text, spaces only, zero, or doing the same action twice.',
  },
  'decision-table': {
    tags: ['decision-table'],
    text: 'Decision table testing ("decision-table"): where several conditions together decide the outcome (logged in, coupon applied, total above a threshold), write one test for each meaningful combination.',
  },
  'state-transition': {
    tags: ['state-transition'],
    text: 'State transition testing ("state-transition"): identify the states something goes through (empty, filled, paid, cancelled) and test the allowed moves between them, and moves that must be impossible.',
  },
  pairwise: {
    tags: ['pairwise'],
    text: 'Pair-wise testing ("pairwise"): where there are several independent choices, combine them so that every pair of values appears in at least one test, with as few tests as possible.',
  },
  'use-case': {
    tags: ['use-case'],
    text: 'Use case testing ("use-case"): complete journeys from start to goal as a real user does them, including the alternative paths (going back, changing a choice midway).',
  },
  'error-guessing': {
    tags: ['error-guessing'],
    text: 'Error guessing ("error-guessing"): the mistakes developers typically make: submitting an empty form, double click on submit, going back after submitting, leading and trailing spaces, upper and lower case.',
  },
  security: {
    tags: ['security'],
    text: 'Basic input and access safety ("security"), for the user\'s own application: markup or SQL-like text typed into a field is shown as plain text or refused, and pages that need a login are not shown without one. Only harmless inputs.',
  },
  smoke: {
    tags: ['smoke'],
    text: 'Smoke testing ("smoke"): a few short tests that the most important functions work at all.',
  },
};

/** Strict reading of user input: a list, or comma-separated text; "all" means every technique. Undefined when a name is unknown. */
export function parseTechniques(value: unknown): Technique[] | undefined {
  const names = (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [undefined]).map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : x));
  if (names.includes('all')) return [...TECHNIQUES];
  const wanted = names.filter((x) => x !== '');
  return wanted.every((x) => (TECHNIQUES as readonly unknown[]).includes(x)) ? [...new Set(wanted as Technique[])] : undefined;
}

/** The part of a system prompt that asks for the chosen techniques and the user's own instructions; empty when there is neither. */
export function techniquePrompt(techniques: Technique[] | undefined, instructions?: string): string {
  const own = instructions?.trim().slice(0, MAX_INSTRUCTIONS);
  if (!techniques?.length && !own) return '';
  const tags = tagsOf(techniques, own);
  return [
    '',
    ...(techniques?.length ? ['Test design techniques the user asked for. Design the tests with them, and spread the tests across all of them:', ...techniques.map((t) => `- ${GUIDE[t].text}`)] : []),
    ...(own ? [`The user's own instructions about what to test and how ("custom"). Follow them as far as the rules above allow:`, `<instructions>${own}</instructions>`] : []),
    `Add to each test "technique": one of ${tags.map((t) => `"${t}"`).join(', ')}.`,
  ].join('\n');
}

const tagsOf = (techniques: Technique[] | undefined, instructions: string | undefined) => [...(techniques ?? []).flatMap((t) => GUIDE[t].tags), ...(instructions?.trim() ? ['custom'] : [])];

/** The tag for what the model said, only if it is one of the chosen techniques (or "custom", when there are instructions). */
export function techniqueTag(value: unknown, techniques: Technique[] | undefined, instructions?: string): string | undefined {
  const tag = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return tagsOf(techniques, instructions).includes(tag) ? tag : undefined;
}
