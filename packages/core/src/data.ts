import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { extractJson } from './llm/providers.js';
import type { LLMProvider } from './llm/types.js';
import type { LockFile } from './lock.js';
import type { MockDef } from './runtime/index.js';
import type { Suite, TestCase } from './schema.js';

export type Rows = Array<Record<string, unknown>>;

// ---------- Data files (csv / json / xlsx) ----------

/** Minimal RFC 4180 CSV parser: quoted fields, escaped quotes, newlines inside quotes, BOM. First row = headers. */
export function parseCsv(text: string): Rows {
  // LF only, so a value with a line break does not depend on how git checked the file out.
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const table: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') (row.push(field), (field = ''));
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((x) => x !== '')) table.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x !== '')) table.push(row);
  const [head, ...body] = table;
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ''])));
}

/** Rows from a data file, path relative to the project folder. Rows must have the same field names as the YAML placeholders. */
export async function loadDataFile(cwd: string, from: string): Promise<Rows> {
  return readTable(join(cwd, from), from);
}

/** Rows of a .csv, .json or .xlsx file at an absolute path (the first row of csv/xlsx holds the headers). */
export async function readTable(path: string, from: string): Promise<Rows> {
  if (!existsSync(path)) throw new Error(`data file not found: ${from}`);
  const ext = extname(from).toLowerCase();
  let rows: Rows;
  if (ext === '.csv') rows = parseCsv(readFileSync(path, 'utf8'));
  else if (ext === '.json') {
    const json = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const list = Array.isArray(json) ? json : (json as { rows?: unknown })?.rows;
    if (!Array.isArray(list) || list.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) {
      throw new Error(`${from}: expected an array of objects (or {"rows": [...]})`);
    }
    rows = list as Rows;
  } else if (ext === '.xlsx') {
    let mod: { readSheet(input: string): Promise<unknown[][]> };
    try {
      mod = (await import('read-excel-file/node')) as unknown as typeof mod;
    } catch {
      throw new Error(`${from}: reading .xlsx needs the optional package "read-excel-file" (npm i read-excel-file), or export the sheet to CSV`);
    }
    const [head, ...body] = await mod.readSheet(path);
    rows = head ? body.map((r) => Object.fromEntries(head.map((h, i) => [String(h).trim(), r[i] ?? '']))) : [];
  } else throw new Error(`${from}: unsupported data file type "${ext}" (use .csv, .json or .xlsx)`);
  if (rows.length === 0) throw new Error(`${from}: no data rows`);
  return rows;
}

// ---------- Fake data recipes ----------

const FieldSpec = z.union([
  z.object({ faker: z.string().regex(/^[a-z]+(\.[A-Za-z]+)?$/, 'faker must look like "person.firstName"'), args: z.array(z.unknown()).optional() }).strict(),
  z.object({ builtin: z.enum(['israeliId', 'israeliMobile']) }).strict(),
  z.object({ value: z.union([z.string(), z.number(), z.boolean()]) }).strict(),
  z.object({ oneOf: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1) }).strict(),
  z.object({ template: z.string() }).strict(),
]);

/** What the LLM writes once: field name -> how to generate it. Data only, never executable code. */
export const Recipe = z.object({ locale: z.enum(['en', 'he']).default('en'), fields: z.record(z.string(), FieldSpec) }).strict();
export type Recipe = z.infer<typeof Recipe>;

const NegativeRows = z.object({ rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))).min(1).max(60) }).strict();

function israeliId(rand: () => number): string {
  const digits = Array.from({ length: 8 }, () => Math.floor(rand() * 10));
  const sum = digits.reduce((a, d, i) => {
    const v = d * (i % 2 === 0 ? 1 : 2);
    return a + (v > 9 ? v - 9 : v);
  }, 0);
  return digits.join('') + String((10 - (sum % 10)) % 10);
}

export function seedFor(testId: string, seed?: number): number {
  return seed ?? parseInt(createHash('sha256').update(testId).digest('hex').slice(0, 7), 16);
}

