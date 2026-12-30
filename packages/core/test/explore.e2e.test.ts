import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discover, openBrowser } from '../src/compile/index.js';
import type { LLMProvider, LLMRequest } from '../src/llm/types.js';
import { parseSuite } from '../src/load.js';

// A tiny to-do app, nothing like the demo shop: one form that adds a task, and a "Delete all" button.
let server: Server;
let base = '';
const hits: string[] = [];
const page = (body: string) => `<!doctype html><title>Todo</title><h1>Tasks</h1>${body}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const form = '<form action="/add"><label>New task <input name="t"></label><button>Add task</button></form><form method="post" action="/wipe"><button>Delete all</button></form>';
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/add') return res.end(page(`<p role="status">Task added</p><ul><li>${url.searchParams.get('t')}</li></ul>${form}`));
    res.end(page(form));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const refOf = (r: LLMRequest, role: string, name: string) => new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(r.user)![1]!;

/** Plays a model: tries the forbidden button, then adds a task, claims one true and one invented result, then stops. */
function scripted(requests: LLMRequest[]): LLMProvider {
  let turn = 0;
  return {
    id: 'scripted',
    async complete(r) {
      requests.push(r);
      const replies = [
        () => ({ title: 'Add a task', action: { type: 'click', ref: refOf(r, 'button', 'Delete all') } }),
        () => ({ action: { type: 'fill', ref: refOf(r, 'textbox', 'New task'), value: 'Buy milk' } }),
        () => ({ action: { type: 'click', ref: refOf(r, 'button', 'Add task') } }),
        () => ({ title: 'Add a task', expect: ['Task added', 'This text is not there'], done: true }),
        () => ({ stop: true }),
      ];
      const reply = replies[Math.min(turn++, replies.length - 1)]!();
      return { text: JSON.stringify(reply), usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: true }, model: 'x' };
    },
  };
}

describe('discover with flow exploration', () => {
  it('writes a test from the actions really performed, refuses destructive ones and drops invented results', async () => {
    const browser = await openBrowser();
    try {
      const requests: LLMRequest[] = [];
      hits.length = 0;
      const r = await discover({ url: base, browser, provider: scripted(requests), explore: { maxFlows: 3 } });
      const flow = parseSuite(r.yaml, 'd.yaml').tests.filter((t) => t.tags.includes('flow'));
      expect(flow).toHaveLength(1);
      expect(flow[0]!.title).toBe('Add a task');
      expect(flow[0]!.steps).toEqual([
        'Navigate to /',
        'Enter "Buy milk" in the "New task" field',
        { step: 'Click "Add task"', expect: ['The text "Task added" is displayed'] },
      ].map((s) => (typeof s === 'string' ? s : expect.objectContaining({ step: s.step }))));
      expect(r.yaml).not.toContain('This text is not there');
      expect(hits.some((h) => h.includes('/wipe'))).toBe(false);
      expect(requests[1]!.user).toContain('not allowed');
      expect(r.yaml).toContain('recorded by really performing them');
    } finally {
      await browser.close();
    }
  }, 90000);

  it('needs an LLM', async () => {
    await expect(discover({ url: base, explore: {} })).rejects.toThrow('needs an LLM');
  });
});
