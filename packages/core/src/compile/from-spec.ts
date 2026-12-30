import { Document, parseDocument, YAMLMap } from 'yaml';
import { envSecrets } from '../analyze.js';
import { extractJson } from '../llm/providers.js';
import type { LLMProvider } from '../llm/types.js';
import { parseSuite, SuiteError } from '../load.js';
import { isCheckStep } from './parser.js';
import { AUTO_TESTS_CEILING, normalizeTestsPerPage, type TestsPerPage } from './discover.js';
import { redactSecrets } from './snapshot.js';
import { techniquePrompt, techniqueTag, type Technique } from './techniques.js';

/**
 * `q-ace from-spec`: drafts a YAML suite from a specification document (Markdown or plain text). The document is split into
 * requirements without an LLM; then there is one LLM call per requirement. Every test is traceable: it is tagged with the id of
 * its requirement, has a comment pointing at it, and the file starts with a coverage list. No browser is opened and no locators
 * are written: steps stay in plain language and `q-ace compile` resolves them against the real application.
 */

/** Largest document accepted, in characters. */
export const MAX_SPEC_CHARS = 400_000;
/** Most requirements sent to the LLM in one run (choose the rest with `only`). */
export const MAX_SPEC_REQUIREMENTS = 60;
/** A longer requirement is sent in several calls. */
const MAX_CHUNK_CHARS = 8000;
const MAX_CONTEXT_CHARS = 1500;
// Every call also gets the whole document, so names and rules stated under another requirement are known. A longer
// document is too expensive to repeat for each requirement: then only the introduction goes along.
const MAX_WHOLE_DOC_CHARS = 40_000;
const MAX_FAILURES_IN_A_ROW = 3;

export interface SpecRequirement {
  /** Id written in the document (REQ-12, FR-2.1, US-3, ...), otherwise a generated REQ-nnn. */
  id: string;
  title: string;
  /** Headings above the requirement, outermost first. */
  path: string[];
  /** 1-based line of the document where the requirement starts. */
  line: number;
  text: string;
  /** Text around it (introduction, parent sections) that helps to understand it but is not tested. */
  context: string;
}

export interface SpecDocument {
  title?: string;
  requirements: SpecRequirement[];
  warnings: string[];
}

interface Line {
  text: string;
  n: number;
  /** Inside a fenced code block: never a heading or a requirement id. */
  code: boolean;
}

interface Section {
  level: number;
  heading: string;
  line: number;
  body: Line[];
}

