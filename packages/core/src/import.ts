import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { Document, YAMLMap } from 'yaml';
import { readTable, type Rows } from './data.js';
import { parseSuite, SuiteError } from './load.js';
import { child, childText, parseXml, type XmlNode } from './xml.js';

/** The columns of a test-case table that Q-Ace understands. */
export const IMPORT_FIELDS = ['id', 'title', 'step', 'data', 'expected', 'priority', 'tags', 'precondition'] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];

/** Common header names (Q-Ace, Xray and TestRail CSV exports), in English and Hebrew. Compared after lower-casing and removing spaces, "_", "-", ":" and ".". */
const ALIASES: Record<ImportField, string[]> = {
  id: ['id', 'testid', 'testcaseid', 'tcid', 'tc', 'caseid', 'issuekey', 'key', 'number', 'no', 'מזהה', 'מספר', 'מס', 'מזההבדיקה', 'מספרבדיקה'],
  title: ['title', 'name', 'testname', 'testcase', 'testtitle', 'summary', 'scenario', 'שם', 'כותרת', 'שםהבדיקה', 'שםבדיקה', 'תרחיש'],
  step: ['step', 'steps', 'stepsstep', 'action', 'actions', 'teststep', 'stepdescription', 'description', 'צעד', 'צעדים', 'פעולה', 'שלב', 'תיאורהצעד', 'תיאורצעד', 'תיאור'],
  data: ['data', 'testdata', 'input', 'inputs', 'stepdata', 'נתונים', 'נתוני', 'קלט'],
  expected: ['expected', 'expectedresult', 'expectedresults', 'stepsexpectedresult', 'expectedoutcome', 'result', 'verification', 'תוצאהצפויה', 'תוצאה', 'תוצאותצפויות', 'ציפייה', 'אימות'],
  priority: ['priority', 'prio', 'severity', 'עדיפות', 'חומרה'],
  tags: ['tags', 'tag', 'labels', 'label', 'type', 'תגיות', 'תגית', 'תוויות', 'סוג'],
  precondition: ['precondition', 'preconditions', 'precond', 'preconds', 'prerequisite', 'prerequisites', 'תנאיםמקדימים', 'תנאימקדים', 'תנאי'],
};

const norm = (s: string) => s.toLowerCase().replace(/[\s_\-:.()]/g, '');

export interface ImportOptions {
  /** Suite name (default: the file name without extension). */
  suiteName?: string;
  /** Column overrides: field -> exact header text, for headers that are not recognized. */
  map?: Partial<Record<ImportField, string>>;
}

export interface ImportResult {
  yaml: string;
  suiteName: string;
  tests: number;
  steps: number;
  /** Header of the column used for each field (undefined: none found). */
  columns: Partial<Record<ImportField, string>>;
  /** All headers of the file, for choosing a different mapping (empty for XML exports). */
  headers: string[];
  /** Where the tests came from: a column table or a TestRail XML export. */
  format: 'table' | 'testrail-xml' | 'qase-json' | 'xray-json';
  warnings: string[];
}

const PRIORITY: Array<[RegExp, 'low' | 'medium' | 'high' | 'critical']> = [
  [/^(critical|blocker|highest|p0|1|קריטי|קריטית|חוסם)$/i, 'critical'],
  [/^(high|major|p1|2|גבוה|גבוהה|עליון)$/i, 'high'],
  [/^(medium|normal|med|p2|3|בינוני|בינונית|רגיל)$/i, 'medium'],
  [/^(low|lowest|minor|trivial|p3|p4|4|5|נמוך|נמוכה)$/i, 'low'],
];

const cellText = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v).replace(/\r\n?/g, '\n').trim();
};

/** "1. Open the page" / "2) Click Save" / "Step 3: ..." -> the text without the numbering. */
const stripNumbering = (s: string) => s.replace(/^\s*(?:step\s*)?\d{1,3}\s*[.):\-]\s+/i, '').trim();

const oneLine = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => stripNumbering(l))
    .filter(Boolean);

const safeId = (raw: string) => raw.trim().replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
const tagOf = (x: string) => x.trim().replace(/^@/, '').replace(/\s+/g, '-');
const normPriority = (p: string) => PRIORITY.find(([re]) => re.test(p.trim()))?.[1];

/** One test while it is being collected, before it is written as YAML. */
interface Draft {
  id: string;
  title: string;
  priority?: 'low' | 'medium' | 'high' | 'critical';
  tags: Set<string>;
  /** Preconditions: written as a comment above the test, not as a step. */
  note?: string;
  steps: Array<{ step?: string; expect: string[] }>;
}

