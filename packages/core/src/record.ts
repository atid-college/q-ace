import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { TraceSource } from './artifacts.js';
import { loadConfig, type QAceConfig } from './config.js';
import { classifyFailure, explainingError, stripAnsi } from './failures.js';
import { fingerprint } from './fingerprint.js';
import { healedCountsFromReport } from './inrun.js';
import { historyPath, openHistory, type ResultInput, type ResultStatus, type RunInput } from './history.js';

/** One test as Playwright reports it, whichever way we got it (reporter API or JSON report). */
export interface FinishedTest {
  title: string;
  /** Absolute path, or relative to `baseDir`. */
  file?: string | undefined;
  project?: string | undefined;
  outcome: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  /** Every attempt, in order. */
  attempts: Array<{ status: string; durationMs: number; error?: string | undefined }>;
  /** Fallback locators used during the run (in-run healing). */
  healed?: number | undefined;
}

const hashFile = (file: string | undefined): string | undefined => {
  if (!file || !existsSync(file)) return undefined;
  return createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 12);
};

/** Maps one finished Playwright test to a history row. `resolveFile` turns the reported file into an absolute path. */
export function toResultInput(t: FinishedTest, resolveFile: (f: string) => string): ResultInput {
  const last = t.attempts[t.attempts.length - 1];
  const abs = t.file ? resolveFile(t.file) : undefined;
  let status: ResultStatus;
  if (t.outcome === 'flaky') status = 'flaky';
  else if (t.outcome === 'skipped') status = 'skipped';
  else if (t.outcome === 'expected') status = 'passed';
  else status = last?.status === 'timedOut' ? 'timedOut' : 'failed';
  // Failed attempts carry the error; for a flaky test, it is the first failure that explains the flakiness.
  const failing = status === 'failed' || status === 'timedOut' ? last : t.attempts.find((a) => a.status === 'failed' || a.status === 'timedOut');
  const message = failing?.error ? stripAnsi(failing.error) : undefined;
  const kind = message ? classifyFailure(message) : undefined;
  return {
    testKey: t.title,
    testId: t.title.split(' ')[0] ?? t.title,
    file: abs,
    project: t.project || undefined,
    status,
    retries: Math.max(0, t.attempts.length - 1),
    durationMs: t.attempts.reduce((s, a) => s + a.durationMs, 0),
    errorKind: kind,
    errorMessage: message,
    fingerprint: message && kind ? fingerprint(kind, message) : undefined,
    codeHash: hashFile(abs),
    ...(t.healed ? { healed: t.healed } : {}),
  };
}

interface JsonSuite {
  specs?: Array<{
    title: string;
    file?: string;
    tests?: Array<{
      projectName?: string;
      status?: FinishedTest['outcome'];
      results?: Array<{ status?: string; duration?: number; error?: { message?: string }; errors?: Array<{ message?: string }>; attachments?: Array<{ name?: string; path?: string }> }>;
    }>;
  }>;
  suites?: JsonSuite[];
}

/** Turns a Playwright JSON report (`--reporter=json`) into a history run. */
export function runFromJsonReport(cwd: string, config: QAceConfig, report: unknown, source: string): RunInput {
  const json = report as { suites?: JsonSuite[]; stats?: { startTime?: string; duration?: number } };
  const resolve = (f: string) => {
    if (isAbsolute(f)) return f;
    const underOut = join(cwd, config.outDir, f);
    return existsSync(underOut) ? underOut : join(cwd, f);
  };
  const results: ResultInput[] = [];
  const healed = healedCountsFromReport(report);
  const visit = (s: JsonSuite) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        results.push(
          toResultInput(
            {
              title: spec.title,
              file: spec.file,
              project: t.projectName,
              outcome: t.status ?? 'expected',
              healed: healed.get(spec.title),
              attempts: (t.results ?? []).map((r) => ({ status: r.status ?? 'passed', durationMs: r.duration ?? 0, error: explainingError(r)?.message })),
            },
            resolve,
          ),
        );
      }
    }
    for (const c of s.suites ?? []) visit(c);
  };
  for (const s of json.suites ?? []) visit(s);
  return { startedAt: json.stats?.startTime ?? new Date().toISOString(), durationMs: json.stats?.duration ?? 0, source, results };
}

/** Trace files named in a Playwright JSON report, the newest attempt of each test. */
export function tracesFromJsonReport(report: unknown): TraceSource[] {
  const out: TraceSource[] = [];
  const visit = (s: JsonSuite) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const path = (t.results ?? []).flatMap((r) => r.attachments ?? []).filter((a) => a.name === 'trace' && a.path).pop()?.path;
        if (path) out.push({ testKey: spec.title, project: t.projectName || undefined, path });
      }
    }
    for (const c of s.suites ?? []) visit(c);
  };
  for (const s of (report as { suites?: JsonSuite[] }).suites ?? []) visit(s);
  return out;
}

/** Appends a run to the history database of the project. Never throws: history must not break a test run. */
export function recordRun(cwd: string, run: RunInput, opts: { path?: string; keep?: number } = {}): { runId?: number; error?: string } {
  if (run.results.length === 0) return {};
  try {
    const config = loadConfig(cwd);
    const store = openHistory(historyPath(cwd, opts.path ?? config.history?.path), { keep: opts.keep ?? config.history?.keep ?? 500 });
    try {
      return { runId: store.addRun(run) };
    } finally {
      store.close();
    }
  } catch (e) {
    return { error: (e as Error).message };
  }
}
