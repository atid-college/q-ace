import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import type { LLMProvider } from '../src/llm/types.js';
import { readLock } from '../src/lock.js';

// A placeholder-only field (its accessible name is an aria-label that differs from the placeholder)
// and a repeated list item: neither may need the LLM for locating, and neither may use .nth().
const PAGE = `<!doctype html><title>Todos</title><h1>todos</h1>
<input aria-label="New Todo Input" placeholder="What needs to be done?">
<input aria-label="Search box" placeholder="Search todos">
<ul>
  <li><input type="checkbox" aria-label="Toggle Todo" data-testid="todo-item-toggle"><label>Buy milk</label></li>
  <li><input type="checkbox" aria-label="Toggle Todo" data-testid="todo-item-toggle"><label>Walk the dog</label></li>
  <li><input type="checkbox" aria-label="Toggle Todo" data-testid="todo-item-toggle"><label>Call mom</label></li>
</ul>`;

const SUITE = `suite: Todos
baseURL: \${BASE_URL}
tests:
  - id: TC-100
    title: Todo list
    priority: high
    steps:
      - Navigate to /todos
      - Enter "Water the plants" in the "What needs to be done?" field
      - Mark "Walk the dog" as completed
`;

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-det', `run-${process.pid}`);
let server: Server;

describe('deterministic matching (real browser, scripted LLM)', () => {
  const prompts: string[] = [];
  const llm: LLMProvider = {
    id: 'fake:test-model',
    async complete(req) {
      prompts.push(req.user);
      // The checkbox that sits right before the "Walk the dog" label in the snapshot.
      const m = /checkbox "Toggle Todo" \[ref=(e\d+)\][^\n]*\n[^\n]*Walk the dog/.exec(req.user);
      if (!m) throw new Error(`fake LLM: checkbox not found in:\n${req.user}`);
      return {
        text: JSON.stringify({ actions: [{ type: 'check', ref: m[1] }] }),
        model: 'fake:test-model',
        usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0, estimated: false },
      };
    },
  };

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mkdirSync(join(work, 'suites'), { recursive: true });
    writeFileSync(join(work, 'suites', 'todos.yaml'), SUITE);
    process.env.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(join(root, '.tmp-e2e-det'), { recursive: true, force: true });
  });

  it('matches a placeholder-only field without the LLM and scopes a repeated item by its text', async () => {
    const report = await compileProject({ cwd: work, config: loadConfig(work), provider: llm });
    expect(report.failed, JSON.stringify(report.suites)).toBe(0);
    // Navigate + fill are deterministic; only "Mark ... as completed" reaches the LLM.
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('STEP: Mark "Walk the dog" as completed');
    expect(report.stats.deterministicSteps).toBe(2);
    expect(report.stats.llmSteps).toBe(1);

    const spec = readFileSync(join(work, 'tests/generated/todos.spec.ts'), 'utf8');
    expect(spec).toContain("getByRole('textbox', { name: 'New Todo Input', exact: true })");
    expect(spec).toContain("getByRole('listitem').filter({ hasText: 'Walk the dog' })");
    expect(spec).not.toContain('.nth(');

    const lock = JSON.stringify(readLock(join(work, 'q-ace.lock.json')));
    expect(lock).toContain('"by":"within"');
  }, 120_000);
});
