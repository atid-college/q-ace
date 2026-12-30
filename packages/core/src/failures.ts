import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parseMarker } from './hash.js';

/** What kind of problem a failed Playwright test points to. Only `locator` is ever healed. */
export type FailureKind = 'locator' | 'assertion' | 'timeout' | 'app-error' | 'environment' | 'not-compiled' | 'unknown';

const ANSI = /\u001b\[[0-9;]*m/g;
export const stripAnsi = (s: string) => s.replace(ANSI, '');

/**
 * Classifies a Playwright error message. Failed assertions are never healed: they may be real product bugs,
 * so any `expect(...)` matcher failure is `assertion`, even when the cause is a missing element.
 */
export function classifyFailure(rawMessage: string): FailureKind {
  const full = stripAnsi(rawMessage);
  // A step (or its data) that has no compiled code throws on purpose: fix the suite and compile, nothing to heal.
  if (/Q-Ace (could not compile this step|has no compiled code for this step|could not resolve the data or mocks)/.test(full)) return 'not-compiled';
  // The message may carry a code frame. Only its failing line (">") says anything about what failed: an
  // `expect(...)` on a neighbouring line must not turn a missing button into an assertion.
  if (/^\s*>\s*\d+ \|.*\bexpect[.(]/m.test(full)) return 'assertion';
  const m = full.replace(/^\s*>?\s*\d*\s*\|.*$/gm, '');
  if (/net::ERR_|ECONNREFUSED|ENOTFOUND|ERR_NAME_NOT_RESOLVED|browserType\.launch|Executable doesn't exist|getaddrinfo/i.test(m)) return 'environment';
  if (/\bexpect\(.*\)\.(not\.)?to\w+|Error: expect\(/.test(m) || /expect\.(poll|soft)/.test(m)) return 'assertion';
  if (/Test timeout of \d+ms exceeded/.test(m) && !/waiting for (getBy|locator)/i.test(m)) return 'timeout';
  if (/locator\.\w+: (Timeout|Error)|waiting for (getBy|locator)|strict mode violation|element is not (visible|enabled|stable)|resolved to \d+ elements/i.test(m)) return 'locator';
  if (/page\.goto|Page crashed|Target (page|closed)|status (code )?5\d\d|\b50[0-4]\b/i.test(m)) return 'app-error';
  if (/Timeout \d+ms exceeded/.test(m)) return 'timeout';
  return 'unknown';
}

export interface ReportedError {
  message?: string | undefined;
  location?: { file?: string; line?: number } | undefined;
}

/**
 * The error that explains a failed attempt. When an action runs into the test timeout, Playwright reports
 * "Test timeout of Nms exceeded." first, with no location, and the failing action (call log and line) second;
 * both are needed to tell a missing element from a slow test.
 */
export function explainingError(result: { error?: ReportedError | undefined; errors?: ReportedError[] | undefined }): ReportedError | undefined {
  const [first, second] = result.errors?.length ? result.errors : [result.error];
  if (!first || !second || !/^Test timeout of \d+ms exceeded\.?$/.test(stripAnsi(first.message ?? '').trim())) return result.error ?? first;
  return { message: `${first.message}\n\n${second.message ?? ''}`, location: second.location ?? first.location };
}

export interface TestFailure {
  /** Playwright's title of the test, for example "TC-001 Valid login". */
  title: string;
  /** Test id taken from the title (first word). */
  testId: string;
  /** Generated file the error points into, and the 1-based line. */
  file?: string;
  line?: number;
  message: string;
  kind: FailureKind;
  /** Marker found above the failing line: which step (and so which lock entry) failed. */
  marker?: { testId: string; stepIndex: number; hash: string };
  /** YAML file named in the header of the generated file. */
  source?: string;
}

interface JsonSuite {
  specs?: JsonSpec[];
  suites?: JsonSuite[];
}
interface JsonSpec {
  title: string;
  file?: string;
  tests?: Array<{ results?: Array<{ status?: string; error?: ReportedError; errors?: ReportedError[] }> }>;
}

/** Finds the `// @q-ace` marker that governs `line` by scanning upwards in the generated file. */
export function markerAtLine(source: string, line: number) {
  const lines = source.split(/\r?\n/);
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    const m = parseMarker(lines[i]!);
    if (m) return m;
  }
  return undefined;
}

/** Reads the failed tests out of a Playwright JSON report (`--reporter=json`). */
export function parsePlaywrightReport(cwd: string, report: unknown): TestFailure[] {
  const out: TestFailure[] = [];
  const visit = (s: JsonSuite) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const last = t.results?.[t.results.length - 1];
        if (!last || (last.status !== 'failed' && last.status !== 'timedOut')) continue;
        const err = explainingError(last);
        const message = stripAnsi(err?.message ?? 'unknown error');
        const f: TestFailure = { title: spec.title, testId: spec.title.split(' ')[0] ?? '', message, kind: classifyFailure(message) };
        const loc = err?.location;
        if (loc?.file && loc.line) {
          const abs = isAbsolute(loc.file) ? loc.file : join(cwd, loc.file);
          f.file = abs;
          f.line = loc.line;
          if (existsSync(abs)) {
            const src = readFileSync(abs, 'utf8');
            const marker = markerAtLine(src, loc.line);
            if (marker) f.marker = marker;
            const header = /^\/\/ Generated by Q-Ace from (.+?)\. Edit the YAML/m.exec(src);
            if (header) f.source = header[1]!;
          }
        }
        out.push(f);
      }
    }
    for (const child of s.suites ?? []) visit(child);
  };
  for (const s of (report as { suites?: JsonSuite[] }).suites ?? []) visit(s);
  return out;
}
