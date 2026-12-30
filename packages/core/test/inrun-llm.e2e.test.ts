import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyPatches, compileProject, pendingInRun } from '../src/compile/index.js';
import { loadConfig, type QAceConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import { INRUN_FILE, resolveInRun } from '../src/inrun.js';
import { claimCall, llmHealSettings } from '../src/inrun-llm.js';

// The button has no test id: once renamed, no stored locator can find it, so only the (fake) LLM can.
let variant: 'a' | 'renamed' | 'renamed-assert' | 'disabled' = 'a';
const page = () => {
  const label = variant === 'a' || variant === 'disabled' ? 'Login' : 'Enter';
  const welcome = variant === 'renamed-assert' ? 'Hello' : 'Welcome';
  return `<!doctype html><title>Demo</title><h1>Sign in</h1>
<form id="f"><label>Password <input name="p" type="text"></label><button type="submit"${variant === 'disabled' ? ' disabled' : ''}>${label}</button></form>
<p id="w" hidden>${welcome}, dana</p>
<script>document.getElementById('f').addEventListener('submit',(e)=>{e.preventDefault();document.getElementById('w').hidden=false;});</script>`;
};

const SUITE = `suite: InRunLlm
baseURL: \${BASE_URL}
tests:
  - id: L-001
    title: Login shows greeting
    steps:
      - Navigate to /login
      - Enter "\${APP_SECRET}" in the password field
      - step: Click "Login"
        expect: The text "Welcome" is displayed
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-inrun-llm', `run-${process.pid}`);
let app: Server;
let llm: Server;
const prompts: string[] = [];
let cannot = false;
const env: Record<string, string> = { Q_ACE_HEAL_PRIMARY_MS: '1500', Q_ACE_HEAL_FALLBACK_MS: '1500', CI: '', TF_BUILD: '', JENKINS_URL: '' };

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const configure = (llmHeal: QAceConfig['llmHeal']) => writeFileSync(join(work, 'q-ace.config.json'), JSON.stringify({ llmHeal }));
const run = (extra: Record<string, string> = {}) => runAndCollectFailures(work, [], { env: { ...env, ...extra } });

beforeAll(async () => {
  app = createServer((_q, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page());
  });
  // An OpenAI-compatible endpoint that picks the renamed button out of the snapshot.
  llm = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      prompts.push(body);
      const ref = /button \\"Enter\\"[^\]]*\[ref=((?:f\d+)?e\d+)\]/.exec(body)?.[1];
      const content = JSON.stringify(cannot || !ref ? { cannot: 'no such button' } : { ref });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  process.env.BASE_URL = await listen(app);
  process.env.APP_SECRET = 'hunter2-very-secret';
  Object.assign(env, { Q_ACE_PROVIDER: 'openai-compatible', Q_ACE_MODEL: 'fake-model', Q_ACE_BASE_URL: await listen(llm) });
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'inrun.yaml'), SUITE);
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', use: { actionTimeout: 3000 } });\n");
  configure({ enabled: true });
  expect((await compileProject({ cwd: work, config: loadConfig(work) })).failed).toBe(0);
}, 120_000);

beforeEach(() => {
  prompts.length = 0;
  cannot = false;
  variant = 'renamed';
  rmSync(join(work, INRUN_FILE), { force: true });
});

afterAll(() => {
  app.close();
  llm.close();
  rmSync(join(work, '..'), { recursive: true, force: true });
});

describe('in-run healing with an LLM', () => {
  it('is off unless turned on, and off in CI unless asked', () => {
    const config = (llmHeal?: QAceConfig['llmHeal']) => ({ llmHeal }) as QAceConfig;
    expect(llmHealSettings(config(), {})).toBeUndefined();
    expect(llmHealSettings(config({ enabled: true }), {})).toEqual({ onHeal: 'pass', maxPerRun: 5 });
    expect(llmHealSettings(config({ enabled: true }), { CI: 'true' })).toBeUndefined();
    expect(llmHealSettings(config({ enabled: true }), { TF_BUILD: 'True' })).toBeUndefined();
    expect(llmHealSettings(config({ enabled: true, inCI: true }), { CI: 'true' })).toBeDefined();
    expect(llmHealSettings(config({ enabled: true }), { Q_ACE_LLM_HEAL: '0' })).toBeUndefined();
    expect(llmHealSettings(config(), { Q_ACE_LLM_HEAL: '1', CI: 'true' })).toBeDefined();
  });

  it('limits the calls of one run', () => {
    const dir = join(work, 'budget');
    expect([claimCall(2, dir), claimCall(2, dir), claimCall(2, dir)]).toEqual([true, true, false]);
  });

  it('finds the renamed button, passes, never sends the secret, and the suggestion can be applied', async () => {
    const r = await run();
    expect(r.passed).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('hunter2-very-secret');
    const config = loadConfig(work);
    const pending = pendingInRun(work, config);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ testId: 'L-001', status: 'healed-llm', model: 'fake-model', stepIndex: 3 });
    expect(pending[0]!.after!.join('\n')).toContain("name: 'Enter'");
    expect(pending[0]!.patch!.entry.actions.filter((a) => a.type === 'expect')).toHaveLength(1);
    // apply to a copy of the lock, so the other cases start from the original code
    const lock = readFileSync(join(work, 'q-ace.lock.json'), 'utf8');
    await applyPatches(work, config, pending);
    resolveInRun(work, pending);
    prompts.length = 0;
    expect((await run()).passed).toBe(true);
    expect(prompts).toHaveLength(0);
    writeFileSync(join(work, 'q-ace.lock.json'), lock);
    variant = 'a';
    expect((await compileProject({ cwd: work, config })).failed).toBe(0);
  }, 240_000);

  it('with onHeal "fail" the test fails but the suggestion is kept', async () => {
    configure({ enabled: true, onHeal: 'fail' });
    const r = await run();
    expect(r.passed).toBe(false);
    expect(r.failures[0]!.message).toContain('Q-Ace: healed by the LLM during the run');
    expect(pendingInRun(work, loadConfig(work))).toHaveLength(1);
  }, 120_000);

  it('does not call the LLM when turned off for the run, or in CI', async () => {
    configure({ enabled: true });
    expect((await run({ Q_ACE_LLM_HEAL: '0' })).passed).toBe(false);
    expect((await run({ CI: 'true' })).passed).toBe(false);
    expect(prompts).toHaveLength(0);
  }, 180_000);

  it('fails as before when the LLM finds nothing', async () => {
    cannot = true;
    const r = await run();
    expect(r.passed).toBe(false);
    expect(r.failures[0]!.kind).toBe('locator');
    expect(pendingInRun(work, loadConfig(work))).toHaveLength(0);
  }, 120_000);

  it('does not ask the LLM about an element that is there but disabled', async () => {
    variant = 'disabled';
    expect((await run()).passed).toBe(false);
    expect(prompts).toHaveLength(0);
  }, 120_000);

  it('does not trust the fix when an assertion then fails', async () => {
    variant = 'renamed-assert';
    const r = await run();
    expect(r.passed).toBe(false);
    expect(r.failures[0]!.kind).toBe('assertion');
    expect(pendingInRun(work, loadConfig(work))).toHaveLength(0);
  }, 120_000);
});