/** A requirement before it has its final id. */
type Unit = Omit<SpecRequirement, 'id'> & { id?: string };

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const short = (s: string, max = 90) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const plainTitle = (s: string) => short(oneLine(s.replace(/[*_`]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\|/g, ' ')));
const joined = (lines: Line[]) => lines.map((l) => l.text).join('\n').trim();

const LINE_PREFIX = /^\s*(?:[-*+]\s+|\d{1,3}[.)]\s+|\|\s*)?(?:\*\*|__)?/;
const REQ_ID = /^\[?([A-Z]{1,8}-\d+(?:\.\d+)*)\]?(?=$|[\s:.)|\]*_–—-])/;

/** "- **REQ-3**: The user can ..." -> id REQ-3 and the rest of the line. */
function leadingId(text: string): { id: string; rest: string } | undefined {
  const bare = text.replace(LINE_PREFIX, '');
  const m = REQ_ID.exec(bare);
  return m ? { id: m[1]!, rest: bare.slice(m[0].length).replace(/^[\s:.)|\]*_–—-]+/, '') } : undefined;
}

function toLines(source: string): Line[] {
  let fence = '';
  return source
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((text, i) => {
      const mark = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
      const code = fence !== '' || mark !== undefined;
      if (mark && !fence) fence = mark;
      else if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = '';
      return { text, n: i + 1, code };
    });
}

/** Splits a section at lines that start with a requirement id; undefined when there is none. */
function splitByIds(body: Line[], path: string[], context: string): Unit[] | undefined {
  const starts = body.flatMap((l, i) => {
    const found = l.code ? undefined : leadingId(l.text);
    return found ? [{ i, ...found }] : [];
  });
  if (starts.length === 0) return undefined;
  const before = joined(body.slice(0, starts[0]!.i));
  const around = [context, before].filter(Boolean).join('\n');
  return starts.map((s, k) => {
    const lines = body.slice(s.i, starts[k + 1]?.i ?? body.length);
    return { id: s.id, title: plainTitle(s.rest) || s.id, path, line: lines[0]!.n, text: joined(lines), context: around };
  });
}

/** A document without Markdown headings: paragraphs; a short line without a full stop is the heading of what follows. */
function splitPlain(lines: Line[]): { title?: string; units: Unit[] } {
  const byIds = splitByIds(lines, [], '');
  if (byIds) return { units: byIds };
  const blocks: Line[][] = [[]];
  for (const l of lines) {
    if (l.text.trim()) blocks[blocks.length - 1]!.push(l);
    else if (blocks[blocks.length - 1]!.length) blocks.push([]);
  }
  const filled = blocks.filter((b) => b.length > 0);
  const isHeading = (b: Line[]) => b.length === 1 && b[0]!.text.trim().length <= 80 && !/[.!?,;]$/.test(b[0]!.text.trim()) && !/^\s*[-*+\d]/.test(b[0]!.text);
  let title: string | undefined;
  if (filled.length > 1 && isHeading(filled[0]!)) title = plainTitle(filled.shift()![0]!.text);
  const units: Unit[] = [];
  let heading: Line | undefined;
  filled.forEach((b, i) => {
    if (isHeading(b) && i < filled.length - 1) {
      heading = b[0];
      return;
    }
    const name = heading ? plainTitle(heading.text.replace(/:$/, '')) : plainTitle(b[0]!.text);
    units.push({ title: name, path: [], line: (heading ?? b[0]!).n, text: joined(heading ? [heading, ...b] : b), context: '' });
    heading = undefined;
  });
  return { ...(title ? { title } : {}), units };
}

function splitMarkdown(lines: Line[]): { title?: string; units: Unit[] } {
  const preamble: Line[] = [];
  const sections: Section[] = [];
  for (const l of lines) {
    const m = l.code ? null : /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(l.text);
    if (m) sections.push({ level: m[1]!.length, heading: m[2]!, line: l.n, body: [] });
    else (sections[sections.length - 1]?.body ?? preamble).push(l);
  }
  if (sections.length === 0) return splitPlain(lines);

  // A single "#" at the top is the title of the document; its text is background for everything else.
  const top = sections[0]!;
  const titled = top.level === 1 && sections.filter((s) => s.level === 1).length === 1;
  const title = titled ? plainTitle(top.heading) : undefined;
  const rest = titled && sections.length > 1 ? sections.slice(1) : sections;
  const introLines = rest === sections ? preamble : [...preamble, ...top.body];

  const units: Unit[] = [];
  const intro = joined(introLines);
  const introUnits = splitByIds(introLines, [], '');
  if (introUnits) units.push(...introUnits);
  const background = introUnits ? '' : intro.slice(0, MAX_CONTEXT_CHARS);

  const parents: Array<{ level: number; heading: string; text: string }> = [];
  for (let i = 0; i < rest.length; i++) {
    const s = rest[i]!;
    while (parents.length && parents[parents.length - 1]!.level >= s.level) parents.pop();
    const path = parents.map((p) => p.heading);
    const context = [background, ...parents.map((p) => p.text)].filter(Boolean).join('\n').slice(0, MAX_CONTEXT_CHARS);
    const own = leadingId(s.heading);
    const body = [...s.body];
    if (own) {
      // "## REQ-4 Login" owns its subsections ("### Acceptance criteria"), unless they have ids of their own.
      while (rest[i + 1] && rest[i + 1]!.level > s.level && !leadingId(rest[i + 1]!.heading)) {
        const child = rest[++i]!;
        body.push({ text: `${'#'.repeat(child.level)} ${child.heading}`, n: child.line, code: false }, ...child.body);
      }
      const heading = plainTitle(own.rest) || own.id;
      units.push({ id: own.id, title: heading, path, line: s.line, text: [s.heading, joined(body)].filter(Boolean).join('\n'), context });
      parents.push({ level: s.level, heading, text: '' });
      continue;
    }
    const heading = plainTitle(s.heading);
    const text = joined(body);
    const hasChildren = (rest[i + 1]?.level ?? 0) > s.level;
    const byIds = splitByIds(body, [...path, heading], context);
    if (byIds) units.push(...byIds);
    else if (text || !hasChildren) units.push({ title: heading, path, line: s.line, text: [s.heading, text].filter(Boolean).join('\n'), context });
    parents.push({ level: s.level, heading, text: byIds ? '' : text.slice(0, MAX_CONTEXT_CHARS) });
  }
  if (units.length === 0 && intro) units.push({ title: title ?? 'Specification', path: [], line: 1, text: intro, context: '' });
  return { ...(title ? { title } : {}), units };
}

/** Splits a specification into requirements. Deterministic: no LLM, so the user can check the split before spending anything. */
export function splitSpec(source: string): SpecDocument {
  if (source.includes('\u0000')) throw new Error('This does not look like a text file. Save the document as UTF-8 text (.md or .txt).');
  if (source.length > MAX_SPEC_CHARS) throw new Error(`The document is too long (${source.length} characters; the limit is ${MAX_SPEC_CHARS}). Split it into parts.`);
  const { title, units } = splitMarkdown(toLines(source));
  const warnings: string[] = [];

  // The same id twice (a summary table and a detailed section, for example) is one requirement.
  const byId = new Map<string, Unit>();
  const merged: Unit[] = [];
  for (const u of units) {
    const first = u.id ? byId.get(u.id) : undefined;
    if (first) {
      first.text += `\n${u.text}`;
      warnings.push(`${u.id} appears more than once (lines ${first.line} and ${u.line}); the parts were merged.`);
      continue;
    }
    if (u.id) byId.set(u.id, u);
    merged.push(u);
  }
  let n = 0;
  const fresh = () => {
    let id: string;
    do id = `REQ-${String(++n).padStart(3, '0')}`;
    while (byId.has(id));
    return id;
  };
  const requirements = merged.map((u) => ({ ...u, id: u.id ?? fresh() }));
  if (requirements.length === 0) throw new Error('No requirement was found in the document: it is empty.');
  return { ...(title ? { title } : {}), requirements, warnings };
}

export interface FromSpecOptions {
  /** The specification: Markdown or plain text. */
  text: string;
  /** File name, used in comments (default: "the specification"). */
  source?: string;
  provider: LLMProvider;
  suiteName?: string;
  /** Written as the suite's `baseURL` (default `${BASE_URL}`). */
  baseURL?: string;
  /** Extra suite tags, added after `from-spec`. */
  tags?: string[];
  /** Only these requirement ids (default: all, up to 60). */
  only?: string[];
  /** Most tests per requirement (1 to 30), or `auto` (default): the model decides, up to 12. */
  testsPerRequirement?: TestsPerPage;
  /** Test design techniques to apply to each requirement. */
  techniques?: Technique[] | undefined;
  /** The user's own instructions to the LLM about what to test (secrets are masked). */
  instructions?: string | undefined;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, next?: SpecRequirement) => void;
}

export interface RequirementCoverage {
  id: string;
  title: string;
  line: number;
  /** False when it was not sent to the LLM (not chosen, or over the limit). */
  generated: boolean;
  /** Ids of the tests derived from it. */
  tests: string[];
  /** What the document leaves open, as reported by the model. */
  unclear: string[];
  error?: string;
}

export interface FromSpecResult {
  yaml: string;
  suiteName: string;
  tests: number;
  requirements: RequirementCoverage[];
  warnings: string[];
}

interface SpecTest {
  title: string;
  priority: 'low' | 'medium' | 'high' | 'critical';
  /** What the model said; becomes a tag only if it was asked for. */
  technique?: string;
  steps: Array<string | { step: string; expect: string | string[] } | { expect: string | string[] }>;
}

const specSystem = (testsPerRequirement: TestsPerPage, techniques?: Technique[], instructions?: string) => `You write functional UI test cases from one requirement of a specification document. Reply with JSON only:
{"tests":[{"title":"...","priority":"low|medium|high|critical","steps":[{"step":"...","expect":["..."]}]}],"unclear":["..."]}
Rules:
- Test only what is under "Requirement". "Background" and "Whole document" are context, not something to test: other requirements get their own tests. Do use them for everything this requirement needs but does not repeat, such as names of fields and buttons, values, messages, paths and preconditions.
- ${testsPerRequirement === 'auto' ? `Decide how many tests the requirement deserves from its complexity, at most ${AUTO_TESTS_CEILING}` : `Write at most ${testsPerRequirement} test(s)`}. This is a limit, not a target: cover the main flow first, then the error and boundary cases the requirement itself states, and never pad with near-duplicates. Text that is not a testable requirement (introduction, glossary, background) gets no tests.
- Every test runs on its own in a fresh browser: nothing is left from another test. Put every precondition that the background or the requirement needs (signing in, adding items, opening the right page by using the application) in the steps, before what is tested.
- A step is one thing the user does in the browser: navigate, click, type, select, check, press a key or reload. A check is never a step: never write "Verify ...", "Look at ..." or "Wait for ...", put what must be seen in "expect" of the step after which it must hold.
- Before each step, work out which page the user is on after the previous one, from what the document says each action opens. When the next element is on another page, first add the step that goes there (for example clicking the link back). When an error can empty a form, fill every field again before submitting.
- Every test has at least one expected result. One check each, with the exact value from the document, never a placeholder such as <amount>. Write the check of a visible text in an English document as: The text "..." is displayed
- Use only actions done inside the page. Resizing the window and changing browser or device settings are not possible: report such a part in "unclear".
- Each test has 2 to 12 steps. The first step is "Navigate to <path>", written in English exactly like that; use "Navigate to /" when no path is given.
- Other steps are plain instructions a person could follow, with visible names and typed values in quotes, such as: Click "Save"  or  Type "Dana" in "Name". Use the names of buttons, links and fields exactly as the document gives them; never guess one. Never write CSS selectors, XPath or element ids.
- Never invent an expected result, message, text or value that the document does not give. When something needed to verify the behaviour is missing from the whole document or ambiguous, leave that expectation out and say what is missing in "unclear".
- Never invent credentials: use placeholders such as \${TEST_USER} and \${PASSWORD}. You do not see the value behind a placeholder, so never write a step that changes it (other letter case, part of it, extra characters): type a made-up wrong value instead, or report it in "unclear".
- An expected result must be something a script can read on the page: a text, whether an element is shown, enabled or checked, the value of a field, or the address. How something looks (hidden characters of a password, colours, layout) cannot be checked: leave it out.
- Do not add delete, payment or other destructive actions unless the requirement is about them.
- Write titles, steps and "unclear" in the language of the requirement, and keep quoted interface texts exactly as written.${techniques?.length || instructions?.trim() ? `${techniquePrompt(techniques, instructions)}\nInput values for a technique may be your own (derived from the limits and rules in the document); expected results must still come from the document.` : ''}`;

/** Cuts a long requirement at paragraph or line borders. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_CHUNK_CHARS) {
    const window = rest.slice(0, MAX_CHUNK_CHARS);
    const cut = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n')].find((i) => i > MAX_CHUNK_CHARS / 2) ?? MAX_CHUNK_CHARS;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** A step that only checks something. "Check <a box>" and a "Confirm" button are actions, so those words count only with "that". */
const CHECK_STEP = /^(?:(?:verify|assert|ensure|observe|validate|make sure)(?:\s+that)?|(?:check|confirm)\s+that)\s+/i;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());

function readReply(reply: string): { tests: SpecTest[]; unclear: string[] } {
  const data = extractJson(reply) as { tests?: unknown; unclear?: unknown };
  const tests: SpecTest[] = [];
  for (const raw of Array.isArray(data.tests) ? data.tests : []) {
    const t = (raw ?? {}) as { title?: unknown; priority?: unknown; technique?: unknown; steps?: unknown };
    const steps: SpecTest['steps'] = [];
    for (const item of Array.isArray(t.steps) ? t.steps : []) {
      const s = (typeof item === 'string' ? { step: item } : (item ?? {})) as { step?: unknown; expect?: unknown };
      const step = typeof s.step === 'string' ? oneLine(s.step) : '';
      const found = strings(s.expect);
      const expect = found.length === 1 ? found[0]! : found;
      // A model may still write a check as a step, which cannot be compiled: it becomes an expected result of the step before.
      const previous = steps[steps.length - 1];
      if (previous !== undefined && (CHECK_STEP.test(step) || isCheckStep(step))) {
        const before = typeof previous === 'string' ? { step: previous } : previous;
        const checks = [...strings('expect' in before ? before.expect : []), ...(found.length ? found : [step.replace(CHECK_STEP, '')])];
        steps[steps.length - 1] = { ...before, expect: checks.length === 1 ? checks[0]! : checks };
        continue;
      }
      if (step) steps.push(found.length ? { step, expect } : step);
      else if (found.length) steps.push({ expect });
    }
    if (typeof t.title !== 'string' || !t.title.trim() || steps.length === 0) continue;
    const first = steps[0]!;
    const opening = typeof first === 'string' ? first : 'step' in first ? first.step : '';
    if (!/^(navigate|go to|visit|נווט|עבור אל|גלוש)/i.test(opening)) steps.unshift('Navigate to /');
    const priority = ['low', 'medium', 'high', 'critical'].includes(String(t.priority)) ? (t.priority as SpecTest['priority']) : 'medium';
    tests.push({ title: oneLine(t.title), priority, ...(typeof t.technique === 'string' ? { technique: t.technique } : {}), steps });
  }
  return { tests, unclear: strings(data.unclear).map((x) => short(oneLine(x), 200)).slice(0, 8) };
}

/** Sets the name, address and tags of a drafted suite, keeping its comments (so changing them does not need a new generation). */
export function retargetSpecSuite(yaml: string, meta: { suiteName?: string; baseURL?: string; tags?: string[] }): string {
  const doc = parseDocument(yaml);
  if (doc.errors.length) throw new Error(doc.errors[0]!.message);
  if (meta.suiteName?.trim()) doc.set('suite', meta.suiteName.trim());
  doc.set('baseURL', meta.baseURL?.trim() || '${BASE_URL}');
  doc.set('tags', doc.createNode(['from-spec', ...(meta.tags ?? []).filter((x) => x !== 'from-spec')]));
  return doc.toString({ lineWidth: 0 });
}

/** Drafts a suite from a specification. Returns YAML; nothing is written to disk. */
export async function fromSpec(opts: FromSpecOptions): Promise<FromSpecResult> {
  const doc = splitSpec(opts.text);
  const warnings = [...doc.warnings];
  const wanted = opts.only?.map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (wanted) {
    const unknown = wanted.filter((x) => !doc.requirements.some((r) => r.id.toUpperCase() === x));
    if (unknown.length) throw new Error(`No such requirement: ${unknown.join(', ')}. The document has: ${doc.requirements.map((r) => r.id).join(', ')}.`);
  }
  const chosen = doc.requirements.filter((r) => !wanted || wanted.includes(r.id.toUpperCase()));
  if (chosen.length === 0) throw new Error('No requirement was chosen.');
  const targets = chosen.slice(0, MAX_SPEC_REQUIREMENTS);
  if (chosen.length > targets.length) warnings.push(`Only the first ${targets.length} of ${chosen.length} requirements were generated; choose the others in another run.`);

  const testsPerRequirement = normalizeTestsPerPage(opts.testsPerRequirement);
  const cap = testsPerRequirement === 'auto' ? AUTO_TESTS_CEILING : testsPerRequirement;
  const secrets = envSecrets();
  const wholeFits = opts.text.length <= MAX_WHOLE_DOC_CHARS;
  if (!wholeFits) warnings.push('The document is long, so each requirement was read with the introduction only. Details stated under other requirements may be reported as unclear.');
  // In the system prompt: it is the same for every call, so a provider can cache it.
  const system =
    specSystem(testsPerRequirement, opts.techniques, opts.instructions && redactSecrets(opts.instructions, secrets)) +
    (wholeFits ? `\n\nWhole document:\n<document>\n${redactSecrets(opts.text, secrets)}\n</document>` : '');
  const coverage = new Map<string, RequirementCoverage>(doc.requirements.map((r) => [r.id, { id: r.id, title: r.title, line: r.line, generated: false, tests: [], unclear: [] }]));
  const tests: Array<SpecTest & { id: string; requirement: SpecRequirement }> = [];
  const checkCancelled = () => {
    if (opts.signal?.aborted) throw new Error('cancelled');
  };

  let failures = 0;
  for (const [index, r] of targets.entries()) {
    checkCancelled();
    opts.onProgress?.(index, targets.length, r);
    const entry = coverage.get(r.id)!;
    entry.generated = true;
    const found: SpecTest[] = [];
    try {
      for (const part of chunks(r.text)) {
        checkCancelled();
        if (found.length >= cap) break;
        const user = [doc.title ? `Document: ${doc.title}` : '', r.path.length ? `Section: ${r.path.join(' > ')}` : '', r.context ? `Background:\n${r.context}` : '', `Requirement ${r.id}:\n${part}`].filter(Boolean).join('\n\n');
        const res = await opts.provider.complete({ system, user: redactSecrets(user, secrets), jsonMode: true, maxTokens: Math.max(2000, cap * 600), cacheSystem: true });
        const reply = readReply(res.text);
        found.push(...reply.tests);
        entry.unclear.push(...reply.unclear.filter((x) => !entry.unclear.includes(x)));
      }
      failures = 0;
    } catch (e) {
      checkCancelled();
      entry.error = (e as Error).message.split('\n')[0]!;
      warnings.push(`${r.id}: the LLM call failed (${entry.error}).`);
      if (++failures >= MAX_FAILURES_IN_A_ROW) throw new Error(`Stopped after ${failures} failed LLM calls in a row: ${entry.error}`);
    }
    for (const t of found.slice(0, cap)) {
      const id = `SPEC-${String(tests.length + 1).padStart(3, '0')}`;
      tests.push({ ...t, id, requirement: r });
      entry.tests.push(id);
      if (!t.steps.some((s) => typeof s !== 'string' && s.expect !== undefined)) warnings.push(`${id} (${r.id}): no expected result, so it only checks that the steps can be done.`);
    }
  }
  opts.onProgress?.(targets.length, targets.length);

  const requirements = [...coverage.values()];
  if (tests.length === 0) {
    const why = requirements.find((x) => x.error)?.error ?? requirements.flatMap((x) => x.unclear)[0];
    throw new Error(`No test could be written from this document.${why ? ` ${why}` : ''}`);
  }
  const source = opts.source?.trim() || 'the specification';
  const suiteName = opts.suiteName?.trim() || doc.title || source.replace(/\.[^.]+$/, '');
  const yamlDoc = new Document({
    suite: suiteName,
    baseURL: opts.baseURL?.trim() || '${BASE_URL}',
    tags: ['from-spec', ...(opts.tags ?? []).filter((x) => x !== 'from-spec')],
    tests: tests.map((t) => ({ id: t.id, title: t.title, priority: t.priority, tags: [t.requirement.id, 'ai', ...[techniqueTag(t.technique, opts.techniques, opts.instructions) ?? []].flat()], steps: t.steps })),
  });
  const line = (c: RequirementCoverage) => {
    const result = c.tests.length ? c.tests.join(', ') : !c.generated ? 'not generated' : c.error ? 'failed' : 'no tests';
    const open = c.tests.length || !c.unclear.length ? '' : ` (unclear: ${c.unclear.join('; ')})`;
    return ` ${c.id} ${c.title} (line ${c.line}): ${result}${open}`;
  };
  yamlDoc.commentBefore = [
    ` Drafted by "q-ace from-spec" from ${oneLine(source)}. Review every test before "q-ace compile": a model guesses where a document is vague.`,
    ...(/\.(docx|pdf)$/i.test(source) ? [' Line numbers refer to the text extracted from that file ("q-ace from-spec <file> --text" prints it).'] : []),
    ' Each test is tagged with its requirement, for example: q-ace run --grep "@' + targets[0]!.id + '"',
    ' Coverage:',
    ...requirements.map(line),
  ].join('\n');
  tests.forEach((t, i) => {
    const node = yamlDoc.getIn(['tests', i], true);
    if (!(node instanceof YAMLMap)) return;
    const entry = coverage.get(t.requirement.id)!;
    const open = entry.tests[0] === t.id ? entry.unclear.map((x) => ` Unclear in the specification: ${x}`) : [];
    node.commentBefore = [` Requirement ${t.requirement.id}: ${t.requirement.title} (line ${t.requirement.line})`, ...open].join('\n');
  });
  const yaml = yamlDoc.toString({ lineWidth: 0 });
  try {
    parseSuite(yaml, 'from-spec.yaml');
  } catch (e) {
    warnings.push(`The draft does not pass validation: ${e instanceof SuiteError ? e.issues.map((i) => i.message).join('; ') : (e as Error).message}`);
  }
  return { yaml, suiteName, tests: tests.length, requirements, warnings };
}
