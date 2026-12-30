import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import type { LLMProvider } from '../src/llm/types.js';

const PAGE = `<!doctype html><title>Demo</title><h1>Users</h1>
<label>Email <input name="email" type="email"></label><button id="b">Load</button><p id="out"></p>
<script>document.getElementById('b').addEventListener('click', async () => {
  const r = await fetch('/api/users');
  document.getElementById('out').textContent = r.ok ? 'Loaded' : 'Error loading';
});</script>`;

const SUITE = `suite: Data
baseURL: \${BASE_URL}
mocks:
  - GET /api/users returns 500
tests:
  - id: D-001
    title: Users fail to load
    data:
      from: data/users.csv
    steps:
      - Navigate to /
      - Enter "{{email}}" in the email field
      - step: Click "Load"
        expect: The text "Error loading" is displayed
  - id: D-002
    title: Fake person
    data:
      fake: { describe: "a person with an email", rows: 2, seed: 7 }
    steps:
      - Navigate to /
      - Enter "{{email}}" in the email field
      - step: Click "Load"
        expect: The text "Error loading" is displayed
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-data', `run-${process.pid}`);
let server: Server;
const asked: string[] = [];

const llm: LLMProvider = {
  id: 'fake:data',
  async complete(req) {
    asked.push(req.system.slice(0, 20));
    const text = req.system.startsWith('You turn ONE')
      ? JSON.stringify({ method: 'GET', url: '/api/users', status: 500 })
      : JSON.stringify({ locale: 'en', fields: { email: { faker: 'internet.email' } } });
    return { text, model: 'fake:data', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } };
  },
};

const compile = (opts: { provider?: LLMProvider; frozen?: boolean } = {}) =>
  compileProject({ cwd: work, config: loadConfig(work), ...opts });

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/api/users') return res.end('[]'); // the real API works; the mock must override it
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  mkdirSync(join(work, 'data'), { recursive: true });
  writeFileSync(join(work, 'suites', 'data.yaml'), SUITE);
  writeFileSync(join(work, 'data', 'users.csv'), 'email\na@example.com\nb@example.com\n');
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', reporter: 'list', use: { actionTimeout: 5000 } });\n");
});

afterAll(() => {
  server.close();
  rmSync(join(root, '.tmp-e2e-data'), { recursive: true, force: true });
});

const runPlaywright = () =>
  new Promise<{ out: string; code: number | null }>((done) => {
    const cli = join(root, 'node_modules', '@playwright', 'test', 'cli.js');
    const child = spawn(process.execPath, [cli, 'test'], { cwd: work, env: process.env });
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (out += String(d)));
    child.on('close', (code) => done({ out, code }));
  });

describe('data-driven tests, fake data and mocks', () => {
  it('without an LLM, new fake data and mocks cannot be compiled', async () => {
    const r = await compile();
    expect(r.failed).toBe(2);
    expect(r.suites[0]!.tests[0]!.message).toContain('not compiled yet');
  }, 120_000);

  it('compiles with one LLM call each for the mock and the recipe, then generates a test per row', async () => {
    const r = await compile({ provider: llm });
    expect(r.failed).toBe(0);
    expect(asked).toHaveLength(2); // mock + recipe (the CSV costs nothing)
    const spec = readFileSync(join(work, 'tests', 'generated', 'data.spec.ts'), 'utf8');
    expect(spec).toContain('mockRoutes(page, MOCKS)');
    expect(spec.match(/\.entries\(\)/g)).toHaveLength(2); // both tests loop over their rows
    expect(spec).toContain('a@example.com');
  }, 120_000);

  it('the generated tests pass with plain Playwright (mock applied, no LLM)', async () => {
    const res = await runPlaywright();
    expect(res.out).toContain('4 passed'); // 2 csv rows + 2 fake rows
    expect(res.code).toBe(0);
  }, 120_000);

  it('a second compile makes no LLM calls and the output is stable', async () => {
    const before = asked.length;
    const specPath = join(work, 'tests', 'generated', 'data.spec.ts');
    const first = readFileSync(specPath, 'utf8');
    const r = await compile({ provider: llm });
    expect(r.failed).toBe(0);
    expect(asked.length).toBe(before);
    expect(readFileSync(specPath, 'utf8')).toBe(first);
    expect(existsSync(join(work, 'q-ace.lock.json'))).toBe(true);
  }, 120_000);

  it('--frozen passes on a checkout with CRLF line endings (core.autocrlf)', async () => {
    const files = [join('tests', 'generated', 'data.spec.ts'), join('data', 'users.csv'), 'q-ace.lock.json'].map((f) => join(work, f));
    const originals = files.map((f) => readFileSync(f, 'utf8'));
    try {
      files.forEach((f, i) => writeFileSync(f, originals[i]!.replace(/\r?\n/g, '\r\n')));
      expect((await compile({ frozen: true })).stale).toEqual([]);
    } finally {
      files.forEach((f, i) => writeFileSync(f, originals[i]!));
    }
  }, 120_000);

  it('--frozen fails when a data file changed without recompiling', async () => {
    expect((await compile({ frozen: true })).failed).toBe(0);
    writeFileSync(join(work, 'data', 'users.csv'), 'email\na@example.com\nb@example.com\nc@example.com\n');
    const r = await compile({ frozen: true });
    expect(r.failed).toBeGreaterThan(0);
    expect(r.stale.join(' ')).toContain('out of date');
    await compile({ provider: llm });
    expect((await compile({ frozen: true })).failed).toBe(0);
  }, 120_000);
});
