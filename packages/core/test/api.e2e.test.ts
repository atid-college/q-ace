import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject, healAll, openBrowser } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import { readLock } from '../src/lock.js';

let userName = 'Dana';
const server: { s?: Server } = {};

const SUITE = `suite: Api
baseURL: \${BASE_URL}
tests:
  - id: A-001
    title: Login by API, then use the token
    data:
      rows:
        - email: dana@example.com
    steps:
      - api:
          method: POST
          url: /api/login
          json:
            email: "{{email}}"
            password: \${API_PASSWORD}
          expect:
            status: 200
            headers:
              content-type: json
            json:
              user.name: Dana
              token: { exists: true }
              items.0.id: 5
              tags: { contains: smoke }
          save:
            token: token
            orderId: items.0.id
      - api:
          url: /api/orders/{{orderId}}
          headers:
            Authorization: Bearer {{token}}
          expect:
            json:
              status: paid
      - api:
          url: /api/missing
          expect:
            status: 404
      - step: Navigate to /home
        expect: The text "Welcome" is displayed
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-api', `run-${process.pid}`);

beforeAll(async () => {
  process.env.API_PASSWORD = 'pw-secret-1';
  server.s = createServer((req, res) => {
    const send = (code: number, body: unknown, type = 'application/json') => {
      res.statusCode = code;
      res.setHeader('content-type', type);
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/api/login' && req.method === 'POST') {
        const b = JSON.parse(raw || '{}') as { email?: string; password?: string };
        if (b.email !== 'dana@example.com' || b.password !== 'pw-secret-1') return send(401, { error: 'bad credentials' });
        return send(200, { token: 'tok-123', user: { name: userName }, items: [{ id: 5 }], tags: ['smoke', 'api'] });
      }
      if (req.url === '/api/orders/5') return req.headers.authorization === 'Bearer tok-123' ? send(200, { status: 'paid' }) : send(401, { error: 'no' });
      if (req.url === '/api/missing') return send(404, { error: 'nope' });
      if (req.url === '/home') return send(200, '<!doctype html><title>Home</title><h1>Welcome</h1>', 'text/html; charset=utf-8');
      return send(404, { error: 'unknown' });
    });
  });
  await new Promise<void>((r) => server.s!.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(server.s!.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'api.yaml'), SUITE);
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated' });\n");
}, 60_000);

afterAll(() => {
  server.s?.close();
  rmSync(join(work, '..'), { recursive: true, force: true }); // the .tmp-e2e-* parent too
});

describe('API steps', () => {
  it('compiles without an LLM, keeps secrets out of the generated code, and the code runs', async () => {
    const report = await compileProject({ cwd: work, config: loadConfig(work) });
    expect(report.failed, JSON.stringify(report.suites)).toBe(0);
    const code = readFileSync(join(work, 'tests', 'generated', 'api.spec.ts'), 'utf8');
    expect(code).toContain("await page.request.fetch('/api/login', { method: 'POST', data: { 'email': interpolate('{{email}}', data), 'password': env('API_PASSWORD') } });");
    expect(code).toContain("data['token'] = jsonPath(body, 'token');");
    expect(code).toContain("expect(jsonPath(body, 'user.name'), 'response user.name').toEqual('Dana');");
    expect(code).toContain("'Authorization': 'Bearer ' + interpolate('{{token}}', data)");
    expect(code).not.toContain('pw-secret-1');
    expect(readFileSync(join(work, 'q-ace.lock.json'), 'utf8')).not.toContain('pw-secret-1');
    const r = await runAndCollectFailures(work);
    expect(r.failures).toHaveLength(0);
    expect(r.passed).toBe(true);
  }, 120_000);

  it('keeps a test whose API check does not hold: the code says what the YAML says and fails when run', async () => {
    const failing = join(work, 'failing');
    mkdirSync(join(failing, 'suites'), { recursive: true });
    writeFileSync(join(failing, 'suites', 'bad.yaml'), 'suite: Bad\nbaseURL: ${BASE_URL}\ntests:\n  - id: B-001\n    title: Wrong status\n    steps:\n      - api: { url: /api/missing, expect: { status: 201 } }\n      - step: Navigate to /home\n        expect: The text "Goodbye" is displayed\n');
    const report = await compileProject({ cwd: failing, config: loadConfig(failing) });
    expect(report.failed).toBe(1);
    expect(report.suites[0]!.tests[0]!.message).toContain('expected status 201, got 404');
    const code = readFileSync(join(failing, 'tests', 'generated', 'bad.spec.ts'), 'utf8');
    expect(code).toContain('expect(res.status()).toBe(201);');
    expect(code).toContain("getByText('Goodbye')");
    expect(code).not.toContain('could not compile');
  }, 120_000);

  it('is cached: a second compile changes nothing and needs no browser step', async () => {
    const before = JSON.stringify(readLock(join(work, 'q-ace.lock.json')));
    const report = await compileProject({ cwd: work, config: loadConfig(work), frozen: true });
    expect(report.failed).toBe(0);
    expect(JSON.stringify(readLock(join(work, 'q-ace.lock.json')))).toBe(before);
  }, 60_000);

  it('reports a wrong response as an assertion that is never healed', async () => {
    userName = 'Bob';
    const { failures } = await runAndCollectFailures(work);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.kind).toBe('assertion');
    expect(failures[0]!.message).toContain('user.name');
    const browser = await openBrowser();
    try {
      const findings = await healAll({ cwd: work, config: loadConfig(work), browser, provider: undefined, failures, mode: 'suggest' });
      expect(findings[0]!.status).toBe('skipped');
      expect(findings[0]!.patch).toBeUndefined();
    } finally {
      await browser.close();
    }
  }, 120_000);

  it('fails the compile when the response does not match', async () => {
    userName = 'Bob';
    rmSync(join(work, 'q-ace.lock.json'));
    const report = await compileProject({ cwd: work, config: loadConfig(work) });
    expect(report.failed).toBe(1);
    expect(report.suites[0]!.tests[0]!.message).toContain('expected user.name to be "Dana"');
  }, 120_000);
});
