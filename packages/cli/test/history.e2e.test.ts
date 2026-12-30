import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..', '..');
const cli = join(root, 'packages', 'cli', 'dist', 'index.js');
const work = join(root, '.tmp-e2e-history', `run-${process.pid}`);

const q = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, CI: '' } });

describe('q-ace run records history, q-ace analyze reads it', () => {
  beforeAll(() => {
    mkdirSync(join(work, 'tests', 'generated'), { recursive: true });
    writeFileSync(join(work, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', retries: 1, reporter: [['list']] });\n`);
    writeFileSync(
      join(work, 'tests', 'generated', 'a.spec.ts'),
      `import { test, expect } from '@playwright/test';
import { existsSync, writeFileSync } from 'node:fs';
test('T-001 always passes', async () => { expect(1).toBe(1); });
test('T-002 always fails', async () => { expect(1, 'the total').toBe(2); });
test('T-003 flaky', async () => {
  const f = 'flaky.marker';
  if (!existsSync(f)) { writeFileSync(f, '1'); throw new Error('first attempt fails'); }
});
`,
    );
  });
  afterAll(() => rmSync(join(root, '.tmp-e2e-history'), { recursive: true, force: true }));

  it('records the run without a history setup in the user config, and removes its temporary config', () => {
    const res = q('run');
    expect(res.status).not.toBe(0); // T-002 fails
    expect(existsSync(join(work, 'playwright.q-ace.config.ts'))).toBe(false);
    expect(existsSync(join(work, '.q-ace', 'history.db'))).toBe(true);
  }, 120_000);

  it('analyze shows the failure cluster and the flaky test, in English and Hebrew', () => {
    const en = q('analyze', '--no-llm', '--json');
    expect(en.status).toBe(0);
    const i = JSON.parse(en.stdout) as { clusters: Array<{ tests: string[]; category: string }>; flaky: Array<{ testKey: string }>; totals: { tests: number } };
    expect(i.totals.tests).toBe(3);
    expect(i.clusters.map((c) => c.tests).flat()).toEqual(['T-002 always fails']);
    expect(i.flaky.map((f) => f.testKey)).toEqual(['T-003 flaky']);
    const he = q('analyze', '--no-llm', '--lang', 'he');
    expect(he.stdout).toContain('אשכולות כשלונות');
    expect(readFileSync(join(work, '.q-ace', 'analyze', 'latest.md'), 'utf8')).toContain('T-002');
  }, 60_000);
  it('records in-run healing from the reporter: flagged in the history, suggestion stored, test still passed', () => {
    rmSync(join(work, 'tests', 'generated', 'a.spec.ts'));
    writeFileSync(
      join(work, 'tests', 'generated', 'b.spec.ts'),
      `import { test } from '@playwright/test';
test('T-010 healed on a fallback', async () => {
  test.info().annotations.push({ type: 'q-ace-healed', description: JSON.stringify({ ref: 'abcdef012345:0', used: 0 }) });
});
`,
    );
    expect(q('run').status).toBe(0);
    const i = JSON.parse(q('analyze', '--no-llm', '--json').stdout) as { healedInRun: Array<{ testKey: string; times: number }>; totals: { failed: number } };
    expect(i.healedInRun).toEqual([{ testKey: 'T-010 healed on a fallback', times: 1 }]);
    expect(i.totals.failed).toBe(0);
    const stored = JSON.parse(readFileSync(join(work, '.q-ace', 'heal', 'inrun.json'), 'utf8')) as { items: Array<{ hash: string; used: number }> };
    expect(stored.items).toMatchObject([{ hash: 'abcdef012345', used: 0 }]);
  }, 60_000);
});