/** Gives every draft a unique, file-safe id; reports what it had to change. */
function makeIds(warnings: string[]) {
  const used = new Set<string>();
  let generated = 0;
  const fresh = () => {
    let id: string;
    do id = `TC-${String(++generated).padStart(3, '0')}`;
    while (used.has(id));
    return id;
  };
  return (rawId: string, where: string): string => {
    let id = safeId(rawId);
    if (!id) {
      id = fresh();
      if (rawId) warnings.push(`${where}: ID "${rawId}" has no letters or digits that can be used in a file name; using ${id}.`);
    } else if (id !== rawId.trim()) warnings.push(`${where}: ID "${rawId}" was changed to "${id}" (only letters, digits, "_", "." and "-" are allowed).`);
    if (used.has(id)) {
      const fixed = `${id}-${used.size + 1}`;
      warnings.push(`${where}: two different tests are both called "${id}"; the second is "${fixed}".`);
      id = fixed;
    }
    used.add(id);
    return id;
  };
}

/** Finds the column for each field: an explicit mapping first, then the common header names. */
export function detectColumns(headers: string[], map: ImportOptions['map'] = {}): Partial<Record<ImportField, string>> {
  const out: Partial<Record<ImportField, string>> = {};
  const used = new Set<string>();
  for (const f of IMPORT_FIELDS) {
    const wanted = map[f];
    if (wanted) {
      const h = headers.find((x) => x === wanted) ?? headers.find((x) => norm(x) === norm(wanted));
      if (h !== undefined) {
        out[f] = h;
        used.add(h);
      }
    }
  }
  for (const f of IMPORT_FIELDS) {
    if (out[f] !== undefined) continue;
    // Earlier aliases are more specific, so they win over later ones.
    const h = ALIASES[f].map((n) => headers.find((x) => !used.has(x) && norm(x) === n)).find((x) => x !== undefined);
    if (h !== undefined) {
      out[f] = h;
      used.add(h);
    }
  }
  return out;
}

/** Writes the drafts as a validated suite. Tests without steps are dropped with a warning. */
function finish(drafts: Draft[], source: string, opts: ImportOptions, warnings: string[], extra: Pick<ImportResult, 'columns' | 'headers' | 'format'>): ImportResult {
  for (const t of drafts) if (t.steps.length === 0) warnings.push(`${t.id}: no steps found; the test was left out.`);
  const valid = drafts.filter((t) => t.steps.length > 0);
  if (valid.length === 0) throw new Error('No test with at least one step was found in the file.');

  const suiteName = opts.suiteName?.trim() || basename(source, extname(source)) || 'Imported';
  const doc = new Document({
    suite: suiteName,
    tests: valid.map((t) => ({
      id: t.id,
      title: t.title,
      ...(t.priority ? { priority: t.priority } : {}),
      ...(t.tags.size ? { tags: [...t.tags] } : {}),
      steps: t.steps.map((s) => {
        const expect = s.expect.length === 0 ? undefined : s.expect.length === 1 ? s.expect[0] : s.expect;
        if (!s.step) return { expect };
        return expect === undefined ? s.step : { step: s.step, expect };
      }),
    })),
  });
  doc.commentBefore = ` Imported from ${basename(source)}. Review the steps, then run "q-ace compile".\n Set baseURL here (or in q-ace.config.json) so that "Navigate to /" knows the site.`;
  valid.forEach((t, i) => {
    if (!t.note) return;
    const node = doc.getIn(['tests', i], true);
    if (node instanceof YAMLMap) node.commentBefore = ` Precondition (not compiled, check it):\n ${t.note.split('\n').join('\n ')}`;
  });
  const yaml = doc.toString({ lineWidth: 0 });
  if (valid.some((t) => t.note)) warnings.push('Preconditions were written as comments above the tests; they are not compiled. Turn them into steps if the test needs them.');

  try {
    parseSuite(yaml, source);
  } catch (e) {
    const issues = e instanceof SuiteError ? e.issues.map((i) => `${i.path ? i.path + ': ' : ''}${i.message}`).join('; ') : (e as Error).message;
    warnings.push(`The generated suite does not pass validation yet: ${issues}`);
  }
  return { yaml, suiteName, tests: valid.length, steps: valid.reduce((a, t) => a + t.steps.length, 0), warnings, ...extra };
}

