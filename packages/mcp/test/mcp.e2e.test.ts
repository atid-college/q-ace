import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveStdio, Workspace, INSTRUCTIONS } from '../src/index.js';

const PAGE = `<!doctype html><title>Demo</title><h1>Sign in</h1>
<form id="f"><label>Email <input name="email" type="email"></label>
<button type="submit">Login</button></form>
<div id="home" hidden><p>Welcome</p><button id="out">Log out</button></div>
<script>
const f = document.getElementById('f'), home = document.getElementById('home');
f.addEventListener('submit', (e) => { e.preventDefault(); f.hidden = true; home.hidden = false; });
document.getElementById('out').addEventListener('click', () => { home.hidden = true; f.hidden = false; });
</script>`;

const SUITE = `suite: Login
baseURL: \${BASE_URL}
tests:
  - id: TC-001
    title: Log out
    steps:
      - Navigate to /login
      - Enter "dana@example.com" in the email field
      - Click "Login"
      - step: Log out of the application
        expect: The login form is shown again
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-mcp', `run-${process.pid}`);
let server: Server;
let ws: Workspace;

const ref = (text: string, re: RegExp) => {
  const m = re.exec(text);
  if (!m) throw new Error(`no match for ${re} in:\n${text}`);
  return m[1]!;
};

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'login.yaml'), SUITE);
  ws = new Workspace({ cwd: work });
});

afterAll(async () => {
  await ws.close();
  server.close();
  rmSync(join(work, '..'), { recursive: true, force: true }); // the .tmp-e2e-* parent too
});

describe('MCP server', () => {
  it('speaks JSON-RPC over stdio', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Array<Record<string, any>> = [];
    output.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    const done = serveStdio({ name: 'q-ace', version: '0', instructions: INSTRUCTIONS }, ws, input, output);
    const send = (o: object) => input.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_pending_steps', arguments: {} } });
    send({ jsonrpc: '2.0', id: 4, method: 'nope' });
    input.end();
    await done;
    expect(lines).toHaveLength(4); // the notification gets no reply
    expect(lines[0]!.result.protocolVersion).toBe('2025-06-18');
    expect(lines[1]!.result.tools.map((t: { name: string }) => t.name)).toContain('start_test');
    expect(lines[1]!.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['get_failures', 'start_heal', 'apply_heal']));
    expect(lines[2]!.result.content[0].text).toContain('TC-001');
    expect(lines[3]!.error.code).toBe(-32601);
  });

  it('compiles a test with the agent as the LLM, verifying and retrying', async () => {
    const start = await ws.callTool('start_test', { file: 'suites/login.yaml', test: 'TC-001' });
    expect(start.isError).toBeUndefined();
    expect(start.text).toContain('question type: actions');
    expect(start.text).toContain('RULES FOR YOUR ANSWER');
    expect(start.text).toContain('STEP: Log out of the application');

    // A wrong answer is rejected with feedback; the same question comes back.
    const bad = await ws.callTool('try_actions', { actions: [{ type: 'click', ref: 'e999' }] });
    expect(bad.text).toContain('PREVIOUS ATTEMPT FAILED');
    // Answering with the wrong tool is refused without consuming the question.
    expect((await ws.callTool('try_assertions', { assertions: [] })).isError).toBe(true);

    const logout = ref(bad.text, /button "Log out" \[ref=(e\d+)\]/);
    const next = await ws.callTool('try_actions', { actions: [{ type: 'click', ref: logout }] });
    expect(next.text).toContain('question type: assertions');
    expect(next.text).toContain('RULES FOR YOUR ANSWER'); // shown once per phase
    const login = ref(next.text, /button "Login" \[ref=(e\d+)\]/);
    const done = await ws.callTool('try_assertions', { assertions: [{ type: 'visible', ref: login, for: 1 }] });
    expect(done.isError).toBeUndefined();
    expect(done.text).toContain('compiled');

    const spec = join(work, 'tests', 'generated', 'login.spec.ts');
    expect(existsSync(spec)).toBe(true);
    expect(readFileSync(spec, 'utf8')).toContain("test.step('Log out of the application'");
    expect(existsSync(join(work, 'q-ace.lock.json'))).toBe(true);
    const usage = readFileSync(join(work, '.q-ace', 'usage.jsonl'), 'utf8');
    expect(usage).toContain('"estimated":true');
  }, 120_000);

  it('reports an already compiled test without a browser question', async () => {
    const r = await ws.callTool('start_test', { file: 'suites/login.yaml', test: 'TC-001' });
    expect(r.text).toContain('already compiled');
  });
});
