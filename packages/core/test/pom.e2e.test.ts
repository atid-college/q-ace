import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyPatches, compileProject, healAll } from '../src/compile/index.js';
import { buildPomModel, pageKey } from '../src/compile/pom.js';
import { openBrowser } from '../src/compile/compiler.js';
import { loadConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';

// Two pages; later the login button is renamed to "Enter" (its test id stays).
let label = 'Login';
const html = (path: string) =>
  path.startsWith('/home')
    ? '<!doctype html><title>Home</title><h1>Welcome</h1><button>Log out</button>'
    : `<!doctype html><title>Demo</title><h1>Sign in</h1>
<form action="/home"><label>Email <input type="email"></label><button type="submit" data-testid="submit">${label}</button></form>`;

const suite = (name: string, id: string, extra = '') => `suite: ${name}
baseURL: \${BASE_URL}
flows:
  login:
    - Navigate to /login
    - Enter "dana@example.com" in the email field
    - Click "Login"
tests:
  - id: ${id}
    title: Login reaches home
    steps:
      - use: login
      - expect: The text "Welcome" is displayed
${extra}`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-pom', `run-${process.pid}`);
const gen = (...p: string[]) => join(work, 'tests', 'generated', ...p);
const read = (...p: string[]) => readFileSync(gen(...p), 'utf8');
const setStyle = (codeStyle: 'flat' | 'pom') => writeFileSync(join(work, 'q-ace.config.json'), JSON.stringify({ codeStyle }));
const compile = (frozen = false) => compileProject({ cwd: work, config: loadConfig(work), ...(frozen ? { frozen: true } : {}) });
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(html(req.url ?? '/'));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'a.yaml'), suite('A', 'A-001'));
  writeFileSync(join(work, 'suites', 'b.yaml'), suite('B', 'B-001', '      - Click "Log out"\n'));
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', use: { actionTimeout: 3000 } });\n");
});

afterAll(() => {
  server.close();
  rmSync(join(work, '..'), { recursive: true, force: true });
});

describe('POM-lite', () => {
  it('names pages from the URL without origin, query or record ids', () => {
    expect(pageKey('https://x.test/users/42/edit?token=abc')).toBe('/users/:id/edit');
    expect(pageKey('https://x.test/#/cart?x=1')).toBe('/#/cart');
    expect(pageKey('about:blank')).toBeUndefined();
    const entry = (page: string, name: string) => ({
      compiledAt: '',
      actions: [{ type: 'click' as const, target: { page, primary: { by: 'role' as const, role: 'button', name }, fallbacks: [] } }],
    });
    const model = buildPomModel([entry('/', 'Save'), entry('/index.html', 'Save!'), entry('/', 'save')]);
    expect(model.files.map((f) => f.className)).toEqual(['HomePage', 'HomePage2']);
    expect(model.files[0]!.content).toContain('saveButton = ');
    expect(model.files[0]!.content).toContain('saveButton2 = ');
  });

  it('turns an existing flat project into page classes without an LLM', async () => {
    setStyle('flat');
    expect((await compile()).failed).toBe(0);
    expect(existsSync(gen('pages'))).toBe(false);
    // a lock file from before pages were recorded
    const lockPath = join(work, 'q-ace.lock.json');
    writeFileSync(lockPath, readFileSync(lockPath, 'utf8').replace(/,\s*"page": "[^"]*"/g, ''));

    setStyle('pom');
    const report = await compile();
    expect(report.failed).toBe(0);
    expect(report.stats.llmSteps).toBe(0);
    const written = report.suites.flatMap((s) => s.written);
    expect(written).toEqual([...new Set(written)]); // shared files are reported once
    expect(report.suites[1]!.written.every((p) => /b\.(spec|flows)\.ts$/.test(p))).toBe(true);
    expect(read('pages', 'LoginPage.ts')).toContain("emailInput = () => this.page.getByRole('textbox', { name: 'Email', exact: true });");
    expect(read('pages', 'HomePage.ts')).toContain('logOutButton = ');
    const flows = read('a.flows.ts');
    expect(flows).toContain("import { LoginPage } from './pages/LoginPage';");
    expect(flows).toContain('const loginPage = new LoginPage(page);');
    expect(flows).toContain("await loginPage.emailInput().fill('dana@example.com');");
    expect(read('b.spec.ts')).toContain('await homePage.logOutButton().click();');
    expect((await compile(true)).stale).toEqual([]);
  }, 120_000);

  it('runs with Playwright, and healing updates the page class', async () => {
    expect((await runAndCollectFailures(work, [])).passed).toBe(true);

    label = 'Enter';
    const run = await runAndCollectFailures(work, []);
    expect(run.passed).toBe(false);
    expect(run.failures[0]!.kind).toBe('locator');
    const config = loadConfig(work);
    const browser = await openBrowser();
    try {
      const findings = await healAll({ cwd: work, config, browser, failures: run.failures.slice(0, 1), mode: 'suggest' });
      expect(findings[0]!.status).toBe('healed-fallback');
      expect(await applyPatches(work, config, findings)).toHaveLength(1);
    } finally {
      await browser.close();
    }
    expect(read('pages', 'LoginPage.ts')).toContain("this.page.getByTestId('submit')");
    expect(read('pages', 'LoginPage.ts')).not.toContain("name: 'Login'");
    expect((await runAndCollectFailures(work, [])).passed).toBe(true);
    expect((await compile(true)).stale).toEqual([]);
  }, 180_000);

  it('goes back to flat and removes the page classes', async () => {
    setStyle('flat');
    expect((await compile()).failed).toBe(0);
    expect(read('a.flows.ts')).not.toContain('./pages/');
    expect(existsSync(gen('pages', 'LoginPage.ts'))).toBe(false);
    expect(existsSync(gen('pages', 'HomePage.ts'))).toBe(false);
  }, 60_000);
});