/**
 * Turns a test-case table (one row per step: ID, Title, Step, Data, Expected, Priority, Tags, Precondition) into a Q-Ace suite.
 * Also reads Xray and TestRail CSV exports. Rows with an empty ID continue the previous test (merged cells in Excel come out like
 * that). An Expected cell becomes the `expect` of its step; an Expected cell on a row with no step becomes a verification-only step;
 * a Data cell is appended to the step text. Nothing is sent to an LLM.
 */
export function importTable(rows: Rows, source: string, opts: ImportOptions = {}): ImportResult {
  const headers = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const columns = detectColumns(headers, opts.map);
  const warnings: string[] = [];
  if (!columns.step && !columns.expected) throw new Error(`No step column found. Headers: ${headers.join(', ') || '(none)'}. Name one "Step" or map it, for example --map step="Action".`);
  if (!columns.id && !columns.title) throw new Error(`No ID or Title column found. Headers: ${headers.join(', ')}. Map one, for example --map id="Test ID".`);
  const get = (r: Record<string, unknown>, f: ImportField) => (columns[f] === undefined ? '' : cellText(r[columns[f]!]));

  const tests: Draft[] = [];
  const byKey = new Map<string, Draft>();
  const nextId = makeIds(warnings);
  let current: Draft | undefined;

  rows.forEach((r, n) => {
    const line = n + 2; // the header is line 1
    const rawId = get(r, 'id');
    const title = get(r, 'title');
    const action = oneLine(stripNumbering(get(r, 'step')));
    const data = oneLine(get(r, 'data'));
    const step = action && data ? `${action} (data: ${data})` : action || (data ? `Use the data: ${data}` : '');
    const expected = get(r, 'expected');
    if (!rawId && !title && !step && !expected) return;

    // Which test does this row belong to?
    const key = columns.id ? rawId : title;
    if (key) {
      const known = byKey.get(key);
      if (known) {
        if (known !== current) warnings.push(`Line ${line}: rows of "${key}" are not next to each other; they were merged into one test.`);
        current = known;
      } else {
        const id = nextId(columns.id ? rawId : '', `Line ${line}`);
        current = { id, title: title || id, tags: new Set(), steps: [] };
        tests.push(current);
        byKey.set(key, current);
      }
    } else if (!current) {
      warnings.push(`Line ${line}: a row before the first test has no ${columns.id ? 'ID' : 'title'}; skipped.`);
      return;
    }
    const t = current!;
    if (title && t.title === t.id && title !== t.id) t.title = title;
    const prio = get(r, 'priority');
    if (prio && !t.priority) {
      const p = normPriority(prio);
      if (p) t.priority = p;
      else warnings.push(`Line ${line}: priority "${prio}" is not recognized (low, medium, high, critical); left out.`);
    }
    for (const tag of get(r, 'tags').split(/[,;\n]+/)) if (tagOf(tag)) t.tags.add(tagOf(tag));
    const pre = get(r, 'precondition');
    if (pre && !t.note) t.note = pre;
    const exp = lines(expected);
    if (step) t.steps.push({ step, expect: exp });
    else if (exp.length) {
      const last = t.steps[t.steps.length - 1];
      if (last && last.step) last.expect.push(...exp);
      else t.steps.push({ expect: exp });
    }
  });
  return finish(tests, source, opts, warnings, { columns, headers, format: 'table' });
}

// ---------- TestRail XML ----------

const stripHtml = (s: string) =>
  s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ');

const plain = (s: string) => stripHtml(s).replace(/\r\n?/g, '\n').trim();

const isTestRailXml = (root: XmlNode) => ['suite', 'sections', 'section', 'cases', 'case'].includes(root.name);

/** Every <case> of a TestRail XML export with the names of the sections it sits in, outermost first. */
function collectCases(node: XmlNode, path: string[], out: Array<{ node: XmlNode; path: string[] }>): void {
  for (const c of node.children) {
    if (c.name === 'case') out.push({ node: c, path });
    else if (c.name === 'section') collectCases(c, [...path, childText(c, 'name')].filter(Boolean), out);
    else if (c.name === 'sections' || c.name === 'cases') collectCases(c, path, out);
  }
}

/**
 * Converts a TestRail XML export (Suite > Sections > Cases, with "steps_separated" or the text template).
 * Section and type names become tags, priority is normalized, preconditions become a comment above the test.
 */
