// The "Playwright code" tab: reading, hand-editing and restoring generated code, and never overwriting an edit silently.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@q-ace-dev/core';
import { compileProject } from '@q-ace-dev/core/compile';
import { createApp } from '../src/server.js';

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-code', `run-${process.pid}`);
const SPEC = 'tests/generated/demo.spec.ts';
const SUITE = `suite: Demo
tests:
  - id: D-001
    title: Health answers
    steps:
      - api: { url: "data:text/plain,ok", expect: { status: 200 } }
`;

let app: ReturnType<typeof createApp>['app'];
let jobs: ReturnType<typeof createApp>['jobs'];
const req = (path: string, method = 'GET', json?: unknown) =>
  app.request(path, {
    method,
    headers: { host: '127.0.0.1:4173', cookie: 'qace_token=t', ...(json ? { 'content-type': 'application/json' } : {}) },
    ...(json ? { body: JSON.stringify(json) } : {}),
  });
type Code = { files: Array<{ path: string; content: string; edited: boolean }>; pending: boolean };
const code = async () => (await (await req('/api/code?file=demo.yaml')).json()) as Code;
const spec = () => readFileSync(join(work, SPEC), 'utf8');
const finished = async () => {
  while (jobs.running) await new Promise((r) => setTimeout(r, 50));
};

beforeAll(async () => {
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'demo.yaml'), SUITE);
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated' });\n");
  const made = createApp({ cwd: work, token: 't' });
  app = made.app;
  jobs = made.jobs;
  // An API step needs no LLM; the lock entry is written by hand so that no network is needed either.
  const { stepHash } = await import('@q-ace-dev/core');
  const { loadSuiteFile } = await import('@q-ace-dev/core');
  const step = loadSuiteFile(join(work, 'suites', 'demo.yaml')).tests[0]!.steps[0]!;
  writeFileSync(
    join(work, 'q-ace.lock.json'),
    JSON.stringify({ version: 1, steps: { [stepHash(step as never)]: { actions: [{ type: 'goto', url: 'about:blank' }], compiledAt: '' } } }),
  );
  expect((await compileProject({ cwd: work, config: loadConfig(work) })).failed).toBe(0);
}, 60_000);

afterAll(() => rmSync(join(work, '..'), { recursive: true, force: true }));

describe('generated code in the UI', () => {
  it('lists the files of a suite, unedited', async () => {
    const c = await code();
    expect(c.pending).toBe(false);
    expect(c.files.map((f) => [f.path, f.edited])).toEqual([[SPEC, false]]);
  });

  it('does not call a suite compiled when only its steps are cached', async () => {
    const copy = join(work, 'suites', 'copy.yaml');
    writeFileSync(copy, SUITE);
    const { suites } = (await (await req('/api/suites')).json()) as { suites: Array<{ file: string; pendingSteps: number; generated: boolean }> };
    rmSync(copy);
    expect(suites.map((s) => [s.file, s.pendingSteps, s.generated])).toEqual([['copy.yaml', 0, false], ['demo.yaml', 0, true]]);
  });

  it('saves a hand edit, marks it and reports whether Playwright can load it', async () => {
    const base = spec();
    const content = base + '// mine\n';
    const saved = await req('/api/code', 'PUT', { file: 'demo.yaml', path: SPEC, content, base });
    expect(await saved.json()).toEqual({ saved: true, check: { ok: true } });
    expect((await code()).files[0]!.edited).toBe(true);

    expect((await req('/api/code', 'PUT', { file: 'demo.yaml', path: SPEC, content: 'x', base })).status).toBe(409);
    const broken = await req('/api/code', 'PUT', { file: 'demo.yaml', path: SPEC, content: content + 'const = ;\n', base: content });
    expect(((await broken.json()) as { check: { ok: boolean } }).check.ok).toBe(false);
  }, 60_000);

  it('writes only the generated files of that suite', async () => {
    for (const path of ['suites/demo.yaml', 'q-ace.lock.json', '../outside.ts', 'tests/generated/other.spec.ts']) {
      expect((await req('/api/code', 'PUT', { file: 'demo.yaml', path, content: 'x', base: '' })).status).toBe(404);
    }
  });

  it('asks before compile or rename would lose the edit', async () => {
    for (const [path, body] of [
      ['/api/compile', { suite: 'demo.yaml' }],
      ['/api/compile', {}],
      ['/api/suite/rename', { file: 'demo.yaml', to: 'other' }],
    ] as const) {
      const r = await req(path, 'POST', body);
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: 'edited', files: [SPEC] });
    }
    expect(spec()).toContain('// mine');
  });

  it('restores the generated code, or overwrites it when told to', async () => {
    expect((await req('/api/code/restore', 'POST', { file: 'demo.yaml', path: SPEC })).status).toBe(200);
    expect(spec()).not.toContain('// mine');
    expect((await code()).files[0]!.edited).toBe(false);

    writeFileSync(join(work, SPEC), spec() + '// edited outside the UI\n');
    expect((await code()).files[0]!.edited).toBe(true);
    expect((await req('/api/compile', 'POST', { suite: 'demo.yaml', overwrite: true })).status).toBe(200);
    await finished();
    expect(spec()).not.toContain('edited outside');
    expect((await code()).files[0]!.edited).toBe(false);
  }, 60_000);
});
