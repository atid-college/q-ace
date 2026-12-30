import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject, healAll, openBrowser } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import type { LLMProvider } from '../src/llm/types.js';
import { readLock } from '../src/lock.js';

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
const work = join(root, '.tmp-e2e-heal', `run-${process.pid}`);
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

const heal = async (provider?: LLMProvider) => {
  const { failures } = await runAndCollectFailures(work);
  const browser = await openBrowser();
  try {
    const findings = await healAll({ cwd: work, config: loadConfig(work), browser, provider, failures, mode: 'suggest' });
    return { failures, findings };
  } finally {
    await browser.close();
  }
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

describe('healing', () => {
  it('heals a renamed button from a stored fallback locator, without an LLM', async () => {
    variant = 'fallback';
    const { findings } = await heal(undefined);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.status).toBe('healed-fallback');
    expect(findings[0]!.after!.join('\n')).toContain("getByTestId('submit')");
    // the expected result is carried over unchanged
    const entry = readLock(join(work, 'q-ace.lock.json')).steps[findings[0]!.patch!.hash]!;
    expect(entry.actions.filter((a) => a.type === 'expect')).toEqual(findings[0]!.patch!.entry.actions.filter((a) => a.type === 'expect'));
  }, 120_000);

  it('falls back to the LLM when no stored locator matches', async () => {
    variant = 'llm';
    const none = await heal(undefined);
    expect(none.findings[0]!.status).toBe('unresolved');
    const { findings } = await heal(llm);
    expect(findings[0]!.status).toBe('healed-llm');
    expect(findings[0]!.model).toBe('fake:heal');
  }, 120_000);

  it('suggest mode leaves the code alone; apply makes the test pass again', async () => {
    variant = 'fallback';
    const specPath = join(work, 'tests', 'generated', 'heal.spec.ts');
    const before = readFileSync(specPath, 'utf8');
    const { failures } = await runAndCollectFailures(work);
    const browser = await openBrowser();
    try {
      await healAll({ cwd: work, config: loadConfig(work), browser, provider: undefined, failures, mode: 'suggest' });
      expect(readFileSync(specPath, 'utf8')).toBe(before);
      const applied = await healAll({ cwd: work, config: loadConfig(work), browser, provider: undefined, failures, mode: 'apply' });
      expect(applied[0]!.applied).toBe(true);
    } finally {
      await browser.close();
    }
    expect(readFileSync(specPath, 'utf8')).not.toBe(before);
    expect((await runAndCollectFailures(work)).passed).toBe(true);
  }, 180_000);

  it('never heals a failed assertion', async () => {
    variant = 'assert';
    const { failures, findings } = await heal(llm);
    expect(failures[0]!.kind).toBe('assertion');
    expect(findings[0]!.status).toBe('skipped');
    expect(findings[0]!.reason).toContain('never changes assertions');
    expect(findings[0]!.patch).toBeUndefined();
  }, 120_000);
});
