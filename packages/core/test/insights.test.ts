import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fingerprint, errorSignature } from '../src/fingerprint.js';
import { openHistory, type ResultRow, type RunRow } from '../src/history.js';
import { buildInsights, clusterFailures, detectFlaky, enrichWithLlm, renderInsights, stabilityGrade } from '../src/insights.js';
import { toResultInput } from '../src/record.js';

const row = (runId: number, testKey: string, status: ResultRow['status'], extra: Partial<ResultRow> = {}): ResultRow => ({
  runId,
  runAt: `2026-01-0${runId}T00:00:00Z`,
  testKey,
  testId: testKey.split(' ')[0]!,
  status,
  retries: 0,
  durationMs: 1000,
  ...extra,
});

describe('fingerprint', () => {
  it('ignores timings, counters and call logs', () => {
    const a = 'Error: expect(locator).toBeVisible() failed\n\nLocator: getByText(\'Welcome\')\nTimeout: 5000ms\n\nCall log:\n  - waiting 1234';
    const b = 'Error: expect(locator).toBeVisible() failed\n\nLocator: getByText(\'Welcome\')\nTimeout: 7500ms\n\nCall log:\n  - waiting 9999';
    expect(fingerprint('assertion', a)).toBe(fingerprint('assertion', b));
    expect(fingerprint('assertion', a)).not.toBe(fingerprint('assertion', a.replace('Welcome', 'Goodbye')));
    expect(errorSignature(a)).not.toContain('Call log');
  });
});

describe('flaky detection', () => {
  it('flags tests that passed on a retry', () => {
    const rows = [row(1, 'T-1 a', 'passed'), row(2, 'T-1 a', 'flaky', { retries: 1 })];
    const f = detectFlaky(rows);
    expect(f).toHaveLength(1);
    expect(f[0]!.reasons).toContain('retry');
  });

  it('flags mixed results on the same code but not after the code changed', () => {
    const same = [row(1, 'T-2 b', 'passed', { codeHash: 'x' }), row(2, 'T-2 b', 'failed', { codeHash: 'x' }), row(3, 'T-2 b', 'passed', { codeHash: 'x' })];
    expect(detectFlaky(same)[0]).toMatchObject({ reasons: ['mixed'], flips: 2 });
    const changed = [row(1, 'T-2 b', 'failed', { codeHash: 'old' }), row(2, 'T-2 b', 'passed', { codeHash: 'new' }), row(3, 'T-2 b', 'passed', { codeHash: 'new' })];
    expect(detectFlaky(changed)).toHaveLength(0);
  });

  it('does not call a consistently failing test flaky', () => {
    expect(detectFlaky([row(1, 'T-3 c', 'failed'), row(2, 'T-3 c', 'failed')])).toHaveLength(0);
  });

  it('grades stability', () => {
    expect(stabilityGrade(20, 20)).toBe('A');
    expect(stabilityGrade(18, 20)).toBe('C');
    expect(stabilityGrade(10, 20)).toBe('F');
  });
});

