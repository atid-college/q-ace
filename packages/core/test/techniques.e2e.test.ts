import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discover, fromSpec, openBrowser, parseTechniques, techniquePrompt, techniqueTag } from '../src/compile/index.js';
import type { LLMProvider, LLMRequest } from '../src/llm/types.js';
import { parseSuite } from '../src/load.js';

const reply = (data: unknown) => ({ text: JSON.stringify(data), usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: true }, model: 'x' });

describe('testing techniques', () => {
  it('reads the user choice strictly and only tags what was asked for', () => {
    expect(parseTechniques('boundary, edge')).toEqual(['boundary', 'edge']);
    expect(parseTechniques(['all'])).toHaveLength(11);
    expect(parseTechniques([])).toEqual([]);
    expect(parseTechniques('no-such-thing')).toBeUndefined();
    expect(parseTechniques(5)).toBeUndefined();
    expect(techniquePrompt([])).toBe('');
    expect(techniqueTag('Negative', ['positive-negative'])).toBe('negative');
    expect(techniqueTag('edge', ['boundary'])).toBeUndefined();
    expect(techniquePrompt([], 'focus on checkout')).toContain('<instructions>focus on checkout</instructions>');
    expect(techniqueTag('custom', [], 'focus on checkout')).toBe('custom');
    expect(techniqueTag('custom', ['edge'])).toBeUndefined();
  });

  it('from-spec asks for them and tags each test', async () => {
    let system = '';
    const provider: LLMProvider = {
      id: 's',
      async complete(r) {
        system = r.system;
        return reply({ tests: [{ title: 'At the limit', technique: 'boundary', steps: [{ step: 'Navigate to /', expect: ['The text "10" is displayed'] }] }] });
      },
    };
    const r = await fromSpec({ text: '# Cart\n\n## REQ-1 Quantity\nThe maximum quantity is 10.', provider, techniques: ['boundary'] });
    expect(system).toContain('Boundary value analysis');
    expect(parseSuite(r.yaml, 'a.yaml').tests[0]!.tags).toEqual(['REQ-1', 'ai', 'boundary']);
  });
});

describe('exploration of a larger app', () => {
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      const name = (req.url ?? '/').slice(1) || 'home';
      res.end(`<!doctype html><title>t</title><h1>Page ${name}</h1><a href="/orders">Orders</a> <a href="/people">People</a><button onclick="document.getElementById('m').textContent='Saved ${name}'">Save</button><p id="m"></p>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  /** Saves once on whatever page the flow starts on; has nothing more to do on /people. */
  const provider = (starts: string[]): LLMProvider => ({
    id: 's',
    async complete(r: LLMRequest) {
      const start = /This flow starts on page (\S+)\./.exec(r.user)![1]!;
      const steps = /so far:\n\(none/.test(r.user);
      if (steps) starts.push(start);
      if (start === '/people') return reply({ stop: true });
      if (steps) return reply({ action: { type: 'click', ref: /button "Save"[^\n]*\[ref=((?:f\d+)?e\d+)\]/.exec(r.user)![1] } });
      return reply({ title: `Save on ${start}`, technique: 'positive', expect: [`Saved ${start.slice(1) || 'home'}`], done: true });
    },
  });

  it('starts flows from every page in turns, drops a page the model is done with, and tags the technique', async () => {
    const browser = await openBrowser();
    try {
      const starts: string[] = [];
      const r = await discover({ url: base, browser, provider: provider(starts), explore: { maxFlows: 4 }, techniques: ['positive-negative'] });
      expect(starts.slice(0, 3)).toEqual(['/', '/orders', '/people']);
      expect(starts.filter((s) => s === '/people')).toHaveLength(1);
      const flows = parseSuite(r.yaml, 'd.yaml').tests.filter((t) => t.tags.includes('flow'));
      expect(flows.map((f) => f.steps[0])).toContain('Navigate to /orders');
      expect(flows.every((f) => f.tags.includes('positive'))).toBe(true);
    } finally {
      await browser.close();
    }
  }, 90000);

  it('keeps what was found when the user stops it', async () => {
    const browser = await openBrowser();
    try {
      const controller = new AbortController();
      const inner = provider([]);
      let calls = 0;
      const r = await discover({
        url: base,
        browser,
        provider: { id: 's', complete: async (q) => { if (++calls === 2) controller.abort(); return inner.complete(q); } },
        explore: { maxFlows: 50, signal: controller.signal },
      });
      expect(calls).toBe(2);
      expect(r.llmTests).toBe(1);
    } finally {
      await browser.close();
    }
  }, 90000);
});