const TEMPLATE_REF = /\{\{\s*(\w+)\s*\}\}/g;

/** A template that names a field not defined before it would silently produce gaps (".@example.com"). */
export function recipeProblem(recipe: Recipe): string | undefined {
  const known = new Set<string>();
  for (const [name, spec] of Object.entries(recipe.fields)) {
    if ('template' in spec) {
      const unknown = [...spec.template.matchAll(TEMPLATE_REF)].map((m) => m[1]!).find((k) => !known.has(k));
      if (unknown) return `the template of field "${name}" uses {{${unknown}}}, which is not a field defined before it`;
    }
    known.add(name);
  }
  return undefined;
}

/** Runs a recipe with a fixed seed: the same recipe, seed and row count always give the same rows. */
export async function generateRows(recipe: Recipe, seed: number, count: number): Promise<Rows> {
  let mod: typeof import('@faker-js/faker');
  try {
    mod = await import('@faker-js/faker');
  } catch {
    throw new Error('fake data needs the optional package "@faker-js/faker" (npm i @faker-js/faker)');
  }
  const problem = recipeProblem(recipe);
  if (problem) throw new Error(problem);
  const faker = recipe.locale === 'he' ? mod.fakerHE : mod.faker;
  const rows: Rows = [];
  for (let i = 0; i < count; i++) {
    faker.seed(seed + i);
    const rand = () => faker.number.float({ min: 0, max: 1 });
    const row: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(recipe.fields)) {
      if ('faker' in spec) {
        const [group, method] = spec.faker.split('.');
        const target = (method ? (faker as unknown as Record<string, Record<string, unknown>>)[group!]?.[method] : undefined) as ((...a: unknown[]) => unknown) | undefined;
        if (typeof target !== 'function') throw new Error(`unknown faker method "${spec.faker}" for field "${name}"`);
        const v = (faker as unknown as Record<string, unknown>)[group!];
        const out = target.apply(v, spec.args ?? []);
        row[name] = out instanceof Date ? out.toISOString().slice(0, 10) : out;
      } else if ('builtin' in spec) {
        row[name] = spec.builtin === 'israeliId' ? israeliId(rand) : `05${faker.helpers.arrayElement(['0', '2', '3', '4', '5', '8'])}${faker.string.numeric(7)}`;
      } else if ('value' in spec) row[name] = spec.value;
      else if ('oneOf' in spec) row[name] = faker.helpers.arrayElement(spec.oneOf);
      else row[name] = spec.template.replace(TEMPLATE_REF, (_m, k: string) => String(row[k] ?? ''));
    }
    rows.push(row);
  }
  return rows;
}

export const FAKE_SYSTEM = `You write a RECIPE that generates fake test data. Reply with ONE JSON object and nothing else:
{"locale":"en" or "he","fields":{ "<field>": <how to generate it>, ... }}
How to generate a field (pick one per field):
  {"faker":"person.firstName"}   a method of @faker-js/faker as "group.method"; optional "args":[...] with JSON arguments, e.g. {"faker":"number.int","args":[{"min":18,"max":90}]}
  {"builtin":"israeliId"}        a valid Israeli ID number     |  {"builtin":"israeliMobile"}  an Israeli mobile number
  {"value":"fixed text"}         |  {"oneOf":["a","b"]}  |  {"template":"{{firstName}}.{{lastName}}@example.com"} (may use ONLY fields listed earlier in your "fields"; for one email field use {"faker":"internet.email"})
Rules: create the requested fields (the names used as {{name}} in the test steps). Add another field only when a template needs it, and put it before that template. Use "locale":"he" when the description asks for Hebrew names or texts. Only valid data: never invalid or boundary values.`;

export const NEGATIVE_SYSTEM = `You write INVALID and BOUNDARY test data. Reply with ONE JSON object and nothing else:
{"rows":[ {"<field>": "<value>", ...}, ... ]}
Rules: every row has exactly the requested fields (the names used as {{name}} in the test steps) with simple string, number, boolean or null values. Each row is one distinct invalid input or boundary case (empty, too long, wrong format, special characters, off-by-one limits...) that fits the description. Use the requested number of rows.`;

