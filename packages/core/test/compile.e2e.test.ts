import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import type { LLMProvider } from '../src/llm/types.js';
import { readLock } from '../src/lock.js';

const PAGE = `<!doctype html><title>Demo</title><h1>Sign in</h1>
<form id="f"><label>Email <input name="email" type="email"></label>
<label>Password <input name="password" type="password"></label>
<button type="submit">Login</button></form>
<div id="home" hidden><p id="greet"></p><button id="out">Log out</button></div>
<script>
const f = document.getElementById('f'), home = document.getElementById('home');
f.addEventListener('submit', (e) => { e.preventDefault();
  document.getElementById('greet').textContent = 'Welcome, ' + f.email.value.split('@')[0];
  f.hidden = true; home.hidden = false; history.pushState({}, '', '/home'); });
document.getElementById('out').addEventListener('click', () => { home.hidden = true; f.hidden = false; history.pushState({}, '', '/login'); });
</script>`;

const SUITE = `suite: Login
baseURL: \${BASE_URL}
tags: [smoke]
flows:
  login:
    - Enter "{{email}}" in the email field
    - Enter "\${PASSWORD}" in the password field
    - Click "Login"
tests:
  - id: TC-001
    title: Valid login
    priority: high
    data:
      rows:
        - { email: dana@example.com }
    steps:
      - Navigate to /login
      - use: login
      - expect: The greeting welcomes the user by name
      - step: Log out of the application
        expect: The login form is shown again
      - step: Click "Login"
        expect: The page URL contains "home"
`;

const SECRET = 'S3cret!pw-4711';
const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e', `run-${process.pid}`);
let server: Server;
let baseURL = '';

/** A scripted stand-in for the LLM that reads the refs out of the snapshot it is shown. */
function fakeLlm(prompts: string[]): LLMProvider {
  const ref = (user: string, re: RegExp) => {
    const m = re.exec(user);
    if (!m) throw new Error(`fake LLM: no match for ${re} in prompt`);
    return m[1]!;
  };
  return {
    id: 'fake:test-model',
    async complete(req) {
      prompts.push(req.user);
      let text: string;
      if (req.user.includes('EXPECTED RESULTS')) {
        if (req.user.includes('greeting')) {
          text = JSON.stringify({ assertions: [{ type: 'text', ref: ref(req.user, /paragraph \[ref=(e\d+)\]/), value: 'Welcome', for: 1 }] });
        } else {
          // For the "two checks" test this covers only expected result 1: the compiler must notice and refuse.
          const login = /button "Login" \[ref=(e\d+)\]/.exec(req.user)?.[1];
          text = JSON.stringify({
            assertions: [login ? { type: 'visible', ref: login, for: 1 } : { type: 'visible', text: 'Welcome', for: 1 }],
          });
        }
      } else {
        text = JSON.stringify({ actions: [{ type: 'click', ref: ref(req.user, /button "Log out" \[ref=(e\d+)\]/) }] });
      }
      return { text, model: 'fake:test-model', usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0, estimated: false } };
    },
  };
}

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'login.yaml'), SUITE);
  process.env.BASE_URL = baseURL;
  process.env.PASSWORD = SECRET;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(join(root, '.tmp-e2e'), { recursive: true, force: true });
});

const compile = (provider: LLMProvider | undefined, extra: Record<string, unknown> = {}) =>
  compileProject({ cwd: work, config: loadConfig(work), provider, ...extra });

