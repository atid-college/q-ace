// `q-ace run` must say which YAML tests it could not run because their code was never written. No LLM, no browser.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyLock, loadConfig, loadSuiteFile, writeLock } from '@q-ace-dev/core';
import { expandTest, writeSuiteFiles } from '@q-ace-dev/core/compile';

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-run-missing', `run-${process.pid}`);
const cli = join(root, 'packages', 'cli', 'dist', 'index.js');

const suite = (name: string, ids: string[]) =>
  `suite: ${name}\ntests:\n` + ids.map((id) => `  - id: ${id}\n    title: Health answers\n    steps:\n      - api: { url: "data:text/plain,ok", expect: { status: 200 } }\n`).join('');

const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'run', ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' } });

beforeAll(async () => {
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated' });\n");
  writeFileSync(join(work, 'suites', 'first.yaml'), suite('First', ['A-001']));
  const loaded = loadSuiteFile(join(work, 'suites', 'first.yaml'));
  const lock = emptyLock();
  for (const s of expandTest(loaded, loaded.tests[0]!.steps)) lock.steps[s.hash] = { actions: [{ type: 'goto', url: 'about:blank' }], compiledAt: '' };
  writeLock(join(work, 'q-ace.lock.json'), lock);
  await writeSuiteFiles(work, loadConfig(work), join(work, 'suites', 'first.yaml'), loaded, lock);
});

afterAll(() => rmSync(join(work, '..'), { recursive: true, force: true }));

describe('q-ace run and tests without generated code', () => {
  it('says nothing when every test has code', () => {
    const res = run('--list');
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain('q-ace compile');
  }, 60_000);

  it('names the tests that were left out, also when all their steps are cached', () => {
    // Same steps as A-001, so the lock file has them all, but no compile wrote this suite's spec.
    writeFileSync(join(work, 'suites', 'second.yaml'), suite('Second', ['B-001']));
    // And a test added to a compiled suite without compiling again.
    writeFileSync(join(work, 'suites', 'first.yaml'), suite('First', ['A-001', 'A-002']));
    const res = run('--list');
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/suites\/first\.yaml: .*A-002/);
    expect(res.stderr).toMatch(/suites\/second\.yaml: B-001/);
    expect(res.stderr).toContain('q-ace compile');
  }, 60_000);
});
