import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openHistory } from '@q-ace-dev/core';
import { createApp } from '../src/server.js';

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-ui', `run-${process.pid}`);
const publicDir = join(work, 'public');
const TOKEN = 'test-token';

const SUITE = `suite: Demo
tests:
  - id: D-001
    title: Home loads
    tags: [smoke]
    steps:
      - Navigate to /
`;

let app: ReturnType<typeof createApp>['app'];
let jobs: ReturnType<typeof createApp>['jobs'];

const req = (path: string, init: RequestInit & { json?: unknown; host?: string; cookie?: boolean } = {}) => {
  const { json, host, cookie = true, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('host', host ?? '127.0.0.1:4173');
  if (cookie) headers.set('cookie', `qace_token=${TOKEN}`);
  if (json !== undefined) headers.set('content-type', 'application/json');
  return app.request(path, { ...rest, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
};

describe('q-ace ui server', () => {
  beforeAll(() => {
    mkdirSync(join(work, 'suites'), { recursive: true });
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(join(work, 'suites', 'demo.yaml'), SUITE);
    writeFileSync(join(work, 'q-ace.config.json'), JSON.stringify({ suitesDir: 'suites', outDir: 'tests/generated', lockFile: 'q-ace.lock.json' }));
    writeFileSync(join(work, 'secret.txt'), 'outside the suites folder');
    writeFileSync(join(publicDir, 'index.html'), '<h1>ui</h1>');
    const made = createApp({ cwd: work, token: TOKEN, publicDir });
    app = made.app;
    jobs = made.jobs;
  });
  afterAll(() => rmSync(join(root, '.tmp-e2e-ui'), { recursive: true, force: true }));

  it('only answers to a localhost Host header with the token cookie', async () => {
    expect((await req('/api/info', { host: 'evil.example.com' })).status).toBe(403);
    expect((await req('/api/info', { cookie: false })).status).toBe(401);
    expect((await req('/api/info')).status).toBe(200);
    const login = await req('/?token=' + TOKEN, { cookie: false });
    expect(login.status).toBe(302);
    expect(login.headers.get('set-cookie')).toContain('qace_token=' + TOKEN);
    expect(login.headers.get('set-cookie')).toContain('HttpOnly');
    expect((await req('/?token=wrong', { cookie: false })).status).toBe(401);
  });

  it('refuses changes that come from another origin', async () => {
    const bad = await req('/api/validate', { method: 'POST', json: { source: SUITE }, headers: { origin: 'http://evil.example.com' } });
    expect(bad.status).toBe(403);
    const good = await req('/api/validate', { method: 'POST', json: { source: SUITE }, headers: { origin: 'http://127.0.0.1:4173' } });
    expect(good.status).toBe(200);
  });

  it('saves settings to .env and never returns secret values', async () => {
    const put = await req('/api/settings', { method: 'PUT', json: { set: { ANTHROPIC_API_KEY: 'sk-secret-123', BASE_URL: 'http://localhost:3000', MY_TOKEN: 'tok-1' } } });
    expect(put.status).toBe(200);
    const file = readFileSync(join(work, '.env'), 'utf8');
    expect(file).toContain('ANTHROPIC_API_KEY=sk-secret-123');
    const res = await req('/api/settings');
    const text = await res.text();
    expect(text).not.toContain('sk-secret-123');
    expect(text).not.toContain('tok-1');
    const body = JSON.parse(text) as { fields: { key: string; set: boolean; value?: string }[]; custom: { key: string; set: boolean }[] };
    expect(body.fields.find((f) => f.key === 'ANTHROPIC_API_KEY')).toMatchObject({ set: true });
    expect(body.fields.find((f) => f.key === 'BASE_URL')?.value).toBe('http://localhost:3000');
    expect(body.custom).toEqual([expect.objectContaining({ key: 'MY_TOKEN', set: true })]);
    expect((await req('/api/settings', { method: 'PUT', json: { set: { NODE_OPTIONS: '--require x' } } })).status).toBe(422);
    await req('/api/settings', { method: 'PUT', json: { unset: ['ANTHROPIC_API_KEY', 'MY_TOKEN', 'BASE_URL'] } });
    expect(readFileSync(join(work, '.env'), 'utf8')).toBe('');
  });

  it('reads and changes codeStyle in q-ace.config.json without touching the rest', async () => {
    const config = () => JSON.parse(readFileSync(join(work, 'q-ace.config.json'), 'utf8')) as Record<string, unknown>;
    const before = config();
    const env = readFileSync(join(work, '.env'), 'utf8');
    expect(await (await req('/api/settings')).json()).toMatchObject({ codeStyle: 'standard' });
    expect((await req('/api/settings', { method: 'PUT', json: { codeStyle: 'layered' } })).status).toBe(422);
    expect((await req('/api/settings', { method: 'PUT', json: { codeStyle: 'pom' } })).status).toBe(200);
    expect(config()).toEqual({ ...before, codeStyle: 'pom' });
    expect(await (await req('/api/settings')).json()).toMatchObject({ codeStyle: 'pom' });
    expect(readFileSync(join(work, '.env'), 'utf8')).toBe(env);
    writeFileSync(join(work, 'q-ace.config.json'), JSON.stringify(before));
  });

  it('serves the client files and not files outside their folder', async () => {
    expect(await (await req('/')).text()).toContain('<h1>ui</h1>');
    expect((await req('/..%2Fsecret.txt')).status).not.toBe(200);
    expect((await req('/%2e%2e/secret.txt')).status).not.toBe(200);
  });

  it('lists, validates, saves, creates and deletes suites inside the suites folder only', async () => {
    const list = (await (await req('/api/suites')).json()) as { suites: Array<{ file: string; ok: boolean; tags?: string[]; tests?: unknown[] }> };
    expect(list.suites).toHaveLength(1);
    expect(list.suites[0]).toMatchObject({ file: 'demo.yaml', ok: true, tags: ['smoke'] });

    const bad = await req('/api/suite', { method: 'PUT', json: { file: 'demo.yaml', source: 'suite: X\ntests: nope' } });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
    expect(readFileSync(join(work, 'suites', 'demo.yaml'), 'utf8')).toBe(SUITE); // an invalid suite is never written

    const changed = SUITE.replace('Home loads', 'Home page loads');
    expect((await req('/api/suite', { method: 'PUT', json: { file: 'demo.yaml', source: changed } })).status).toBe(200);
    expect(readFileSync(join(work, 'suites', 'demo.yaml'), 'utf8')).toBe(changed);

    expect((await req('/api/suite?file=../secret.txt')).status).toBe(404);
    expect((await req('/api/suite', { method: 'PUT', json: { file: '../escape.yaml', source: SUITE } })).status).toBe(400);
    expect(existsSync(join(work, 'escape.yaml'))).toBe(false);

    const created = await req('/api/suite', { method: 'POST', json: { name: 'Checkout flow' } });
    expect(((await created.json()) as { file: string }).file).toBe('Checkout-flow.yaml');
    expect((await req('/api/suite', { method: 'POST', json: { name: 'Checkout flow' } })).status).toBe(409);
    expect((await req('/api/suite?file=Checkout-flow.yaml', { method: 'DELETE' })).status).toBe(200);
    expect(existsSync(join(work, 'suites', 'Checkout-flow.yaml'))).toBe(false);
  });

  it('renames, moves, duplicates, downloads and uploads suites, with folders', async () => {
    const suites = () => join(work, 'suites');
    const post = (path: string, json: unknown) => req(path, { method: 'POST', json });
    const demo = readFileSync(join(suites(), 'demo.yaml'), 'utf8'); // an earlier test edited it

    // folders: a name with "/" creates them; ".." can never leave the suites folder
    const made = await post('/api/suite', { name: 'auth/loginflow' });
    expect(((await made.json()) as { file: string }).file).toBe('auth/loginflow.yaml');
    expect(existsSync(join(suites(), 'auth', 'loginflow.yaml'))).toBe(true);
    expect((await post('/api/suite', { name: 'auth/loginflow' })).status).toBe(409);
    const clash = await post('/api/suite', { name: 'other/loginflow' }); // generated tests are named after the file name only
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as { error: string }).error).toBe('samebase');
    expect(((await (await post('/api/suite', { name: '../../escape' })).json()) as { file: string }).file).toBe('escape.yaml');
    expect(existsSync(join(work, 'escape.yaml'))).toBe(false);
    rmSync(join(suites(), 'escape.yaml'));

    // rename / move: the old generated tests go away, an emptied folder is removed
    mkdirSync(join(work, 'tests', 'generated'), { recursive: true });
    writeFileSync(join(work, 'tests', 'generated', 'loginflow.spec.ts'), '// old');
    const moved = await post('/api/suite/rename', { file: 'auth/loginflow.yaml', to: 'admin/signin' });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ file: 'admin/signin.yaml', removedGenerated: 1 });
    expect(existsSync(join(suites(), 'admin', 'signin.yaml'))).toBe(true);
    expect(existsSync(join(suites(), 'auth'))).toBe(false);
    expect(existsSync(join(work, 'tests', 'generated', 'loginflow.spec.ts'))).toBe(false);
    expect((await post('/api/suite/rename', { file: 'admin/signin.yaml', to: 'demo' })).status).toBe(409);
    expect((await post('/api/suite/rename', { file: '../secret.txt', to: 'x' })).status).toBe(404);
    expect((await post('/api/suite/rename', { file: 'missing.yaml', to: 'x' })).status).toBe(404);

    // the suite name can change together with the path, or on its own
    const named = await post('/api/suite/rename', { file: 'admin/signin.yaml', to: 'admin/entry', name: 'Coupon: $1 "off"' });
    expect(named.status).toBe(200);
    expect(readFileSync(join(suites(), 'admin', 'entry.yaml'), 'utf8')).toContain('suite: "Coupon: $1 \\"off\\""');
    expect((await post('/api/suite/rename', { file: 'admin/entry.yaml', to: 'admin/entry', name: 'Sign in' })).status).toBe(200);
    expect(readFileSync(join(suites(), 'admin', 'entry.yaml'), 'utf8')).toContain('suite: "Sign in"');
    expect((await post('/api/suite/rename', { file: 'admin/entry.yaml', to: 'admin/signin' })).status).toBe(200);

    // duplicate: the copy gets its own suite name
    const dup = await post('/api/suite/duplicate', { file: 'demo.yaml', to: 'copies/demo-copy' });
    expect(((await dup.json()) as { file: string }).file).toBe('copies/demo-copy.yaml');
    expect(readFileSync(join(suites(), 'copies', 'demo-copy.yaml'), 'utf8')).toContain('suite: demo-copy');
    expect(readFileSync(join(suites(), 'demo.yaml'), 'utf8')).toBe(demo);

    // download: the saved file as an attachment
    const dl = await req('/api/suite/download?file=demo.yaml');
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain('attachment; filename="demo.yaml"');
    expect(await dl.text()).toBe(demo);
    expect((await req('/api/suite/download?file=../secret.txt')).status).toBe(404);

    // upload: only a valid suite is written, never over an existing one
    const bad = await post('/api/suite/upload', { filename: 'broken.yaml', content: 'suite: X\ntests: nope' });
    expect(bad.status).toBe(422);
    expect(existsSync(join(suites(), 'broken.yaml'))).toBe(false);
    expect((await post('/api/suite/upload', { filename: 'notes.txt', content: SUITE })).status).toBe(400);
    const up = await post('/api/suite/upload', { filename: 'Uploaded one.yml', content: SUITE.replace('Demo', 'Up') });
    expect(((await up.json()) as { file: string }).file).toBe('Uploaded-one.yml');
    expect((await post('/api/suite/upload', { filename: 'Uploaded one.yml', content: SUITE })).status).toBe(409);

    for (const f of ['admin', 'copies', 'Uploaded-one.yml']) rmSync(join(suites(), f), { recursive: true, force: true });
    rmSync(join(work, 'tests'), { recursive: true, force: true });
  });

  it('lists test tags with the suite tags and refuses a browser project the config does not declare', async () => {
    const { suites } = (await (await req('/api/suites')).json()) as { suites: { tests: { id: string; tags: string[] }[] }[] };
    expect(suites.flatMap((s) => s.tests).find((x) => x.id === 'D-001')?.tags).toContain('smoke');
    expect(((await (await req('/api/projects')).json()) as { projects: string[] }).projects).toEqual([]);
    const refused = await req('/api/run', { method: 'POST', json: { project: 'firefox' } });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'noProject', project: 'firefox', available: [] });
    expect((await req('/api/run', { method: 'POST', json: { project: 'all' } })).status).toBe(400);
    writeFileSync(join(work, 'playwright.config.ts'), "export default { projects: [{ name: 'firefox', use: {} }, { name: \"webkit\" }] };");
    expect(((await (await req('/api/projects')).json()) as { projects: string[] }).projects).toEqual(['firefox', 'webkit']);
    rmSync(join(work, 'playwright.config.ts'));
  });

  it('imports a CSV test-case table as a suite (preview first, then save)', async () => {
    const csv = ['ID,Title,Step,Expected', 'I-1,Imported,Navigate to /,', ',,Click "Go","Done is displayed"', ''].join(String.fromCharCode(10));
    const body = { filename: 'cases.csv', content: Buffer.from(csv).toString('base64') };
    const preview = (await (await req('/api/import', { method: 'POST', json: body })).json()) as { tests: number; steps: number; file: string; yaml: string; headers: string[] };
    expect(preview).toMatchObject({ tests: 1, steps: 2, file: 'cases.yaml' });
    expect(existsSync(join(work, 'suites', 'cases.yaml'))).toBe(false); // a preview writes nothing
    const saved = await req('/api/import', { method: 'POST', json: { ...body, name: 'Imported cases', save: true } });
    expect(((await saved.json()) as { file: string }).file).toBe('Imported-cases.yaml');
    expect(readFileSync(join(work, 'suites', 'Imported-cases.yaml'), 'utf8')).toContain('id: I-1');
    expect((await req('/api/import', { method: 'POST', json: { ...body, name: 'Imported cases', save: true } })).status).toBe(409);
    const xml = '<suite><name>TR</name><sections><section><name>S</name><cases><case><id>C1</id><title>T</title><custom><steps_separated><step><content>Click Go</content><expected>Done</expected></step></steps_separated></custom></case></cases></section></sections></suite>';
    const tr = (await (await req('/api/import', { method: 'POST', json: { filename: 'tr.xml', content: Buffer.from(xml).toString('base64') } })).json()) as { format: string; tests: number; headers: unknown[] };
    expect(tr).toMatchObject({ format: 'testrail-xml', tests: 1, headers: [] });
    expect((await req('/api/import', { method: 'POST', json: { filename: 'x.exe', content: 'AA==' } })).status).toBe(400);
    expect((await req('/api/import', { method: 'POST', json: { filename: 'x.csv', content: Buffer.from('A,B' + String.fromCharCode(10) + '1,2' + String.fromCharCode(10)).toString('base64') } })).status).toBe(422);
  });

  it('reads history, flaky tests and insights from the SQLite file', async () => {
    const empty = (await (await req('/api/history')).json()) as { runs: unknown[] };
    expect(empty.runs).toEqual([]);
    const store = openHistory(join(work, '.q-ace', 'history.db'));
    const r = (status: 'passed' | 'failed' | 'flaky') => ({ testKey: 'D-001 Home loads', testId: 'D-001', status, retries: status === 'flaky' ? 1 : 0, durationMs: 100, codeHash: 'h' });
    store.addRun({ startedAt: '2026-01-01T00:00:00Z', durationMs: 1, source: 'test', results: [r('passed')] });
    const id = store.addRun({ startedAt: '2026-01-02T00:00:00Z', durationMs: 1, source: 'test', results: [r('flaky')] });
    store.close();
    const hist = (await (await req('/api/history')).json()) as { runs: Array<{ id: number }> };
    expect(hist.runs).toHaveLength(2);
    const one = (await (await req('/api/history/run?id=' + id)).json()) as { results: Array<{ status: string }> };
    expect(one.results[0]!.status).toBe('flaky');
    const flaky = (await (await req('/api/flaky')).json()) as { flaky: Array<{ testKey: string }> };
    expect(flaky.flaky.map((f) => f.testKey)).toEqual(['D-001 Home loads']);
    const insights = (await (await req('/api/insights?lang=he')).json()) as { lang: string; runs: unknown[] };
    expect(insights).toMatchObject({ lang: 'he' });
    expect(insights.runs).toHaveLength(1);
    expect((await req('/api/insights/llm', { method: 'POST' })).status).toBe(409); // no API key in the test environment
  });

  it('discovers an app read-only, previews a draft and saves it once', async () => {
    const hits: string[] = [];
    const site = createServer((rq, rs) => {
      hits.push(`${rq.method} ${rq.url}`);
      rs.setHeader('content-type', 'text/html');
      rs.end(rq.url === '/' ? '<title>Home</title><h1>Hi there</h1><a href="/b">Other</a>' : '<title>B</title><h1>Page B</h1>');
    });
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    try {
      expect((await req('/api/discover', { method: 'POST', json: { url: 'file:///etc/passwd' } })).status).toBe(400);
      const res = await req('/api/discover', { method: 'POST', json: { url, maxPages: 5 } });
      expect(res.status).toBe(200);
      const draft = (await res.json()) as { yaml: string; pages: number; tests: number };
      expect(draft.pages).toBe(2);
      expect(draft.yaml).toContain('Navigate to /b');
      expect(hits.every((h) => h.startsWith('GET '))).toBe(true);
      const saved = await req('/api/discover/save', { method: 'POST', json: { yaml: draft.yaml } });
      expect(saved.status).toBe(200);
      expect(existsSync(join(work, 'suites', 'discovered.yaml'))).toBe(true);
      expect((await req('/api/discover/save', { method: 'POST', json: { yaml: draft.yaml } })).status).toBe(409);
      expect((await req('/api/discover/save', { method: 'POST', json: { yaml: 'suite: x' } })).status).toBe(422);
      rmSync(join(work, 'suites', 'discovered.yaml'));
    } finally {
      site.close();
    }
  }, 60_000);

  it('rejects a bad testsPerPage for discover', async () => {
    for (const testsPerPage of [0, 31, 2.5, -1, '5', 'many', null]) {
      const res = await req('/api/discover', { method: 'POST', json: { url: 'http://127.0.0.1:1/', testsPerPage } });
      expect(res.status, JSON.stringify(testsPerPage)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('testsPerPage');
    }
  });

  it('splits a specification without an LLM, validates the request and saves a draft', async () => {
    const text = '# Shop\n\n## REQ-1 Sign in\nA user signs in.\n';
    const parsed = (await (await req('/api/spec/parse', { method: 'POST', json: { text } })).json()) as { title: string; requirements: Array<{ id: string }> };
    expect(parsed.title).toBe('Shop');
    expect(parsed.requirements.map((r) => r.id)).toEqual(['REQ-1']);
    const code = async (path: string, json: unknown) => {
      const res = await req(path, { method: 'POST', json });
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    expect(await code('/api/spec/parse', { text: '  ' })).toEqual([400, 'specText']);
    expect(await code('/api/spec/generate', { text, testsPerRequirement: 31 })).toEqual([400, 'testsPerRequirement']);
    expect(await code('/api/spec/generate', { text, baseURL: 'ftp://x' })).toEqual([400, 'baseURL']);
    expect(await code('/api/spec/generate', { text })).toEqual([422, 'no-llm']); // no API key in the test environment
    expect((await req('/api/spec/status?id=none')).status).toBe(404);
    const upload = (filename: string, body: string) => req('/api/spec/read', { method: 'POST', json: { filename, content: Buffer.from(body).toString('base64') } });
    expect(await (await upload('a.md', '# T')).json()).toEqual({ text: '# T', extracted: false });
    expect((await upload('a.exe', 'x')).status).toBe(400);
    expect((await upload('a.docx', 'x')).status).toBe(422);

    const yaml = '# Coverage\nsuite: Draft\ntests:\n  - id: SPEC-001\n    title: t\n    steps:\n      - Navigate to /\n';
    const saved = await req('/api/spec/save', { method: 'POST', json: { yaml, file: 'from-doc', name: 'Final', tags: 'smoke' } });
    expect(saved.status).toBe(200);
    const written = readFileSync(join(work, 'suites', 'from-doc.yaml'), 'utf8');
    expect(written).toContain('# Coverage');
    expect(written).toContain('suite: Final');
    expect(written).toContain('smoke');
    rmSync(join(work, 'suites', 'from-doc.yaml'));
  });

  it('drafts API tests from an API description and saves them', async () => {
    const text = JSON.stringify({ openapi: '3.0.0', info: { title: 'Shop' }, paths: { '/a': { get: { responses: { 200: {} } }, delete: { responses: { 204: {} } } } } });
    type Preview = { yaml: string; tests: number; title: string; operations: Array<{ key: string; write: boolean }>; error?: string };
    const preview = async (json: Record<string, unknown>) => {
      const res = await req('/api/openapi/preview', { method: 'POST', json: { text, ...json } });
      return { status: res.status, ...((await res.json()) as Preview) };
    };
    const first = await preview({});
    expect([first.title, first.tests, first.operations.map((o) => o.key)]).toEqual(['Shop', 1, ['GET /a', 'DELETE /a']]);
    expect(first.yaml).not.toContain('method: DELETE');
    expect((await preview({ includeWrites: true })).yaml).toContain('method: DELETE');
    expect((await preview({ only: [], includeWrites: true })).tests).toBe(0); // nothing ticked is not "everything"
    expect(await preview({ text: ' ' })).toMatchObject({ status: 400, error: 'openapiText' });
    expect(await preview({ baseURL: 'ftp://x' })).toMatchObject({ status: 400, error: 'baseURL' });
    expect((await preview({ text: 'a: 1' })).status).toBe(422);
    expect((await req('/api/openapi/fetch', { method: 'POST', json: { url: 'file:///etc/passwd' } })).status).toBe(400);

    const saved = await req('/api/openapi/save', { method: 'POST', json: { yaml: first.yaml, file: 'from-api' } });
    expect(saved.status).toBe(200);
    expect(readFileSync(join(work, 'suites', 'from-api.yaml'), 'utf8')).toBe(first.yaml);
    rmSync(join(work, 'suites', 'from-api.yaml'));
  });

  it('applies or rejects healing proposals', async () => {
    expect(((await (await req('/api/heal')).json()) as { report: unknown }).report).toBeNull();
    mkdirSync(join(work, '.q-ace', 'heal'), { recursive: true });
    const report = {
      createdAt: '2026-01-01T00:00:00Z',
      mode: 'suggest',
      findings: [{ testId: 'D-001', stepIndex: 1, kind: 'locator', status: 'unresolved', reason: 'x', error: 'y' }],
    };
    writeFileSync(join(work, '.q-ace', 'heal', 'latest.json'), JSON.stringify(report));
    const res = await req('/api/heal/decide', { method: 'POST', json: { items: [{ testId: 'D-001', stepIndex: 1 }], decision: 'reject' } });
    const after = (await res.json()) as { report: { findings: Array<{ rejected?: boolean }> } };
    expect(after.report.findings[0]!.rejected).toBe(true);
    expect((await req('/api/heal/decide', { method: 'POST', json: { items: [], decision: 'maybe' } })).status).toBe(400);
  });

  it('keeps in-run suggestions out of latest.json and marks them in inrun.json when decided', async () => {
    const heal = join(work, '.q-ace', 'heal');
    rmSync(join(heal, 'latest.json'), { force: true });
    const target = { primary: { by: 'role', role: 'button', name: 'Old' }, fallbacks: [{ by: 'role', role: 'button', name: 'New' }] };
    writeFileSync(join(work, 'q-ace.lock.json'), JSON.stringify({ version: 1, steps: { h1: { actions: [{ type: 'click', target }], compiledAt: '2026-01-01T00:00:00Z' } } }));
    writeFileSync(join(heal, 'inrun.json'), JSON.stringify({ items: [{ hash: 'h1', index: 0, used: 0, testId: 'IR-001', tests: ['IR-001'], seenAt: '2026-01-01T00:00:00Z', suite: 'suites/demo.yaml', stepTitle: 'Click', stepIndex: 1 }] }));
    const first = (await (await req('/api/heal')).json()) as { report: { findings: Array<{ testId: string; inRun?: boolean; rejected?: boolean }> } };
    expect(first.report.findings.map((f) => f.testId)).toEqual(['IR-001']);
    const res = await req('/api/heal/decide', { method: 'POST', json: { items: [{ testId: 'IR-001', stepIndex: 1 }], decision: 'reject' } });
    const after = (await res.json()) as { report: { findings: Array<{ rejected?: boolean }> } };
    expect(after.report.findings).toHaveLength(1); // not duplicated
    expect(after.report.findings[0]!.rejected).toBe(true);
    expect(existsSync(join(heal, 'latest.json'))).toBe(false); // an in-run suggestion is never copied into the last-run report
    expect(JSON.parse(readFileSync(join(heal, 'inrun.json'), 'utf8')).items[0].rejected).toBe(true);
    rmSync(join(heal, 'inrun.json'));
    rmSync(join(work, 'q-ace.lock.json'));
  });

  it('creates a suite with its own name, file, address and tags, in any language', async () => {
    const post = (json: unknown) => req('/api/suite', { method: 'POST', json });
    const r = await post({ name: 'Login: happy path', file: 'auth/login-ok', baseURL: 'https://shop.example.com', tags: 'smoke, @regression' });
    expect(((await r.json()) as { file: string }).file).toBe('auth/login-ok.yaml');
    const text = readFileSync(join(work, 'suites', 'auth', 'login-ok.yaml'), 'utf8');
    expect(text).toContain('suite: "Login: happy path"');
    expect(text).toContain('baseURL: "https://shop.example.com"');
    expect(text).toContain('tags: ["smoke", "regression"]');
    expect((await req('/api/suite')).status).toBe(404); // sanity: no file given
    expect((await post({ name: 'x', file: 'bad-url', baseURL: 'javascript:alert(1)' })).status).toBe(400);
    const he = await post({ name: 'כניסה למערכת' });
    expect(((await he.json()) as { file: string }).file).toBe('כניסה-למערכת.yaml');
    expect((await post({ name: '***' })).status).toBe(400);
    rmSync(join(work, 'suites', 'auth'), { recursive: true, force: true });
    rmSync(join(work, 'suites', 'כניסה-למערכת.yaml'));
  });

  it('refuses to run a suite that has no generated tests yet', async () => {
    const r = await req('/api/run', { method: 'POST', json: { suite: 'demo.yaml' } });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe('notCompiled');
    const several = await req('/api/run', { method: 'POST', json: { suites: ['demo.yaml'] } });
    expect(((await several.json()) as { error: string }).error).toBe('notCompiled');
  });

  it('runs a Playwright job and streams its output', async () => {
    mkdirSync(join(work, 'tests', 'generated'), { recursive: true });
    writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', reporter: [['list']] });\n");
    writeFileSync(join(work, 'tests', 'generated', 'a.spec.ts'), "import { test, expect } from '@playwright/test';\ntest('T-001 passes', async () => { expect(1).toBe(1); });\n");
    const started = await req('/api/run', { method: 'POST', json: {} });
    expect(started.status).toBe(200);
    const { id } = (await started.json()) as { id: string };
    expect((await req('/api/run', { method: 'POST', json: {} })).status).toBe(409); // one job at a time
    const events = await (await req('/api/jobs/' + id + '/events')).text();
    expect(events).toContain('event: output');
    expect(events).toContain('T-001 passes');
    expect(events).toContain('event: status');
    expect(jobs.get(id)!.status).toBe('passed');
    expect(existsSync(join(work, 'playwright.q-ace.config.ts'))).toBe(false);
  }, 60_000);

  it('does not leave files outside the project', () => {
    expect(statSync(join(work, 'secret.txt')).isFile()).toBe(true);
    expect(readdirSync(work)).not.toContain('escape.yaml');
  });
});

