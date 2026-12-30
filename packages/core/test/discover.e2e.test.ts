import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject, discover, normalizeUrl, openBrowser, parseTestsPerPage } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import type { LLMProvider } from '../src/llm/types.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import { parseSuite } from '../src/load.js';

const nav = '<nav><a href="/">Home</a> <a href="/about">About</a> <a href="/contact">Contact</a> <a href="/logout">Logout</a> <a href="/private">Private</a> <a href="/files/report.pdf">Report</a> <a href="https://example.org/">Elsewhere</a></nav>';
const pages: Record<string, string> = {
  '/': `<h1>Welcome home</h1>${nav}<a href="/admin/delete-account">Delete account</a>`,
  '/about': `<h1>About us</h1>${nav}`,
  '/contact': `<h1>Contact</h1>${nav}<form method="post" action="/contact"><label>Your name <input name="n"></label><label>Message <textarea name="m"></textarea></label><input type="submit" value="Send"></form>`,
  '/login': `<h1>Sign in</h1><form><label>Email <input name="e"></label><label>Password <input type="password" name="p"></label></form>`,
};
const hits: string[] = [];
let server: Server;
const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-discover', `run-${process.pid}`);
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === '/private') {
      res.statusCode = 302;
      res.setHeader('location', '/login');
      return res.end();
    }
    const body = pages[req.url ?? ''];
    res.statusCode = body ? 200 : 404;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(body ? `<!doctype html><title>T ${req.url}</title>${body}` : 'not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated' });\n");
});
afterAll(() => {
  server.close();
  rmSync(join(work, '..'), { recursive: true, force: true }); // the .tmp-e2e-* parent too
});

describe('discover', () => {
  it('normalizes addresses for the crawler', () => {
    expect(normalizeUrl('/a/#x', 'http://h/b')!.href).toBe('http://h/a');
    expect(normalizeUrl('mailto:a@b.c', 'http://h/')).toBeUndefined();
  });

  it('reads --tests-per-page values strictly', () => {
    expect(['auto', '1', 30].map(parseTestsPerPage)).toEqual(['auto', 1, 30]);
    for (const bad of ['', '0', '31', '2.5', '-1', '1e1', 'many', 0, 1.5, null]) expect(parseTestsPerPage(bad), String(bad)).toBeUndefined();
  });

  it('caps the LLM tests per page for a number and for auto, and says the limit in the prompt', async () => {
    const requests: Array<{ system: string; maxTokens: number | undefined }> = [];
    const tests = Array.from({ length: 40 }, (_, i) => ({ title: `Case ${i}`, steps: [{ step: `Click "Item ${i}"` }] }));
    const llm: LLMProvider = {
      id: 'fake:discover',
      async complete(req) {
        requests.push({ system: req.system, maxTokens: req.maxTokens });
        return { text: JSON.stringify({ tests }), model: 'fake:discover', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } };
      },
    };
    const browser = await openBrowser();
    try {
      const run = async (testsPerPage?: 'auto' | number) => {
        const r = await discover({ url: base, browser, maxPages: 1, provider: llm, ...(testsPerPage !== undefined ? { testsPerPage } : {}) });
        return { count: r.llmTests, ...requests.at(-1)! };
      };
      const five = await run(5);
      expect(five).toMatchObject({ count: 5, maxTokens: 2500 });
      expect(five.system).toContain('at most 5 test(s)');
      for (const auto of [await run('auto'), await run()]) {
        expect(auto).toMatchObject({ count: 12, maxTokens: 6000 });
        expect(auto.system).toContain('at most 12');
        expect(auto.system).toContain('complexity');
      }
      expect(await run(1)).toMatchObject({ count: 1, maxTokens: 1500 });
      expect(await run(99)).toMatchObject({ count: 30, maxTokens: 15000 });
    } finally {
      await browser.close();
    }
  }, 120_000);

  it('crawls read-only, skips risky and foreign links, and drafts a suite that compiles and passes without an LLM', async () => {
    const browser = await openBrowser();
    try {
      const r = await discover({ url: base, browser, maxPages: 10 });
      expect(r.pages.map((p) => p.path).sort()).toEqual(['/', '/about', '/contact', '/login']);
      expect(hits.every((h) => h.startsWith('GET '))).toBe(true);
      expect(hits.some((h) => /logout|delete-account|\.pdf/.test(h))).toBe(false);
      expect(r.warnings.join('\n')).toMatch(/\/private: redirects to a login page/);
      expect(r.yaml).toContain('Navigate to /about');
      expect(r.yaml).toContain('The text "About us" is displayed');
      expect(r.yaml).toContain('The text "Your name" is displayed');
      expect(r.yaml).not.toContain('Password'); // a login form is not turned into a test
      expect(r.yaml).toContain('Click "About"');
      expect(() => parseSuite(r.yaml, 'd.yaml')).not.toThrow();

      writeFileSync(join(work, 'suites', 'discovered.yaml'), r.yaml);
      const report = await compileProject({ cwd: work, config: loadConfig(work) });
      expect(report.failed, JSON.stringify(report.suites)).toBe(0);
      const run = await runAndCollectFailures(work);
      expect(run.failures).toHaveLength(0);
    } finally {
      await browser.close();
    }
  }, 180_000);

  it('respects --max-pages and adds LLM suggestions without secrets', async () => {
    process.env.DISCOVER_TEST_PASSWORD = 'hunter2-secret';
    const seen: string[] = [];
    const llm: LLMProvider = {
      id: 'fake:discover',
      async complete(req) {
        seen.push(req.user);
        return { text: JSON.stringify({ tests: [{ title: 'Send a message', steps: [{ step: 'Enter "hi" in the "Message" field' }, { step: 'Click "Send"', expect: ['The text "Thanks" is displayed'] }] }] }), model: 'fake:discover', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } };
      },
    };
    const browser = await openBrowser();
    try {
      const r = await discover({ url: base, browser, maxPages: 2, provider: llm });
      expect(r.pages).toHaveLength(2);
      expect(r.warnings.join('\n')).toMatch(/Stopped after 2 page/);
      expect(r.llmTests).toBe(2);
      expect(r.yaml).toContain('Send a message');
      expect(seen.join('\n')).not.toContain('hunter2-secret');
    } finally {
      await browser.close();
    }
  }, 120_000);
});
