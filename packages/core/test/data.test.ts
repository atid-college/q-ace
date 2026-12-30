import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { dataFields, generateRows, loadDataFile, parseCsv, Recipe, resolveInputs, seedFor } from '../src/data.js';
import { emptyLock } from '../src/lock.js';
import { mockRoutes } from '../src/runtime/index.js';
import { Suite } from '../src/schema.js';
import type { LLMProvider } from '../src/llm/types.js';

const dir = mkdtempSync(join(tmpdir(), 'q-ace-data-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('csv and files', () => {
  it('parses quotes, commas, newlines and BOM', () => {
    const rows = parseCsv('﻿name,note\r\n"Smith, J","say ""hi""\nthere"\r\nDana,ok\r\n');
    expect(rows).toEqual([
      { name: 'Smith, J', note: 'say "hi"\nthere' },
      { name: 'Dana', note: 'ok' },
    ]);
  });

  it('gives the same values for CRLF and LF files', () => {
    const lf = 'name,note\nDana,"two\nlines"\n';
    expect(parseCsv(lf.replace(/\n/g, '\r\n'))).toEqual(parseCsv(lf));
  });

  it('loads csv and json, rejects bad files with a clear message', async () => {
    writeFileSync(join(dir, 'u.csv'), 'email\na@x.com\nb@x.com\n');
    writeFileSync(join(dir, 'u.json'), JSON.stringify({ rows: [{ email: 'c@x.com' }] }));
    writeFileSync(join(dir, 'bad.json'), '[1,2]');
    expect(await loadDataFile(dir, 'u.csv')).toHaveLength(2);
    expect(await loadDataFile(dir, 'u.json')).toEqual([{ email: 'c@x.com' }]);
    await expect(loadDataFile(dir, 'bad.json')).rejects.toThrow('array of objects');
    await expect(loadDataFile(dir, 'nope.csv')).rejects.toThrow('not found');
  });
});

describe('fake recipes', () => {
  const recipe = Recipe.parse({
    fields: {
      firstName: { faker: 'person.firstName' },
      id: { builtin: 'israeliId' },
      phone: { builtin: 'israeliMobile' },
      email: { template: '{{firstName}}@example.com' },
      plan: { oneOf: ['free', 'pro'] },
    },
  });

  it('is reproducible for the same seed and differs between rows', async () => {
    const a = await generateRows(recipe, 42, 3);
    const b = await generateRows(recipe, 42, 3);
    expect(a).toEqual(b);
    expect(new Set(a.map((r) => r.id)).size).toBeGreaterThan(1);
    expect(a[0]!.email).toBe(`${a[0]!.firstName}@example.com`);
  });

  it('makes valid Israeli ID numbers and mobile numbers', async () => {
    for (const r of await generateRows(recipe, seedFor('T'), 20)) {
      const id = String(r.id);
      expect(id).toMatch(/^\d{9}$/);
      const sum = [...id].reduce((a, c, i) => a + ((n) => (n > 9 ? n - 9 : n))(Number(c) * (i % 2 === 0 ? 1 : 2)), 0);
      expect(sum % 10).toBe(0);
      expect(String(r.phone)).toMatch(/^05\d{8}$/);
    }
  });

  it('uses the Hebrew locale and refuses unknown faker methods', async () => {
    const he = await generateRows(Recipe.parse({ locale: 'he', fields: { n: { faker: 'person.firstName' } } }), 1, 1);
    expect(String(he[0]!.n)).toMatch(/[֐-׿]/);
    await expect(generateRows(Recipe.parse({ fields: { n: { faker: 'person.nope' } } }), 1, 1)).rejects.toThrow('unknown faker method');
  });
});

const SUITE = (data: string) =>
  Suite.parse({
    suite: 'S',
    mocks: ['GET /api/users returns 500', { url: '/api/ok', json: { a: 1 } }],
    tests: [{ id: 'T-1', title: 't', data: JSON.parse(data), steps: ['Enter "{{firstName}}" in the name field and "{{email}}" in the mail field'] }],
  });

