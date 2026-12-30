import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyPatches, compileProject, pendingInRun } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import { historyPath, openHistory } from '../src/history.js';
import { INRUN_FILE, resolveInRun } from '../src/inrun.js';

// The button is "Login" with a test id; later it is renamed to "Enter" (the test id stays, so it is a stored fallback).
let variant: 'a' | 'renamed' | 'renamed-assert' = 'a';
const page = () => {
  const label = variant === 'a' ? 'Login' : 'Enter';
  const welcome = variant === 'renamed-assert' ? 'Hello' : 'Welcome';
  return `<!doctype html><title>Demo</title><h1>Sign in</h1>
<form id="f"><label>Email <input name="email" type="email"></label><button type="submit" data-testid="submit">${label}</button></form>
<p id="w" hidden>${welcome}, dana</p>
<script>document.getElementById('f').addEventListener('submit',(e)=>{e.preventDefault();document.getElementById('w').hidden=false;});</script>`;
};

const SUITE = `suite: InRun
baseURL: \${BASE_URL}
tests:
  - id: R-001
    title: Login shows greeting
    steps:
      - Navigate to /login
      - Enter "dana@example.com" in the email field
      - step: Click "Login"
        expect: The text "Welcome" is displayed
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-inrun', `run-${process.pid}`);
const specPath = join(work, 'tests', 'generated', 'inrun.spec.ts');
let server: Server;
const quick = { Q_ACE_HEAL_PRIMARY_MS: '1500', Q_ACE_HEAL_FALLBACK_MS: '2000' };

beforeAll(async () => {
  server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'inrun.yaml'), SUITE);
  writeFileSync(join(work, 'q-ace.config.json'), JSON.stringify({ inRunHeal: true }));
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', use: { actionTimeout: 3000 } });\n");
  const report = await compileProject({ cwd: work, config: loadConfig(work) });
  expect(report.failed).toBe(0);
}, 120_000);

afterAll(() => {
  server.close();
  rmSync(join(work, '..'), { recursive: true, force: true }); // the .tmp-e2e-* parent too
});

describe('in-run healing', () => {
  it('generates code that goes through withFallbacks, never around an assertion', () => {
    const code = readFileSync(specPath, 'utf8');
    expect(code).toMatch(/import \{[^}]*withFallbacks[^}]*\} from '@q-ace-dev\/cli\/runtime';/);
    expect(code).toMatch(/await withFallbacks\(page\.getByRole\('button', \{ name: 'Login', exact: true \}\), \[page\.getByTestId\('submit'\), page\.getByText\('Login', \{ exact: true \}\)\], '[0-9a-f]+:0'\)\.click\(\);/);
    expect(code).toMatch(/await expect\(page\.getByText\('Welcome'\)/);
    expect(code).not.toMatch(/withFallbacks\([^\n]*expect|expect\([^\n]*withFallbacks/);
  });

  it('passes untouched and records nothing while the primary locator works', async () => {
    variant = 'a';
    const r = await runAndCollectFailures(work, [], { env: quick });
    expect(r.passed).toBe(true);
    expect(existsSync(join(work, INRUN_FILE))).toBe(false);
  }, 120_000);

  it('keeps the test green on a fallback locator, records it, and the suggestion can be applied', async () => {
    variant = 'renamed';
    const r = await runAndCollectFailures(work, [], { env: quick, record: 'test' });
    expect(r.passed).toBe(true);
    expect(r.failures).toHaveLength(0);

    const config = loadConfig(work);
    const pending = pendingInRun(work, config);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.inRun).toBe(true);
    expect(pending[0]!.testId).toBe('R-001');
    expect(pending[0]!.stepIndex).toBe(3);
    expect(pending[0]!.stepTitle).toContain('Login');
    expect(pending[0]!.before!.join('\n')).toContain("name: 'Login'");
    expect(pending[0]!.after!.join('\n')).toContain("getByTestId('submit')");
    // the expected result of the step is carried over unchanged
    expect(pending[0]!.patch!.entry.actions.filter((a) => a.type === 'expect')).toEqual(
      readLockEntry(pending[0]!.patch!.hash).actions.filter((a) => a.type === 'expect'),
    );

    // history: the run passed, flagged as healed
    const store = openHistory(historyPath(work));
    try {
      const rows = store.results(1);
      expect(rows[0]!.status).toBe('passed');
      expect(rows[0]!.healed).toBe(1);
    } finally {
      store.close();
    }

    // nothing was written to the code by the run itself
    expect(readFileSync(specPath, 'utf8')).toContain("name: 'Login'");
    const applied = await applyPatches(work, config, pending);
    resolveInRun(work, pending);
    expect(applied).toHaveLength(1);
    expect(readFileSync(specPath, 'utf8')).toMatch(/withFallbacks\(page\.getByTestId\('submit'\), \[page\.getByText\('Login'/);
    expect(pendingInRun(work, config)).toHaveLength(0);

    const again = await runAndCollectFailures(work, [], { env: quick });
    expect(again.passed).toBe(true);
    expect(pendingInRun(work, config)).toHaveLength(0);
  }, 180_000);

  it('does not trust a fallback when the test then fails on an assertion', async () => {
    // regenerate the original code (primary "Login"), then break both the label and the expected text
    writeFileSync(join(work, 'q-ace.config.json'), JSON.stringify({ inRunHeal: true }));
    rmSync(join(work, 'q-ace.lock.json'));
    variant = 'a';
    expect((await compileProject({ cwd: work, config: loadConfig(work), force: true })).failed).toBe(0);
    rmSync(join(work, INRUN_FILE), { force: true });
    variant = 'renamed-assert';
    const r = await runAndCollectFailures(work, [], { env: quick });
    expect(r.passed).toBe(false);
    expect(r.failures[0]!.kind).toBe('assertion');
    expect(pendingInRun(work, loadConfig(work))).toHaveLength(0);
  }, 180_000);

  it('rejecting a suggestion keeps it out of the pending list', async () => {
    variant = 'renamed';
    await runAndCollectFailures(work, [], { env: quick });
    const config = loadConfig(work);
    const pending = pendingInRun(work, config);
    expect(pending).toHaveLength(1);
    resolveInRun(work, [{ testId: pending[0]!.testId, stepIndex: pending[0]!.stepIndex, rejected: true }]);
    expect(pendingInRun(work, config)).toHaveLength(0);
  }, 120_000);
});

function readLockEntry(hash: string) {
  const lock = JSON.parse(readFileSync(join(work, 'q-ace.lock.json'), 'utf8')) as { steps: Record<string, { actions: Array<{ type: string }> }> };
  return lock.steps[hash]!;
}
