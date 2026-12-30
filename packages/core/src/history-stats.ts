import type { ResultRow, ResultStatus, RunRow } from './history.js';
import { detectFlaky } from './insights.js';

/** Numbers behind the charts of the Run history tab. Pure: built from rows the history store returned. */
export interface HistoryStats {
  /** Oldest first. `passRate` is null when every test of the run was skipped. */
  runs: Array<RunRow & { passRate: number | null }>;
  summary: {
    runs: number;
    /** Distinct tests that ran in these runs. */
    tests: number;
    /** Results that were not skipped, over all runs. */
    executions: number;
    failures: number;
    /** Share of executions that passed (retries included), 0-1. */
    passRate: number | null;
    /** Runs with no failed test. */
    greenRuns: number;
    avgDurationMs: number;
    flakyTests: number;
  };
  topFailing: Array<{ testKey: string; failed: number; runs: number }>;
  slowest: Array<{ testKey: string; avgMs: number; maxMs: number; runs: number }>;
  /** Failures by class (locator, assertion, timeout, ...). */
  errorKinds: Array<{ kind: string; count: number }>;
  projects: Array<{ project: string; passed: number; executions: number; avgMs: number }>;
  /** Status of the least stable tests in the newest runs. A cell is null when the test was not part of the run. */
  matrix: { runIds: number[]; tests: Array<{ testKey: string; cells: Array<ResultStatus | null>; failed: number; flaky: number }> };
}

const isFail = (s: ResultStatus) => s === 'failed' || s === 'timedOut';
/** When a test ran in several browsers, the worst result stands for the run. */
const SEVERITY: Record<ResultStatus, number> = { skipped: 0, passed: 1, flaky: 2, timedOut: 3, failed: 4 };
const TOP = 8;
const MATRIX_RUNS = 30;
const MATRIX_TESTS = 15;

const groupBy = <T>(list: T[], key: (x: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const x of list) (m.get(key(x)) ?? m.set(key(x), []).get(key(x))!).push(x);
  return m;
};
const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);

export function buildHistoryStats(runs: RunRow[], rows: ResultRow[]): HistoryStats {
  const chrono = [...runs].sort((a, b) => a.id - b.id);
  const ids = new Set(chrono.map((r) => r.id));
  const mine = rows.filter((r) => ids.has(r.runId));
  const executed = mine.filter((r) => r.status !== 'skipped');
  const failing = executed.filter((r) => isFail(r.status));
  const byTest = [...groupBy(executed, (r) => r.testKey)];

  const topFailing = byTest
    .map(([testKey, l]) => ({ testKey, failed: l.filter((r) => isFail(r.status)).length, runs: l.length }))
    .filter((x) => x.failed > 0)
    .sort((a, b) => b.failed - a.failed || a.testKey.localeCompare(b.testKey))
    .slice(0, TOP);
  const slowest = byTest
    .map(([testKey, l]) => ({ testKey, avgMs: Math.round(sum(l.map((r) => r.durationMs)) / l.length), maxMs: Math.max(...l.map((r) => r.durationMs)), runs: l.length }))
    .sort((a, b) => b.avgMs - a.avgMs || a.testKey.localeCompare(b.testKey))
    .slice(0, TOP);
  const errorKinds = [...groupBy(failing, (r) => r.errorKind ?? 'unknown')]
    .map(([kind, l]) => ({ kind, count: l.length }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
  const projects = [...groupBy(executed.filter((r) => r.project), (r) => r.project!)]
    .map(([project, l]) => ({ project, passed: l.filter((r) => !isFail(r.status)).length, executions: l.length, avgMs: Math.round(sum(l.map((r) => r.durationMs)) / l.length) }))
    .sort((a, b) => a.project.localeCompare(b.project));

  const runIds = chrono.slice(-MATRIX_RUNS).map((r) => r.id);
  const column = new Map(runIds.map((id, i) => [id, i]));
  const matrixTests = [...groupBy(mine.filter((r) => column.has(r.runId)), (r) => r.testKey)]
    .map(([testKey, l]) => {
      const cells: Array<ResultStatus | null> = runIds.map(() => null);
      for (const r of l) {
        const i = column.get(r.runId)!;
        const now = cells[i];
        if (!now || SEVERITY[r.status] > SEVERITY[now]) cells[i] = r.status;
      }
      return { testKey, cells, failed: cells.filter((s) => s && isFail(s)).length, flaky: cells.filter((s) => s === 'flaky').length };
    })
    .filter((t) => t.failed + t.flaky > 0)
    .sort((a, b) => b.failed + b.flaky - (a.failed + a.flaky) || a.testKey.localeCompare(b.testKey))
    .slice(0, MATRIX_TESTS);

  return {
    runs: chrono.map((r) => ({ ...r, passRate: r.total - r.skipped > 0 ? (r.passed + r.flaky) / (r.total - r.skipped) : null })),
    summary: {
      runs: chrono.length,
      tests: byTest.length,
      executions: executed.length,
      failures: failing.length,
      passRate: executed.length ? (executed.length - failing.length) / executed.length : null,
      greenRuns: chrono.filter((r) => r.failed === 0).length,
      avgDurationMs: chrono.length ? Math.round(sum(chrono.map((r) => r.durationMs)) / chrono.length) : 0,
      flakyTests: detectFlaky(mine, { window: chrono.length || 1 }).length,
    },
    topFailing,
    slowest,
    errorKinds,
    projects,
    matrix: { runIds, tests: matrixTests },
  };
}
