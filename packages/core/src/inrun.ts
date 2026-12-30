import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { HealFinding } from './compile/heal.js';
import type { QAceConfig } from './config.js';
import { parseMarker } from './hash.js';
import type { ElementTarget } from './compile/locator.js';
import { HEAL_ANNOTATION, LLM_HEAL_MARK } from './runtime/index.js';

/**
 * In-run healing, the reviewing side. During a run the generated code (see `withFallbacks` in `@q-ace-dev/cli/runtime`) may use a stored
 * fallback locator when the primary one fails; the use is an annotation on the test. After the run those annotations are turned into
 * suggestions in `.q-ace/heal/inrun.json`; `q-ace heal --apply` or the UI approve them (the fallback becomes the primary locator of
 * the step in the lock file). Only passed tests count, and assertions are never part of a suggestion.
 */
export const INRUN_FILE = join('.q-ace', 'heal', 'inrun.json');

/** One use of a fallback locator, as read from a test's annotations. */
export interface InRunEvent {
  /** Full Playwright title of the test. */
  title: string;
  /** Generated spec file (absolute, or relative to the project). */
  file?: string | undefined;
  /** `<step hash>:<index of the action in the lock entry>` */
  ref: string;
  /** Index into the action's stored fallbacks; -1 when an LLM found the element. */
  used: number;
  /** LLM healing: the element found, the primary locator it replaces (as JSON), and the model. */
  target?: ElementTarget | undefined;
  from?: string | undefined;
  model?: string | undefined;
}

export interface StoredItem {
  hash: string;
  index: number;
  used: number;
  testId: string;
  tests: string[];
  suite?: string;
  stepTitle?: string;
  stepIndex?: number;
  seenAt: string;
  rejected?: boolean;
  target?: ElementTarget;
  from?: string;
  model?: string;
}

export interface Store {
  items: StoredItem[];
}

/** Parses the `q-ace-healed` annotations of a test (other annotations are ignored). */
export function healEventsOf(title: string, file: string | undefined, annotations: Array<{ type?: string; description?: string }> | undefined): InRunEvent[] {
  const out: InRunEvent[] = [];
  for (const a of annotations ?? []) {
    if (a.type !== HEAL_ANNOTATION || !a.description) continue;
    try {
      const d = JSON.parse(a.description) as { ref?: unknown; used?: unknown; target?: ElementTarget; from?: string; model?: string };
      if (typeof d.ref !== 'string' || typeof d.used !== 'number') continue;
      out.push({ title, file, ref: d.ref, used: d.used, ...(d.target ? { target: d.target, from: d.from, model: d.model } : {}) });
    } catch {
      /* not ours */
    }
  }
  return out;
}

interface JsonSuite {
  specs?: Array<{ title: string; file?: string; tests?: Array<{ status?: string; annotations?: Array<{ type?: string; description?: string }>; results?: Array<{ errors?: Array<{ message?: string }> }> }> }>;
  suites?: JsonSuite[];
}

/** True when a test failed only because LLM healing is set to fail it: its assertions held, so the fix can be trusted. */
export const failedOnlyByHealing = (errors: Array<{ message?: string }> | undefined): boolean => !!errors?.length && errors.every((e) => e.message?.includes(LLM_HEAL_MARK));

/** Events of the tests that PASSED in a Playwright JSON report (a test that went on to fail is not trusted). */
export function inRunEventsFromReport(report: unknown): InRunEvent[] {
  const out: InRunEvent[] = [];
  const visit = (s: JsonSuite) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        if (t.status === 'expected' || t.status === 'flaky' || failedOnlyByHealing(t.results?.at(-1)?.errors)) out.push(...healEventsOf(spec.title, spec.file, t.annotations));
      }
    }
    for (const c of s.suites ?? []) visit(c);
  };
  for (const s of (report as { suites?: JsonSuite[] }).suites ?? []) visit(s);
  return out;
}

