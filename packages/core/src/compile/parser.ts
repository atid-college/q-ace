import type { SnapshotEntry } from './snapshot.js';

/**
 * Deterministic step parser: recognizes common phrasing (English and Hebrew) without any LLM.
 * Anything it does not recognize, or cannot resolve to exactly one element, goes to the LLM.
 */
export type ParsedStep =
  | { kind: 'goto'; url: string }
  | { kind: 'click'; name: string }
  | { kind: 'fill'; name: string; value: string };

export type ParsedExpect =
  | { kind: 'text-visible' | 'text-hidden'; text: string }
  | { kind: 'url-contains'; value: string };

const clean = (s: string) => s.trim().replace(/[.。]+$/, '').replace(/\s+/g, ' ');

const GOTO = [
  /^(?:navigate to|go to|open)\s+(?:the url\s+)?["']?((?:https?:\/\/|\/)\S*?)["']?$/i,
  /^(?:נווט אל|עבור אל|פתח את)\s+["']?((?:https?:\/\/|\/)\S*?)["']?$/,
];
const CLICK = [
  /^(?:click|press|tap)(?: on)?(?: the)?\s+"([^"]+)"(?:\s+(?:button|link|tab|checkbox|menu item|option))?$/i,
  /^(?:לחץ|הקש|לחצו)(?: על)?\s+(?:כפתור\s+|קישור\s+)?"([^"]+)"$/,
];
const FILL = [
  /^(?:enter|type|fill(?: in)?|input)\s+"([^"]*)"\s+(?:in|into)(?: the)?\s+(?:"([^"]+)"|(.+?))(?:\s+(?:field|input|box|textbox))?$/i,
  /^(?:הזן|הקלד|מלא)\s+"([^"]*)"\s+(?:בשדה|לשדה|אל שדה)\s+"?([^"]+?)"?$/,
];

export function parseStep(raw: string): ParsedStep | undefined {
  const text = clean(raw);
  for (const re of GOTO) {
    const m = re.exec(text);
    if (m) return { kind: 'goto', url: m[1]! };
  }
  for (const re of CLICK) {
    const m = re.exec(text);
    if (m) return { kind: 'click', name: m[1]! };
  }
  for (const re of FILL) {
    const m = re.exec(text);
    if (m) {
      const name = m[2] ?? m[3];
      if (name) return { kind: 'fill', name: clean(name), value: m[1]! };
    }
  }
  return undefined;
}

const VISIBLE = [
  /^(?:.*?\s)?"([^"]+)"\s+(?:is|are)\s+(?:displayed|visible|shown)$/i,
  /^(?:.*?\s)?"([^"]+)"\s+(?:מוצג|מוצגת|מופיע|מופיעה|נראה|נראית)$/,
];
const HIDDEN = [
  /^(?:.*?\s)?"([^"]+)"\s+(?:is|are)\s+(?:not|no longer)\s+(?:displayed|visible|shown)(?:\s+.*)?$/i,
  /^(?:.*?\s)?"([^"]+)"\s+(?:לא|אינו|אינה)\s+(?:מוצג|מוצגת|מופיע|מופיעה|נראה|נראית)(?:\s+.*)?$/,
];
const URL_CONTAINS = /^(?:the\s+)?(?:page\s+)?url\s+(?:contains|includes)\s+"?([^"\s]+)"?$/i;

export function parseExpect(raw: string): ParsedExpect | undefined {
  const text = clean(raw);
  // Negative forms first: "X is not visible" must never be read as "X is visible".
  for (const re of HIDDEN) {
    const m = re.exec(text);
    if (m) return { kind: 'text-hidden', text: m[1]! };
  }
  for (const re of VISIBLE) {
    const m = re.exec(text);
    if (m) return { kind: 'text-visible', text: m[1]! };
  }
  const u = URL_CONTAINS.exec(text);
  if (u) return { kind: 'url-contains', value: u[1]! };
  return undefined;
}

/** A step that is worded as a check (`The text "X" is displayed`) does nothing in the browser: it is an expected result. */
export const isCheckStep = (step: string) => parseStep(step) === undefined && parseExpect(step) !== undefined;

/** Whether a step's wording is one the deterministic parser handles (it may still fall back to the LLM). */
export const looksDeterministic = (step: string) => parseStep(step) !== undefined;

const CLICKABLE = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option', 'treeitem', 'menuitemcheckbox', 'menuitemradio']);
const FIELDS = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** Finds the single snapshot element a name refers to, or undefined when it is missing or ambiguous. */
export function matchByName(
  entries: Iterable<SnapshotEntry>,
  roles: 'clickable' | 'field',
  name: string,
): SnapshotEntry | undefined {
  const allowed = roles === 'clickable' ? CLICKABLE : FIELDS;
  const wanted = norm(name);
  const pool = [...entries].filter((e) => allowed.has(e.role) && e.name);
  const exact = pool.filter((e) => norm(e.name!) === wanted);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const loose = pool.filter((e) => norm(e.name!).includes(wanted));
  return loose.length === 1 ? loose[0] : undefined;
}

/** A field plus the other texts that can name it: placeholder, aria-label, label text. */
export interface FieldTexts {
  entry: SnapshotEntry;
  texts: string[];
}

/**
 * Second chance for `fill` steps: matches the step's field name against placeholder / aria-label / label text.
 * Same rule as `matchByName`: exactly one field qualifies (exact match first, then substring), else undefined.
 */
export function matchByFieldTexts(fields: FieldTexts[], name: string): SnapshotEntry | undefined {
  const wanted = norm(name);
  if (!wanted) return undefined;
  const exact = fields.filter((f) => f.texts.some((t) => norm(t) === wanted));
  if (exact.length === 1) return exact[0]!.entry;
  if (exact.length > 1) return undefined;
  const loose = fields.filter((f) => f.texts.some((t) => norm(t).includes(wanted)));
  return loose.length === 1 ? loose[0]!.entry : undefined;
}

export const isFieldRole = (role: string) => FIELDS.has(role);