describe('clusters and insights', () => {
  const msg = (n: number) => `Error: expect(locator).toHaveText() failed\nExpected: "Hi"\nReceived: "Bye"\nTimeout: ${n}ms`;
  const failing = (runId: number, key: string, n: number) =>
    row(runId, key, 'failed', { errorKind: 'assertion', errorMessage: msg(n), fingerprint: fingerprint('assertion', msg(n)) });

  it('groups equal failures and guesses a category', () => {
    const c = clusterFailures([failing(2, 'A-1 x', 5000), failing(2, 'A-2 y', 6000)]);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ count: 2, category: 'product-bug' });
    expect(c[0]!.tests).toEqual(['A-1 x', 'A-2 y']);
  });

  it('reports new failures, fixes and a Hebrew report', () => {
    const runs: RunRow[] = [
      { id: 2, startedAt: '2026-01-02', durationMs: 1, source: 'reporter', total: 2, passed: 1, failed: 1, flaky: 0, skipped: 0 },
      { id: 1, startedAt: '2026-01-01', durationMs: 1, source: 'reporter', total: 2, passed: 1, failed: 1, flaky: 0, skipped: 0 },
    ];
    const rows = [row(1, 'A-1 x', 'passed'), row(1, 'A-2 y', 'failed'), failing(2, 'A-1 x', 5000), row(2, 'A-2 y', 'passed')];
    const i = buildInsights(runs, rows, { lang: 'he' });
    expect(i.newFailures).toEqual(['A-1 x']);
    expect(i.fixed).toEqual(['A-2 y']);
    expect(renderInsights(i)).toContain('אשכולות כשלונות');
    expect(renderInsights({ ...i, lang: 'en' })).toContain('Failure clusters');
  });

  it('sends one representative per cluster to the LLM with secrets hidden', async () => {
    const runs: RunRow[] = [{ id: 1, startedAt: 's', durationMs: 1, source: 'r', total: 2, passed: 0, failed: 2, flaky: 0, skipped: 0 }];
    const m = (k: string) => `Error: expect(locator).toBeVisible() failed\nLocator: getByText('hunter2 ${k}')`;
    const mk = (key: string, k: string) => row(1, key, 'failed', { errorKind: 'assertion', errorMessage: m(k), fingerprint: fingerprint('assertion', m(k)) });
    const insights = buildInsights(runs, [mk('B-1 a', 'one'), mk('B-2 b', 'two')]);
    expect(insights.clusters).toHaveLength(2);
    let seen = '';
    await enrichWithLlm(
      insights,
      {
        id: 'fake',
        async complete(req) {
          seen = req.user;
          const fp = insights.clusters[0]!.fingerprint;
          return { text: JSON.stringify({ clusters: [{ fingerprint: fp, category: 'test-bug', cause: 'c', recommendation: 'r' }] }), model: 'fake', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } };
        },
      },
      { PASSWORD: 'hunter2' },
    );
    expect(seen).not.toContain('hunter2');
    expect(seen).toContain('${PASSWORD}');
    expect(insights.clusters[0]).toMatchObject({ category: 'test-bug', cause: 'c' });
    expect(insights.llm?.model).toBe('fake');
  });

  it('matches verdicts by a numeric id even as a string, accepts a bare array, and keeps the reply when nothing matches', async () => {
    const runs: RunRow[] = [{ id: 1, startedAt: 's', durationMs: 1, source: 'r', total: 2, passed: 0, failed: 2, flaky: 0, skipped: 0 }];
    const mk = (key: string, msg: string) => row(1, key, 'failed', { errorKind: 'assertion', errorMessage: msg, fingerprint: fingerprint('assertion', msg) });
    const fresh = () => buildInsights(runs, [mk('C-1 a', 'first problem'), mk('C-2 b', 'second problem')]);
    const reply = (text: string) => ({ id: 'fake', complete: async () => ({ text, model: 'fake', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } }) });

    const a = fresh();
    await enrichWithLlm(a, reply(JSON.stringify([{ id: '2', cause: 'second cause' }, { id: '1', cause: 'first cause' }])));
    expect(a.clusters.map((c) => c.cause).sort()).toEqual(['first cause', 'second cause']);
    expect(a.llm?.unmatchedReply).toBeUndefined();

    const b = fresh();
    await enrichWithLlm(b, reply(JSON.stringify({ clusters: [{ cause: 'no key to match on' }] })));
    expect(b.clusters.every((c) => !c.cause)).toBe(true);
    expect(b.llm?.unmatchedReply).toContain('no key to match on');
  });
});

describe('history store', () => {
  const dir = join(resolve(import.meta.dirname, '..', '..', '..'), '.tmp-e2e-history-unit');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('round-trips runs and results and prunes old runs', () => {
    mkdirSync(dir, { recursive: true });
    const store = openHistory(join(dir, 'h.db'), { keep: 2 });
    const t = toResultInput({ title: 'TC-1 Login', outcome: 'unexpected', attempts: [{ status: 'failed', durationMs: 50, error: 'Error: expect(page).toHaveURL(x)\nTimeout 5000ms exceeded' }] }, (f) => f);
    expect(t).toMatchObject({ status: 'failed', testId: 'TC-1', errorKind: 'assertion' });
    for (let n = 0; n < 3; n++) store.addRun({ startedAt: `2026-01-0${n + 1}T00:00:00Z`, durationMs: 100, source: 'test', results: [t] });
    const runs = store.runs(10);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ total: 1, failed: 1 });
    const rows = store.results(10);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.fingerprint).toBe(t.fingerprint);
    store.close();
  });
});
