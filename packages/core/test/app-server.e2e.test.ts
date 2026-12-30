import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appReachable } from '../src/preflight.js';
import { startAppServers } from '../src/app-server.js';
import { compileProject, runCi } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';

// An app that only Playwright's `webServer` starts: it is gone as soon as `playwright test` ends.

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-app', `run-${process.pid}`);
let url: string;

/** The app, in a sub folder; "renamed" (a file next to it) breaks the primary locator so healing has work to do. */
const APP = `const { createServer } = require('node:http');
const { existsSync } = require('node:fs');
createServer((_q, res) => {
  const label = existsSync('renamed') ? 'Enter' : 'Login';
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<!doctype html><title>Demo</title><button data-testid="submit" onclick="w.hidden=false">' + label + '</button><p id="w" hidden>Welcome</p>');
}).listen(Number(process.argv[2]), '127.0.0.1');
`;

const SUITE = `suite: App
baseURL: \${APP_URL}
tests:
  - id: A-001
    title: Login shows greeting
    steps:
      - Navigate to /
      - step: Click "Login"
        expect: The text "Welcome" is displayed
`;

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });

beforeAll(async () => {
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  process.env.APP_URL = url;
  mkdirSync(join(work, 'suites'), { recursive: true });
  mkdirSync(join(work, 'app'), { recursive: true });
  writeFileSync(join(work, 'app', 'server.cjs'), APP);
  writeFileSync(join(work, 'suites', 'app.yaml'), SUITE);
  // reuseExistingServer: false and a relative cwd are what a real CI config often has.
  writeFileSync(
    join(work, 'playwright.config.ts'),
    `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'tests/generated',
  use: { actionTimeout: 3000 },
  webServer: { command: 'node server.cjs ${port}', cwd: 'app', url: '${url}', reuseExistingServer: false },
});
`,
  );
  const app = await startAppServers(work);
  try {
    expect((await compileProject({ cwd: work, config: loadConfig(work) })).failed).toBe(0);
  } finally {
    await app.stop();
  }
}, 120_000);

afterAll(() => {
  delete process.env.APP_URL;
  rmSync(join(work, '..'), { recursive: true, force: true });
});

const leftovers = () => readdirSync(join(work, '.q-ace')).filter((n) => n.startsWith('app-'));

describe('healing an app that only webServer starts', () => {
  it('starts the app, keeps it up until stop(), and cleans up', async () => {
    expect(await appReachable(url)).toBe(false);
    const app = await startAppServers(work);
    expect(await appReachable(url)).toBe(true);
    await app.stop();
    expect(await appReachable(url)).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it('q-ace ci --heal apply heals, re-runs green and stops the app', async () => {
    writeFileSync(join(work, 'app', 'renamed'), '');
    const r = await runCi({ cwd: work, config: loadConfig(work), heal: 'apply' });
    expect(r.findings.map((f) => f.status)).toEqual(['healed-fallback']);
    expect(r.outcome).toBe('healed');
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(work, 'tests', 'generated', 'app.spec.ts'), 'utf8')).toContain("getByTestId('submit')");
    expect(await appReachable(url)).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 240_000);

  it('only logs when the app cannot start', async () => {
    const config = join(work, 'broken.config.ts');
    writeFileSync(config, "export default { webServer: { command: 'node no-such-file.cjs', url: 'http://127.0.0.1:1', timeout: 5000 } };\n");
    const log: string[] = [];
    await (await startAppServers(work, ['--config', 'broken.config.ts'], (m) => log.push(m))).stop();
    expect(log.join('\n')).toContain('Could not start the app');
    expect(existsSync(config)).toBe(true);
    expect(leftovers()).toEqual([]);
  }, 60_000);
});