describe('compile pipeline (real browser, scripted LLM)', () => {
  const prompts: string[] = [];

  it('compiles a suite: deterministic steps need no LLM, the rest use one call each', async () => {
    const report = await compile(fakeLlm(prompts));
    expect(report.failed, JSON.stringify(report.suites)).toBe(0);
    expect(report.suites[0]?.tests[0]?.status).toBe('compiled');
    // Log out (action) + greeting (assertion) + login form shown (assertion) = 3 calls; everything else is deterministic.
    expect(prompts).toHaveLength(3);
    expect(report.stats.llmSteps).toBe(2);

    const spec = readFileSync(join(work, 'tests/generated/login.spec.ts'), 'utf8');
    const flows = readFileSync(join(work, 'tests/generated/login.flows.ts'), 'utf8');
    expect(spec).toContain("test('TC-001 Valid login'");
    expect(spec).toContain("test.use({ baseURL: env('BASE_URL') })");
    expect(spec).toContain("// @q-ace TC-001#1 h:");
    expect(spec).toContain("await test.step('Log out of the application'");
    expect(spec).toContain("getByRole('button', { name: 'Log out', exact: true })");
    expect(flows).toContain("getByRole('textbox', { name: 'Email', exact: true })");
    expect(flows).toContain("interpolate('{{email}}', data)");
    expect(flows).toContain("env('PASSWORD')");
  }, 120_000);

  it('never lets the secret reach the LLM, the generated code or the lock file', () => {
    const everything = [
      prompts.join('\n'),
      readFileSync(join(work, 'tests/generated/login.spec.ts'), 'utf8'),
      readFileSync(join(work, 'tests/generated/login.flows.ts'), 'utf8'),
      readFileSync(join(work, 'q-ace.lock.json'), 'utf8'),
    ].join('\n');
    expect(everything).not.toContain(SECRET);
  });

  it('compiling again costs nothing and writes identical files', async () => {
    const before = readFileSync(join(work, 'tests/generated/login.spec.ts'), 'utf8');
    const more: string[] = [];
    const report = await compile(fakeLlm(more));
    expect(more).toHaveLength(0);
    expect(report.suites[0]?.tests[0]?.status).toBe('cached');
    expect(readFileSync(join(work, 'tests/generated/login.spec.ts'), 'utf8')).toBe(before);
  });

  it('works without any LLM when everything is cached, and --frozen passes', async () => {
    expect((await compile(undefined)).failed).toBe(0);
    const frozen = await compile(undefined, { frozen: true });
    expect(frozen.failed).toBe(0);
    expect(frozen.stale).toEqual([]);
  });

  it('--frozen fails when the YAML changed; a whitespace-only edit does not', async () => {
    const path = join(work, 'suites', 'login.yaml');
    const original = readFileSync(path, 'utf8');
    try {
      writeFileSync(path, original.replace('Click "Login"\n    - ', 'Click   "Login"\n    - '));
      expect((await compile(undefined, { frozen: true })).failed).toBe(0);
      writeFileSync(path, original.replace('Log out of the application', 'Sign out of the application'));
      const frozen = await compile(undefined, { frozen: true });
      expect(frozen.failed).toBe(1);
      expect(frozen.stale[0]).toContain('TC-001');
    } finally {
      writeFileSync(path, original);
    }
  });

  it('only the changed step is sent to the LLM after an edit', async () => {
    const path = join(work, 'suites', 'login.yaml');
    const original = readFileSync(path, 'utf8');
    try {
      writeFileSync(path, original.replace('Log out of the application', 'Sign out of the application'));
      const more: string[] = [];
      const report = await compile(fakeLlm(more));
      expect(report.failed, JSON.stringify(report.suites)).toBe(0);
      expect(more).toHaveLength(2); // the edited step's action and its assertion; nothing else
      expect(more[0]).toContain('STEP: Sign out of the application');
    } finally {
      writeFileSync(path, original);
    }
  }, 120_000);

  it('the generated tests pass when run by plain Playwright (no LLM)', async () => {
    writeFileSync(
      join(work, 'playwright.config.ts'),
      "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', reporter: 'list' });\n",
    );
    const cli = join(root, 'node_modules', '@playwright', 'test', 'cli.js');
    expect(existsSync(cli)).toBe(true);
    // Async spawn: the demo web server lives in this process and must keep answering while Playwright runs.
    const res = await new Promise<{ out: string; code: number | null }>((done) => {
      const child = spawn(process.execPath, [cli, 'test'], { cwd: work, env: process.env });
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => (out += String(d)));
      child.on('close', (code) => done({ out, code }));
    });
    expect(res.out).toContain('1 passed');
    expect(res.code).toBe(0);
  }, 120_000);

  it('refuses assertions that skip an expected result', async () => {
    mkdirSync(join(work, 'bad'), { recursive: true });
    writeFileSync(
      join(work, 'bad', 'bad.yaml'),
      [
        'suite: Bad',
        'baseURL: ${BASE_URL}',
        'tests:',
        '  - id: BAD-1',
        '    title: Two checks',
        '    steps:',
        '      - Navigate to /login',
        '      - step: Click "Login"',
        '        expect:',
        '          - First thing is true',
        '          - Second thing is true',
        '',
      ].join('\n'),
    );
    const report = await compile(fakeLlm([]), { paths: ['bad'] });
    expect(report.failed).toBe(1);
    expect(report.suites[0]?.tests[0]?.message).toContain('no assertion for expected result number(s) 2');
    // The test stays in the code, and the step that could not be checked fails it.
    const spec = readFileSync(join(work, report.suites[0]!.written[0]!), 'utf8');
    expect(spec).toContain("test('BAD-1 Two checks'");
    expect(spec).toContain("throw new Error('Q-Ace could not compile this step: expected result(s) could not be verified");
  }, 120_000);

  it('lock entries keep fallback locators for later healing', () => {
    const lock = readLock(join(work, 'q-ace.lock.json'));
    const withFallbacks = Object.values(lock.steps)
      .flatMap((e) => e.actions)
      .filter((a) => 'target' in a && a.target && a.target.fallbacks.length > 0);
    expect(withFallbacks.length).toBeGreaterThan(0);
  });
});
