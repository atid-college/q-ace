import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import { fromOpenApi, readOpenApiSource } from '../src/openapi.js';

const DOC = {
  openapi: '3.0.0',
  info: { title: 'Local shop' },
  servers: [{ url: '/api' }],
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  security: [{ bearer: [] }],
  paths: {
    '/items': {
      get: {
        parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string', example: 'blue & white' } }],
        responses: { 200: { content: { 'application/json': { schema: { type: 'object', required: ['items', 'total'] } } } } },
      },
      post: {
        requestBody: { required: true, content: { 'application/json': { example: { name: 'Cup' } } } },
        responses: { 201: { content: { 'application/json': { schema: { type: 'object', required: ['id'] } } } } },
      },
    },
    '/items/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, example: 'a b' }], responses: { 200: { content: { 'text/plain': {} } } } } },
  },
};

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-openapi', `run-${process.pid}`);
const server: { s?: Server } = {};
const seen: string[] = [];

beforeAll(async () => {
  process.env.API_TOKEN = 'tok-openapi-secret';
  server.s = createServer((req, res) => {
    const send = (code: number, body: string, type = 'application/json; charset=utf-8') => {
      res.statusCode = code;
      res.setHeader('content-type', type);
      res.end(body);
    };
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/openapi.json') return send(200, JSON.stringify(DOC));
      seen.push(`${req.method} ${req.url} ${raw}`);
      if (req.headers.authorization !== 'Bearer tok-openapi-secret') return send(401, '{}');
      if (req.method === 'GET' && req.url === '/api/items?q=blue%20%26%20white') return send(200, '{"items":[],"total":0}');
      if (req.method === 'POST' && req.url === '/api/items' && (JSON.parse(raw) as { name?: string }).name === 'Cup') return send(201, '{"id":1}');
      if (req.method === 'GET' && req.url === '/api/items/a%20b') return send(200, 'found', 'text/plain');
      return send(404, '{}');
    });
  });
  await new Promise<void>((r) => server.s!.listen(0, '127.0.0.1', r));
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated' });\n");
}, 60_000);

afterAll(() => {
  server.s?.close();
  rmSync(join(work, '..'), { recursive: true, force: true });
});

describe('a suite drafted from an API description', () => {
  it('is downloaded, compiles without an LLM and passes against the server', async () => {
    const address = `http://127.0.0.1:${(server.s!.address() as AddressInfo).port}`;
    const source = await readOpenApiSource(`${address}/openapi.json`);
    const draft = fromOpenApi(source);
    expect(draft.baseURL).toBe(`${address}/api`);
    expect(draft.tests).toBe(2);
    writeFileSync(join(work, 'suites', 'shop.yaml'), draft.yaml);

    const report = await compileProject({ cwd: work, config: loadConfig(work) });
    expect(report.failed, JSON.stringify(report.suites)).toBe(0);
    expect(seen.some((s) => s.startsWith('POST'))).toBe(false); // nothing that changes data was sent
    expect(readFileSync(join(work, 'tests', 'generated', 'shop.spec.ts'), 'utf8')).not.toContain('tok-openapi-secret');
    const r = await runAndCollectFailures(work);
    expect(r.failures).toHaveLength(0);
    expect(r.passed).toBe(true);

    writeFileSync(join(work, 'suites', 'shop.yaml'), fromOpenApi({ ...source, includeWrites: true }).yaml);
    const withWrites = await compileProject({ cwd: work, config: loadConfig(work) });
    expect(withWrites.failed, JSON.stringify(withWrites.suites)).toBe(0);
    expect((await runAndCollectFailures(work)).passed).toBe(true);
    expect(seen.filter((s) => s.startsWith('POST /api/items {"name":"Cup"}')).length).toBeGreaterThan(0);
  }, 180_000);

  it('explains a failed download', async () => {
    const port = (server.s!.address() as AddressInfo).port;
    await expect(readOpenApiSource(`http://127.0.0.1:${port}/nothing`)).rejects.toThrow('answered 401');
    await expect(readOpenApiSource(`http://user:pw@127.0.0.1:${port}/openapi.json`)).rejects.toThrow('user name or password');
  });
});