describe('resolveInputs', () => {
  const provider = (answers: string[]): LLMProvider & { calls: number } => {
    const p = {
      id: 'fake',
      calls: 0,
      async complete() {
        const text = answers[p.calls++]!;
        return { text, model: 'fake', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, estimated: false } };
      },
    };
    return p;
  };
  const fakeData = JSON.stringify({ fake: { describe: 'a person', rows: 2 } });

  it('asks the LLM once, stores recipe and mock in the lock, then needs no LLM', async () => {
    const lock = emptyLock();
    const suite = SUITE(fakeData);
    const llm = provider([
      JSON.stringify({ method: 'GET', url: '/api/users', status: 500 }),
      JSON.stringify({ locale: 'en', fields: { firstName: { faker: 'person.firstName' } } }), // missing "email": must be rejected
      JSON.stringify({ locale: 'en', fields: { firstName: { faker: 'person.firstName' }, email: { faker: 'internet.email' } } }),
    ]);
    const first = await resolveInputs({ cwd: dir, suite, lock, provider: llm });
    expect(first.errors.size).toBe(0);
    expect(first.rows.get('T-1')).toHaveLength(2);
    expect(first.mocks).toEqual([{ method: 'GET', url: '/api/users', status: 500 }, { url: '/api/ok', json: { a: 1 } }].map((m) => expect.objectContaining(m)));
    expect(llm.calls).toBe(3); // mock + wrong recipe + good recipe
    expect(Object.keys(lock.fakes!)).toHaveLength(1);

    const again = await resolveInputs({ cwd: dir, suite, lock });
    expect(again.rows.get('T-1')).toEqual(first.rows.get('T-1'));
    expect(again.errors.size).toBe(0);
  });

  it('refuses a template that uses a field it does not define, and remakes a stored one', async () => {
    const broken = { locale: 'en', fields: { firstName: { faker: 'person.firstName' }, email: { template: '{{first}}.{{last}}@example.com' } } };
    const good = { locale: 'en', fields: { firstName: { faker: 'person.firstName' }, email: { faker: 'internet.email' } } };
    const lock = emptyLock();
    const suite = SUITE(fakeData);
    const mock = JSON.stringify({ method: 'GET', url: '/api/users', status: 500 });
    const llm = provider([mock, JSON.stringify(broken), JSON.stringify(good)]);
    const first = await resolveInputs({ cwd: dir, suite, lock, provider: llm });
    expect(llm.calls).toBe(3);
    expect(String(first.rows.get('T-1')![0]!.email)).toMatch(/^[^.@][^@]*@/);

    // A broken recipe saved by an earlier version.
    Object.values(lock.fakes!)[0]!.recipe = Recipe.parse(broken);
    const fixed = await resolveInputs({ cwd: dir, suite, lock, provider: provider([JSON.stringify(good)]) });
    expect(fixed.rows.get('T-1')).toEqual(first.rows.get('T-1'));
  });

  it('reports what is missing without an LLM and in frozen mode', async () => {
    const r = await resolveInputs({ cwd: dir, suite: SUITE(fakeData), lock: emptyLock() });
    expect(r.errors.get('T-1')).toContain('not compiled yet');
    expect(r.errors.get('mocks')).toContain('not compiled yet');
  });

  it('negative data is generated once into data/generated and reused', async () => {
    const suite = SUITE(JSON.stringify({ fake: { describe: 'bad emails', rows: 2, kind: 'negative' } }));
    suite.mocks = [];
    const llm = provider([JSON.stringify({ rows: [{ firstName: '', email: 'x' }, { firstName: 'A', email: '@@' }] })]);
    const lock = emptyLock();
    const r = await resolveInputs({ cwd: dir, suite, lock, provider: llm });
    expect(r.rows.get('T-1')).toHaveLength(2);
    mkdirSync(join(dir, 'data'), { recursive: true });
    const again = await resolveInputs({ cwd: dir, suite, lock });
    expect(again.rows.get('T-1')).toEqual(r.rows.get('T-1'));
    expect(llm.calls).toBe(1);
  });

  it('dataFields finds placeholders in steps and flows', () => {
    const s = Suite.parse({ suite: 'S', flows: { f: ['Type "{{user.name}}"'] }, tests: [{ id: 'A', title: 'a', steps: [{ use: 'f' }, 'Enter "{{email}}" and ${PASSWORD}'] }] });
    expect(dataFields(s, s.tests[0]!).sort()).toEqual(['email', 'user']);
  });
});

describe('mockRoutes', () => {
  it('fulfills matching requests and falls back for other methods', async () => {
    let handler!: (route: any) => Promise<void>;
    let pattern = '';
    await mockRoutes({ route: async (p: string, h: any) => ((pattern = p), (handler = h)) } as any, [{ url: '/api/users', status: 500, json: { e: 1 } }]);
    expect(pattern).toBe('**/api/users');
    const got: any[] = [];
    const route = (method: string) => ({ request: () => ({ method: () => method }), fulfill: async (o: any) => got.push(o), fallback: async () => got.push('fallback') });
    await handler(route('GET'));
    await handler(route('POST'));
    expect(got).toEqual([{ status: 500, contentType: 'application/json', body: '{"e":1}' }, 'fallback']);
  });
});
