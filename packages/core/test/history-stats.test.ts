import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { archiveRun, readRunArtifacts, runArtifactsDir } from '../src/artifacts.js';
import { buildHistoryStats } from '../src/history-stats.js';
import type { ResultRow, ResultStatus, RunRow } from '../src/history.js';

const run = (id: number, passed: number, failed: number, skipped = 0): RunRow => ({ id, startedAt: `2026-01-0${id}T00:00:00.000Z`, durationMs: id * 1000, source: 'reporter', total: passed + failed + skipped, passed, failed, flaky: 0, skipped });
const result = (runId: number, testKey: string, status: ResultStatus, project = 'chromium'): ResultRow => ({ runId, runAt: '', testKey, testId: testKey, project, status, retries: 0, durationMs: 100, ...(status === 'failed' ? { errorKind: 'locator' } : {}) });

describe('buildHistoryStats', () => {
  it('summarizes runs, failing tests and the stability matrix', () => {
    const s = buildHistoryStats(
      [run(2, 1, 1), run(1, 2, 0), run(3, 0, 0, 1)],
      [result(1, 'A', 'passed'), result(1, 'B', 'passed'), result(2, 'A', 'passed'), result(2, 'A', 'failed', 'firefox'), result(3, 'B', 'skipped')],
    );
    expect(s.runs.map((r) => [r.id, r.passRate])).toEqual([[1, 1], [2, 0.5], [3, null]]);
    expect(s.summary).toMatchObject({ runs: 3, tests: 2, executions: 4, failures: 1, passRate: 0.75, greenRuns: 2, avgDurationMs: 2000 });
    expect(s.topFailing).toEqual([{ testKey: 'A', failed: 1, runs: 3 }]);
    expect(s.errorKinds).toEqual([{ kind: 'locator', count: 1 }]);
    expect(s.projects.map((p) => p.project)).toEqual(['chromium', 'firefox']);
    // The worst browser stands for the run; a run without the test is an empty cell.
    expect(s.matrix.tests).toEqual([{ testKey: 'A', cells: ['passed', 'failed', null], failed: 1, flaky: 0 }]);
  });

  it('handles an empty history', () => {
    expect(buildHistoryStats([], []).summary).toMatchObject({ runs: 0, passRate: null, avgDurationMs: 0 });
  });
});

describe('archiveRun', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'q-ace-artifacts-'));
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));
  const reportDir = join(cwd, 'playwright-report');
  mkdirSync(reportDir);
  writeFileSync(join(reportDir, 'index.html'), 'report');
  const trace = join(cwd, 'trace.zip');
  writeFileSync(trace, 'zip');
  const now = () => new Date().toISOString();

  it('copies the report and traces and keeps only the newest runs', () => {
    const startedAt = now();
    writeFileSync(join(reportDir, 'index.html'), 'report');
    for (const runId of [1, 2, 3]) archiveRun(cwd, { runId, startedAt, reportDir, traces: [{ testKey: 'A', path: trace }], keep: 2 });
    expect(readRunArtifacts(cwd, 1, startedAt)).toBeUndefined();
    expect(readRunArtifacts(cwd, 3, startedAt)).toEqual({ startedAt, report: true, traces: [{ testKey: 'A', file: 'traces/1.zip' }] });
    expect(existsSync(join(runArtifactsDir(cwd, 3), 'report', 'index.html'))).toBe(true);
    // Same id, other run (the history database was deleted): not shown.
    expect(readRunArtifacts(cwd, 3, '2000-01-01T00:00:00.000Z')).toBeUndefined();
  });

  it('does not take a report left by an earlier run', () => {
    const startedAt = new Date(Date.now() + 60_000).toISOString();
    archiveRun(cwd, { runId: 4, startedAt, reportDir, traces: [] });
    expect(readRunArtifacts(cwd, 4, startedAt)).toBeUndefined();
  });

  it('removes everything when turned off', () => {
    archiveRun(cwd, { runId: 5, startedAt: now(), reportDir, traces: [], keep: 0 });
    expect(existsSync(runArtifactsDir(cwd, 3))).toBe(false);
    expect(existsSync(runArtifactsDir(cwd, 5))).toBe(false);
  });
});