export const MOCK_SYSTEM = `You turn ONE natural-language description of a network mock into a declarative definition for Playwright page.route(). Reply with ONE JSON object and nothing else:
{"method":"GET","url":"**/api/users","status":200,"json":{...},"body":"raw text","delayMs":0}
Rules: "url" is a Playwright glob ("**/api/users*") or a path starting with "/". "method" is GET, POST, PUT, PATCH or DELETE (default GET). "status" defaults to 200. Give "json" (any JSON value) or "body" (text), not both; omit both for an empty body. "delayMs" only when the description asks for a delay. Do not invent details the description does not give.`;

const MockDefSchema = z
  .object({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    url: z.string().min(1),
    status: z.number().int().min(100).max(599).default(200),
    json: z.unknown().optional(),
    body: z.string().optional(),
    delayMs: z.number().int().nonnegative().optional(),
  })
  .strict();

// ---------- Resolving everything a suite needs besides steps ----------

export interface Inputs {
  /** Rows per test id, for the tests whose data could be resolved. */
  rows: Map<string, Rows>;
  /** Declarative mocks of the suite, natural-language ones resolved through the lock file. */
  mocks: MockDef[];
  /** Per test id (or "mocks"): why something could not be resolved. */
  errors: Map<string, string>;
}

export interface InputOptions {
  cwd: string;
  suite: Suite;
  lock: LockFile;
  /** Needed only to create new recipes / negative rows / mocks. Without it only stored ones are used. */
  provider?: LLMProvider | undefined;
  /** CI check: never create anything; report what is missing. */
  frozen?: boolean;
  /** Changed lock/generated files are written when true (compile); false keeps the resolve read-only. */
  write?: boolean;
  log?: (m: string) => void;
}

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);

/** Names used as `{{name}}` in the steps of a test (and the flows it uses): the fields its data must provide. */
export function dataFields(suite: Suite, test: TestCase): string[] {
  const parts: unknown[] = [];
  for (const s of test.steps) {
    if (typeof s === 'object' && 'use' in s) parts.push(suite.flows[s.use] ?? []);
    else parts.push(s);
  }
  const names = new Set<string>();
  for (const m of JSON.stringify(parts).matchAll(/\{\{\s*([A-Za-z_][\w]*)[\w.]*\s*\}\}/g)) names.add(m[1]!);
  return [...names];
}

async function ask<T>(provider: LLMProvider, system: string, user: string, schema: z.ZodType<T>, validate: (v: T) => Promise<string | undefined> | string | undefined): Promise<T> {
  let feedback: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await provider.complete({ system, user: feedback ? `${user}\nPREVIOUS ATTEMPT FAILED: ${feedback}\nFix it and reply with the corrected JSON.` : user, jsonMode: true, cacheSystem: true, maxTokens: 2500 });
    let json: unknown;
    try {
      json = extractJson(res.text);
    } catch (e) {
      feedback = `your reply was not valid JSON (${(e as Error).message})`;
      continue;
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      feedback = `your JSON did not match the format: ${i ? `${i.path.join('.')} ${i.message}` : 'unknown'}`;
      continue;
    }
    const problem = await validate(parsed.data);
    if (!problem) return parsed.data;
    feedback = problem;
  }
  throw new Error(feedback ?? 'the LLM did not produce a usable answer');
}