export function importTestRailXml(xml: string, source: string, opts: ImportOptions = {}): ImportResult {
  const root = parseXml(xml);
  if (!isTestRailXml(root)) throw new Error(`This XML is not a TestRail export (root element <${root.name}>). Expected <suite>, <sections> or <cases>.`);
  const found: Array<{ node: XmlNode; path: string[] }> = [];
  if (root.name === 'case') found.push({ node: root, path: [] });
  else collectCases(root, root.name === 'section' ? [childText(root, 'name')].filter(Boolean) : [], found);
  if (found.length === 0) throw new Error('No <case> elements found in the XML.');

  const warnings: string[] = [];
  const nextId = makeIds(warnings);
  const drafts: Draft[] = [];
  const rootName = root.name === 'suite' ? childText(root, 'name') : '';
  for (const { node, path } of found) {
    const raw = childText(node, 'id');
    const rawId = /^\d+$/.test(raw) ? `C${raw}` : raw;
    const title = plain(childText(node, 'title'));
    const where = `Case ${rawId || title || '(no id)'}`;
    const draft: Draft = { id: nextId(rawId, where), title: title || rawId || 'Untitled', tags: new Set(), steps: [] };
    const prio = normPriority(childText(node, 'priority'));
    if (prio) draft.priority = prio;
    else if (childText(node, 'priority')) warnings.push(`${where}: priority "${childText(node, 'priority')}" is not recognized; left out.`);
    for (const p of path) if (tagOf(p)) draft.tags.add(tagOf(p));
    const type = childText(node, 'type');
    if (type && tagOf(type)) draft.tags.add(tagOf(type));

    const custom = child(node, 'custom');
    const customText = (name: string) => (custom ? plain(childText(custom, name)) : '');
    const pre = customText('preconds');
    if (pre) draft.note = pre;
    const separated = custom ? child(custom, 'steps_separated') : undefined;
    if (separated) {
      for (const s of separated.children.filter((c) => c.name === 'step')) {
        const content = oneLine(plain(childText(s, 'content')));
        const expect = lines(plain(childText(s, 'expected')));
        if (content) draft.steps.push({ step: content, expect });
        else if (expect.length) draft.steps.push({ expect });
      }
    } else if (customText('steps') || customText('expected')) {
      for (const l of lines(customText('steps'))) draft.steps.push({ step: oneLine(l), expect: [] });
      const exp = lines(customText('expected'));
      if (exp.length) {
        const last = draft.steps[draft.steps.length - 1];
        if (last) last.expect.push(...exp);
        else draft.steps.push({ expect: exp });
      }
    } else if (customText('mission') || customText('goals')) {
      warnings.push(`${where}: this is an exploratory case (mission/goals); it has no steps and was left out.`);
    }
    if (childText(node, 'references')) warnings.push(`${where}: references "${childText(node, 'references')}" are not imported.`);
    drafts.push(draft);
  }
  const named: ImportOptions = rootName && !opts.suiteName ? { ...opts, suiteName: rootName } : opts;
  return finish(drafts, source, named, [...new Set(warnings)], { columns: {}, headers: [], format: 'testrail-xml' });
}

/** Reads a .csv / .xlsx / .json table file or a TestRail .xml export and converts it. */
export async function importFile(path: string, opts: ImportOptions = {}): Promise<ImportResult> {
  if (extname(path).toLowerCase() === '.xml') return importTestRailXml(readFileSync(path, 'utf8'), path, opts);
  if (extname(path).toLowerCase() === '.json') {
    const data = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (detectJsonFormat(data)) return importJsonTests(data, path, opts);
  }
  const rows = await readTable(path, basename(path));
  return importTable(rows, path, opts);
}

// ---------- Qase and Xray JSON ----------

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : isObj(v) ? str(v.name ?? v.title ?? v.value ?? '') : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Recognizes a Qase project export (`cases`) or an Xray test export (tests with `fields` / `testtype`); undefined for anything else (a plain table). */
export function detectJsonFormat(data: unknown): 'qase-json' | 'xray-json' | undefined {
  const items = Array.isArray(data) ? data : isObj(data) ? (Array.isArray(data.cases) ? data.cases : Array.isArray(data.tests) ? data.tests : []) : [];
  if (isObj(data) && Array.isArray(data.cases)) return 'qase-json';
  const objs = items.filter(isObj);
  if (objs.length === 0) return undefined;
  if (objs.some((o) => isObj(o.fields) || 'testtype' in o || 'xray_test_sets' in o)) return 'xray-json';
  if (objs.some((o) => list(o.steps).some((s) => isObj(s) && ('expected_result' in s || 'action' in s)) && ('title' in o))) return 'qase-json';
  return undefined;
}

