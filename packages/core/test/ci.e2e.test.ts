import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject, runCi } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import type { LLMProvider } from '../src/llm/types.js';

let variant: 'a' | 'fallback' | 'llm' | 'assert' = 'a';
const page = () => {
  const label = variant === 'a' ? 'Login' : 'Enter';
  const testid = variant === 'llm' ? '' : ' data-testid="submit"';
  const welcome = variant === 'assert' ? 'Hello' : 'Welcome';
  return `<!doctype html><title>Demo</title><h1>Sign in</h1>
<form id="f"><label>Email <input name="email" type="email"></label><button type="submit"${testid}>${label}</button></form>
<p id="w" hidden>${welcome}, dana</p>
<script>document.getElementById('f').addEventListener('submit',(e)=>{e.preventDefault();document.getElementById('w').hidden=false;});</script>`;
};

const SUITE = `suite: Heal
baseURL: \${BASE_URL}
tests:
  - id: H-001
    title: Login shows greeting
    steps:
      - Navigate to /login
      - Enter "dana@example.com" in the email field
      - step: Click "Login"
        expect: The text "Welcome" is displayed
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-ci', `run-${process.pid}`);
let server: Server;

const llm: LLMProvider = {
  id: 'fake:heal',
  async complete(req) {
    const m = /button "Enter" \[ref=(e\d+)\]/.exec(req.user);
    if (!m) throw new Error('fake LLM: button "Enter" not in prompt');
    expect(req.user).toContain('OLD CODE'); // the old code and error are given to the LLM
    return { text: JSON.stringify({ actions: [{ type: 'click', ref: m[1] }] }), model: 'fake:heal', usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, estimated: false } };
  },
};

beforeAll(async () => {
  server = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'heal.yaml'), SUITE);
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', use: { actionTimeout: 3000 } });\n");
  const report = await compileProject({ cwd: work, config: loadConfig(work) });
  expect(report.failed).toBe(0);
}, 120_000);

afterAll(() => {
  server.close();
  rmSync(join(work, '..'), { recursive: true, force: true }); // the .tmp-e2e-* parent too
});

const ci = (heal: 'off' | 'suggest' | 'apply', provider?: LLMProvider) => runCi({ cwd: work, config: loadConfig(work), heal, provider });

describe('q-ace ci', () => {
  it('passes with a frozen check, JUnit report and summary', async () => {
    variant = 'a';
    const r = await ci('off');
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(work, '.q-ace', 'ci', 'results.xml'))).toBe(true);
    expect(readFileSync(r.summaryFile, 'utf8')).toContain('All tests passed');
    expect(existsSync(join(work, '.q-ace', 'history.db'))).toBe(true); // q-ace ci records the run
  }, 120_000);

  it('fails the frozen check when the YAML was not recompiled', async () => {
    const path = join(work, 'suites', 'heal.yaml');
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, original + ['  - id: H-002', '    title: New', '    steps:', '      - Click "Something new"', ''].join(String.fromCharCode(10)));
    try {
      const r = await ci('off');
      expect(r.outcome).toBe('stale');
      expect(r.exitCode).toBe(1);
      expect(readFileSync(r.summaryFile, 'utf8')).toContain('q-ace compile');
    } finally {
      writeFileSync(path, original);
    }
  }, 120_000);

  it('reports failures without healing when heal is off', async () => {
    variant = 'fallback';
    const r = await ci('off');
    expect(r.exitCode).toBe(1);
    expect(r.outcome).toBe('failed');
    expect(readFileSync(r.summaryFile, 'utf8')).toContain('H-001');
  }, 120_000);

  it('heals in apply mode, re-runs green and writes a PR body', async () => {
    variant = 'fallback';
    const r = await ci('apply');
    expect(r.outcome).toBe('healed');
    expect(r.exitCode).toBe(0);
    const body = readFileSync(r.prBodyFile!, 'utf8');
    expect(body).toContain('Assertions were not changed');
    expect(body).toContain('getByTestId');
  }, 240_000);

  it('does not heal assertion failures and stays red', async () => {
    variant = 'assert';
    const r = await ci('apply');
    expect(r.exitCode).toBe(1);
    expect(r.findings[0]!.status).toBe('skipped');
    expect(r.prBodyFile).toBeUndefined();
  }, 240_000);
});