describe('client sources', () => {
  const client = resolve(import.meta.dirname, '..', 'client');
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  const js = walk(client).filter((f) => f.endsWith('.js'));
  const en = JSON.parse(readFileSync(join(client, 'locales', 'en.json'), 'utf8')) as Record<string, string>;
  const he = JSON.parse(readFileSync(join(client, 'locales', 'he.json'), 'utf8')) as Record<string, string>;

  it('never uses the browser dialogs', () => {
    for (const f of js) expect(readFileSync(f, 'utf8'), f).not.toMatch(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(|beforeunload/);
  });

  it('has the same keys in English and Hebrew', () => {
    expect(Object.keys(he).sort()).toEqual(Object.keys(en).sort());
    for (const [k, v] of Object.entries(he)) expect(v.trim(), k).not.toBe('');
  });

  it('has every string the client asks for', () => {
    const used = new Set<string>();
    for (const f of js) for (const m of readFileSync(f, 'utf8').matchAll(/\bt\('([a-zA-Z0-9_.-]+)'/g)) used.add(m[1]!);
    const missing = [...used].filter((k) => !(k in en) && !Object.keys(en).some((e) => k.endsWith('.') && e.startsWith(k)));
    expect(missing).toEqual([]);
  });

  it('uses logical Tailwind utilities instead of left/right ones', () => {
    for (const f of js) expect(readFileSync(f, 'utf8'), f).not.toMatch(/['" ](?:ml|mr|pl|pr)-\d|['" ](?:left|right)-\d|text-(?:left|right)['" ]/);
  });
});