/** Number of fallback uses per test title in a JSON report, for the history. */
export function healedCountsFromReport(report: unknown): Map<string, number> {
  const m = new Map<string, number>();
  const visit = (s: JsonSuite) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const n = healEventsOf(spec.title, spec.file, t.annotations).length;
        if (n > 0) m.set(spec.title, (m.get(spec.title) ?? 0) + n);
      }
    }
    for (const c of s.suites ?? []) visit(c);
  };
  for (const s of (report as { suites?: JsonSuite[] }).suites ?? []) visit(s);
  return m;
}

export function readStore(cwd: string): Store {
  try {
    const data = JSON.parse(readFileSync(join(cwd, INRUN_FILE), 'utf8')) as Store;
    return Array.isArray(data.items) ? data : { items: [] };
  } catch {
    return { items: [] };
  }
}

function writeStore(cwd: string, store: Store): void {
  const file = join(cwd, INRUN_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(store, null, 2) + '\n', 'utf8');
}

/** Where a step lives in the generated code: its marker line, the title on the next line, and the YAML named in the header. */
function locateInSpec(cwd: string, config: QAceConfig, file: string | undefined, hash: string) {
  if (!file) return undefined;
  const abs = isAbsolute(file) ? file : existsSync(join(cwd, config.outDir, file)) ? join(cwd, config.outDir, file) : join(cwd, file);
  const candidates = [abs, abs.replace(/\.spec\.ts$/, '.flows.ts')];
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    const lines = readFileSync(f, 'utf8').split(/\r?\n/);
    const i = lines.findIndex((l) => parseMarker(l)?.hash === hash);
    if (i < 0) continue;
    const marker = parseMarker(lines[i]!)!;
    const title = /test\.step\('((?:[^'\\]|\\.)*)'/.exec(lines[i + 1] ?? '')?.[1]?.replace(/\\(.)/g, '$1');
    const header = /^\/\/ Generated by Q-Ace from (.+?)\. Edit the YAML/m.exec(lines.join('\n'));
    return { marker, title, suite: header?.[1] };
  }
  return undefined;
}

/** Remembers new fallback uses (merged with what is already pending). Never throws: it must not break a run. */
export function recordInRunEvents(cwd: string, config: QAceConfig, events: InRunEvent[]): number {
  if (events.length === 0) return 0;
  try {
    const store = readStore(cwd);
    let added = 0;
    for (const e of events) {
      const [hash, idx] = e.ref.split(':');
      const index = Number(idx);
      if (!hash || !Number.isInteger(index)) continue;
      const existing = store.items.find((x) => x.hash === hash && x.index === index);
      const testId = e.title.split(' ')[0] ?? e.title;
      if (existing) {
        if (!existing.tests.includes(testId)) existing.tests.push(testId);
        existing.seenAt = new Date().toISOString();
        continue;
      }
      const at = locateInSpec(cwd, config, e.file, hash);
      store.items.push({
        hash, index, used: e.used, testId, tests: [testId], seenAt: new Date().toISOString(),
        ...(e.target && e.from ? { target: e.target, from: e.from, ...(e.model ? { model: e.model } : {}) } : {}),
        ...(at?.suite ? { suite: at.suite } : {}),
        ...(at?.title ? { stepTitle: at.title } : {}),
        ...(at ? { stepIndex: at.marker.stepIndex, testId: at.marker.testId.startsWith('flow:') ? testId : at.marker.testId } : {}),
      });
      added++;
    }
    writeStore(cwd, store);
    return added;
  } catch {
    return 0;
  }
}

/** Forgets applied suggestions and marks rejected ones (matched by test id and step index, as in the UI). */
export function resolveInRun(cwd: string, findings: Array<Pick<HealFinding, 'testId' | 'stepIndex' | 'applied' | 'rejected'>>): void {
  const store = readStore(cwd);
  const hit = (it: StoredItem, f: { testId: string; stepIndex?: number | undefined }) => it.testId === f.testId && it.stepIndex === f.stepIndex;
  store.items = store.items.filter((it) => !findings.some((f) => f.applied && hit(it, f)));
  for (const it of store.items) if (findings.some((f) => f.rejected && hit(it, f))) it.rejected = true;
  writeStore(cwd, store);
}
