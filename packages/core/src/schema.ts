import { z } from 'zod';

/** Version of the YAML suite format. Bump when the schema changes incompatibly. */
export const SCHEMA_VERSION = 1;

const text = z.string().min(1);

/** A test-case id such as TC-001. Used in generated file names and markers, so keep it simple. */
const testId = z.string().regex(/^[A-Za-z0-9_.-]+$/, 'id may contain only letters, digits, "_", "." and "-"');

export const FakeSpec = z
  .object({
    /** Natural-language description of the data wanted; the LLM turns it into a stored Faker recipe. */
    describe: text,
    rows: z.number().int().positive().default(1),
    /** Fixed seed so every run generates the same values. */
    seed: z.number().int().optional(),
    /** "negative" = invalid inputs and boundaries; rows are generated once and committed to git. */
    kind: z.enum(['positive', 'negative']).default('positive'),
  })
  .strict();

/** Data for a suite or a test: exactly one source (csv/xlsx/json file, inline rows, or fake). */
export const DataSpec = z
  .object({
    from: text.optional(),
    rows: z.array(z.record(z.string(), z.unknown())).min(1).optional(),
    fake: FakeSpec.optional(),
  })
  .strict()
  .refine((d) => [d.from, d.rows, d.fake].filter((x) => x !== undefined).length <= 1, {
    message: 'use only one of: from, rows, fake',
  });

const expectation = z.union([text, z.array(text).min(1)]);

/**
 * Checks on an API response. `json` maps a path ("user.name", "items.0.id") to a literal value, `{ exists: true|false }`
 * or `{ contains: "text" }`; `headers` maps a (case-insensitive) header name to a text it must contain.
 * Without `status` any 2xx passes.
 */
export const ApiExpect = z
  .object({
    status: z.union([z.number().int().min(100).max(599), z.string().regex(/^[1-5]xx$/i, 'status must be a number or a class such as "2xx"')]).default('2xx'),
    json: z.record(z.string(), z.unknown()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();

/** An HTTP call made with Playwright's `page.request` (shares the browser's cookies and baseURL). No LLM is involved. */
export const ApiCall = z
  .object({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    /** A path (relative to baseURL) or a full URL; may contain {{data}} and ${ENV}. */
    url: text,
    headers: z.record(z.string(), z.string()).optional(),
    json: z.unknown().optional(),
    body: z.string().optional(),
    expect: ApiExpect.default({ status: '2xx' }),
    /** Values kept from the JSON response for later steps of the test: name -> path. Used as {{name}}. */
    save: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'name must be a plain identifier'), text).optional(),
  })
  .strict();

/** A step inside a flow: plain text, or text with expected results. Flows cannot call other flows (v0.1). */
export const FlowStep = z.union([
  text,
  z.object({ step: text, expect: expectation.optional() }).strict(),
  /** A verification-only step ("expected result" with no action): compiled without an action call. */
  z.object({ expect: expectation }).strict(),
  /** An API call with checks on the response (see ApiCall). */
  z.object({ api: ApiCall }).strict(),
]);

/** A step inside a test: plain text, text with expected results, or a call to a flow. */
export const Step = z.union([FlowStep, z.object({ use: text }).strict()]);

export const MockSpec = z.union([
  text, // natural language, e.g. "GET /api/users returns 500"
  z
    .object({
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
      url: text,
      status: z.number().int().min(100).max(599).default(200),
      json: z.unknown().optional(),
      body: z.string().optional(),
      delayMs: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);

export const TestCase = z
  .object({
    id: testId,
    title: text,
    priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    tags: z.array(text).default([]),
    data: DataSpec.optional(),
    steps: z.array(Step).min(1),
  })
  .strict();

export const Suite = z
  .object({
    /** Schema version of this file; omit to use the current one. */
    schemaVersion: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
    suite: text,
    /** May contain ${ENV_VAR} references, resolved at run time. */
    baseURL: text.optional(),
    tags: z.array(text).default([]),
    /** Default data for every test that does not define its own. */
    data: DataSpec.optional(),
    mocks: z.array(MockSpec).default([]),
    flows: z.record(z.string(), z.array(FlowStep).min(1)).default({}),
    tests: z.array(TestCase).min(1),
  })
  .strict()
  .superRefine((suite, ctx) => {
    const seen = new Set<string>();
    suite.tests.forEach((t, ti) => {
      if (seen.has(t.id)) {
        ctx.addIssue({ code: 'custom', path: ['tests', ti, 'id'], message: `duplicate test id "${t.id}"` });
      }
      seen.add(t.id);
      t.steps.forEach((s, si) => {
        if (typeof s === 'object' && 'use' in s && !(s.use in suite.flows)) {
          ctx.addIssue({
            code: 'custom',
            path: ['tests', ti, 'steps', si, 'use'],
            message: `unknown flow "${s.use}"`,
          });
        }
      });
    });
  });

export type FakeSpec = z.infer<typeof FakeSpec>;
export type DataSpec = z.infer<typeof DataSpec>;
export type ApiCall = z.infer<typeof ApiCall>;
export type ApiExpect = z.infer<typeof ApiExpect>;
export type FlowStep = z.infer<typeof FlowStep>;
export type Step = z.infer<typeof Step>;
export type MockSpec = z.infer<typeof MockSpec>;
export type TestCase = z.infer<typeof TestCase>;
export type Suite = z.infer<typeof Suite>;