/** Resolves the data rows of every test and the mocks of a suite. Missing LLM work is done when a provider is given. */
export async function resolveInputs(o: InputOptions): Promise<Inputs> {
  const out: Inputs = { rows: new Map(), mocks: [], errors: new Map() };
  const lock = o.lock;
  lock.fakes ??= {};
  lock.mocks ??= {};

  // Mocks
  for (const m of o.suite.mocks) {
    if (typeof m !== 'string') {
      out.mocks.push(m as MockDef);
      continue;
    }
    const key = sha(m.trim());
    const stored = lock.mocks[key];
    if (stored) out.mocks.push(stored.mock);
    else if (o.provider && !o.frozen) {
      try {
        const mock = await ask(o.provider, MOCK_SYSTEM, `MOCK: ${m}`, MockDefSchema, () => undefined);
        lock.mocks[key] = { text: m.trim(), mock: mock as MockDef };
        out.mocks.push(mock as MockDef);
        o.log?.(`  + mock "${m}"  [LLM]`);
      } catch (e) {
        out.errors.set('mocks', `mock "${m}" could not be created: ${(e as Error).message}`);
      }
    } else out.errors.set('mocks', `mock "${m}" is not compiled yet: run "q-ace compile"`);
  }

  // Data
  for (const t of o.suite.tests) {
    const spec = t.data ?? o.suite.data;
    try {
      if (!spec) out.rows.set(t.id, [{}]);
      else if (spec.rows) out.rows.set(t.id, spec.rows);
      else if (spec.from) out.rows.set(t.id, await loadDataFile(o.cwd, spec.from));
      else if (spec.fake) out.rows.set(t.id, await fakeRows(o, t, spec.fake));
    } catch (e) {
      out.errors.set(t.id, (e as Error).message);
    }
  }
  return out;
}

async function fakeRows(o: InputOptions, t: TestCase, fake: NonNullable<TestCase['data']>['fake'] & object): Promise<Rows> {
  const fields = dataFields(o.suite, t);
  if (fields.length === 0) throw new Error('data.fake is set but the steps use no {{field}} placeholders');
  const key = sha({ d: fake.describe.trim(), k: fake.kind, f: [...fields].sort(), r: fake.rows });
  const req = `DESCRIPTION: ${fake.describe}\nFIELDS (used as {{name}} in the steps): ${fields.join(', ')}\n${fake.kind === 'negative' ? `NUMBER OF ROWS: ${fake.rows}` : ''}`;

  if (fake.kind === 'negative') {
    // Generated once by the LLM, saved in data/generated/<test-id>.json (commit it), then reused.
    const rel = `data/generated/${t.id}.json`;
    const path = join(o.cwd, rel);
    if (existsSync(path)) {
      const saved = JSON.parse(readFileSync(path, 'utf8')) as { key?: string; rows?: Rows };
      if (saved.key === key && saved.rows?.length) return saved.rows;
    }
    if (!o.provider || o.frozen) throw new Error(`negative data for ${t.id} is not generated yet: run "q-ace compile"`);
    const res = await ask(o.provider, NEGATIVE_SYSTEM, req, NegativeRows, (v) => {
      const bad = v.rows.findIndex((r) => fields.some((f) => !(f in r)));
      return bad >= 0 ? `row ${bad + 1} lacks one of the fields: ${fields.join(', ')}` : undefined;
    });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ key, describe: fake.describe, rows: res.rows }, null, 2) + '\n');
    o.log?.(`  + negative data for ${t.id} -> ${rel}  [LLM]`);
    return res.rows;
  }

  let recipe = o.lock.fakes![key]?.recipe;
  // A stored recipe that cannot give real values is made again.
  if (recipe && recipeProblem(recipe)) recipe = undefined;
  if (!recipe) {
    if (!o.provider || o.frozen) throw new Error(`fake data for ${t.id} is not compiled yet: run "q-ace compile"`);
    recipe = await ask(o.provider, FAKE_SYSTEM, req, Recipe, async (r) => {
      const missing = fields.filter((f) => !(f in r.fields));
      if (missing.length) return `missing field(s): ${missing.join(', ')}`;
      try {
        await generateRows(r, 1, 1); // trial run: unknown faker methods fail here, with a message the LLM can use
      } catch (e) {
        return (e as Error).message;
      }
      return undefined;
    });
    o.lock.fakes![key] = { describe: fake.describe.trim(), recipe };
    o.log?.(`  + fake data recipe for ${t.id}  [LLM]`);
  }
  return generateRows(recipe, seedFor(t.id, fake.seed), fake.rows);
}