/**
 * Converts a Qase JSON export (cases with steps: action / expected_result / data) or an Xray JSON test export (tests with
 * fields.summary and steps: action / data / result). Written from the public documentation, not tested on real exports.
 */
export function importJsonTests(data: unknown, source: string, opts: ImportOptions = {}): ImportResult {
  const format = detectJsonFormat(data);
  if (!format) throw new Error('This JSON is neither a Qase export (a "cases" array) nor an Xray test export (tests with "fields" and "steps").');
  const root = isObj(data) ? data : {};
  const items = (Array.isArray(data) ? data : list(format === 'qase-json' ? root.cases : root.tests)).filter(isObj);
  const suiteTitles = new Map<string, string>();
  for (const s of list(root.suites)) if (isObj(s) && s.id !== undefined) suiteTitles.set(String(s.id), str(s.title ?? s.name));

  const warnings: string[] = [];
  const nextId = makeIds(warnings);
  const drafts: Draft[] = [];
  for (const o of items) {
    const f = isObj(o.fields) ? o.fields : {};
    const rawId = str(o.id ?? o.issuekey ?? o.key ?? f.issuekey ?? o.testKey);
    const idLabel = format === 'qase-json' && /^\d+$/.test(rawId) ? `C${rawId}` : rawId;
    const title = plain(str(o.title ?? f.summary ?? o.summary));
    const where = `Case ${idLabel || title || '(no id)'}`;
    const draft: Draft = { id: nextId(idLabel, where), title: title || idLabel || 'Untitled', tags: new Set(), steps: [] };

    const prioRaw = format === 'qase-json' ? [str(o.priority), str(o.severity)].find((p) => normPriority(p)) ?? '' : str(f.priority ?? o.priority);
    const prio = normPriority(prioRaw.replace(/^(blocker)$/i, 'critical').replace(/^(normal)$/i, 'medium').replace(/^(trivial|minor)$/i, 'low').replace(/^major$/i, 'high'));
    if (prio) draft.priority = prio;
    else if (prioRaw && !/^(undefined|not set|none)$/i.test(prioRaw)) warnings.push(`${where}: priority "${prioRaw}" is not recognized; left out.`);

    const tagValues = [...list(o.tags), ...list(f.labels), ...list(o.labels)].map(str);
    const suiteId = o.suite_id !== undefined ? String(o.suite_id) : '';
    if (suiteId && suiteTitles.get(suiteId)) tagValues.push(suiteTitles.get(suiteId)!);
    if (format === 'qase-json') tagValues.push(str(o.type));
    for (const tag of tagValues) if (tag && !/^(other|undefined|not set)$/i.test(tag) && tagOf(tag)) draft.tags.add(tagOf(tag));

    const pre = plain(str(o.preconditions ?? o.precondition));
    const xrayPre = list(o.xray_preconditions).map((p) => plain(str(isObj(p) ? (p.definition ?? p.condition ?? p.key ?? p.name) : p))).filter(Boolean).join('\n');
    if (pre || xrayPre) draft.note = [pre, xrayPre].filter(Boolean).join('\n');

    for (const raw of list(o.steps)) {
      if (!isObj(raw)) continue;
      const action = oneLine(plain(str(raw.action ?? raw.step)));
      const dataText = oneLine(plain(str(raw.data ?? raw.input)));
      const expect = lines(plain(str(raw.expected_result ?? raw.result ?? raw.expected)));
      if (!action && raw.shared_step_hash !== undefined) {
        warnings.push(`${where}: a shared step was not expanded (it has no text in the export); add it by hand.`);
        continue;
      }
      if (action) draft.steps.push({ step: dataText ? `${action} (data: ${dataText})` : action, expect });
      else if (expect.length) draft.steps.push({ expect });
    }
    if (draft.steps.length === 0) {
      warnings.push(`${where}: it has no steps${format === 'xray-json' && /cucumber|generic/i.test(str(o.testtype)) ? ` (test type ${str(o.testtype)})` : ''}; it was left out.`);
      continue;
    }
    if (plain(str(o.postconditions))) warnings.push(`${where}: postconditions are not imported.`);
    if (list(o.attachments).length || list(o.links).length) warnings.push(`${where}: attachments and links are not imported.`);
    drafts.push(draft);
  }
  if (drafts.length === 0) throw new Error('No test with steps found in the JSON.');
  const name = str(root.title ?? root.project ?? root.name);
  const named: ImportOptions = name && !opts.suiteName ? { ...opts, suiteName: name } : opts;
  return finish(drafts, source, named, [...new Set(warnings)], { columns: {}, headers: [], format });
}
