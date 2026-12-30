import { basename } from 'node:path';
import { actionToCode, valueExpr, type CompiledAction } from './actions.js';
import { q } from './locator.js';
import type { ElementTarget } from './locator.js';
import { pageVariable, type PomModel } from './pom.js';
import { formatMarker, stepHash, stepTitle } from '../hash.js';
import type { LockFile } from '../lock.js';
import type { Inputs } from '../data.js';
import type { FlowStep, Suite, TestCase } from '../schema.js';

export interface ExpandedStep {
  /** Human text of the step, used as the `test.step` title. */
  title: string;
  hash: string;
  step: FlowStep;
}


export function expandSteps(steps: FlowStep[]): ExpandedStep[] {
  return steps.map((step) => ({ title: stepTitle(step), hash: stepHash(step), step }));
}

/** Rows to generate one test for each; undefined when a data source is not supported yet. */
export function dataRows(suite: Suite, test: TestCase): Array<Record<string, unknown>> | undefined {
  const d = test.data ?? suite.data;
  if (!d) return [{}];
  if (d.rows) return d.rows;
  return undefined; // `from` and `fake` arrive in v0.5
}

const indent = (code: string, n: number) =>
  code
    .split('\n')
    .map((l) => (l ? ' '.repeat(n) + l : l))
    .join('\n');

type Locate = (t: ElementTarget) => string | undefined;

function stepBlock(markerId: string, index: number, title: string, hash: string, actions: CompiledAction[], inRunHeal = false, locate?: Locate): string {
  const body = actions.map((a, i) => actionToCode(a, inRunHeal ? `${hash}:${i}` : undefined, locate)).join('\n');
  return [
    formatMarker(markerId, index, hash),
    `await test.step(${q(title)}, async () => {`,
    indent(body, 2),
    '});',
  ].join('\n');
}

const UNCOMPILED = 'Q-Ace has no compiled code for this step (it is new or was changed). Compile again: in the UI press Compile, or run `q-ace compile`.';
const uncompiledMessage = (why?: string) => (why ? `Q-Ace could not compile this step: ${why.replace(/\.?$/, '.')} Fix the step in the suite, then compile again (UI: Compile, CLI: q-ace compile).` : UNCOMPILED);
const UNRESOLVED = 'Q-Ace could not resolve the data or mocks of this test. Run `q-ace compile` to see why.';

/** A step without compiled code stays in the test and fails it, so nothing disappears unnoticed. */
function failingBlock(markerId: string, index: number, title: string, hash: string, why?: string): string {
  return [formatMarker(markerId, index, hash), `await test.step(${q(title)}, async () => {`, `  throw new Error(${q(uncompiledMessage(why))});`, '});'].join('\n');
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'suite';

export const suiteBaseName = (file: string) => slug(basename(file).replace(/\.ya?ml$/i, ''));

function usedImports(code: string): string {
  const names = ['env', 'escapeRegExp', 'interpolate', 'withFallbacks', 'jsonPath'].filter((n) => code.includes(n + '('));
  return names.length ? `import { ${names.join(', ')} } from '@q-ace-dev/cli/runtime';\n` : '';
}

export interface RenderResult {
  /** Content of `<name>.spec.ts`, or undefined when the suite has no tests. */
  spec?: string;
  /** Content of `<name>.flows.ts`, or undefined when there are no flows. */
  flows?: string;
  /** Test ids that fail when run because a step, their data or a mock is not compiled. */
  incomplete: string[];
}

/** Renders Playwright code for every test; what is not in the lock file becomes a step that fails. */
export function renderSuite(suite: Suite, lock: LockFile, sourceFile: string, inputs?: Pick<Inputs, 'rows' | 'mocks'>, options: { inRunHeal?: boolean; pom?: PomModel } = {}): RenderResult {
  const heal = options.inRunHeal === true;
  const mocks = inputs?.mocks ?? [];
  const name = suiteBaseName(sourceFile);
  const incomplete: string[] = [];
  const stepsOf = (steps: FlowStep[]) => expandSteps(steps);

  // POM-lite: locators come from page objects. Each flow and test creates the ones its steps use.
  const pom = options.pom;
  const flowNames = new Set(Object.keys(suite.flows).map((n) => n.replace(/[^A-Za-z0-9_$]/g, '_')));
  const pageObjects = () => {
    const used = new Map<string, string>();
    const locate: Locate = (t) => {
      const el = pom?.element(t);
      if (!el) return undefined;
      let variable = pageVariable(el.className);
      if (flowNames.has(variable)) variable += 'Object';
      used.set(el.className, variable);
      return `${variable}.${el.method}()`;
    };
    const declarations = () => [...used].map(([cls, v]) => `const ${v} = new ${cls}(page);`);
    return { used, locate, declarations };
  };
  const pageImports = (classes: Set<string>) => [...classes].sort().map((c) => `import { ${c} } from './pages/${c}';\n`).join('');
  const flowClasses = new Set<string>();
  const testClasses = new Set<string>();

  // Flows become functions in <name>.flows.ts.
  const badFlows = new Set<string>();
  const flowFns: string[] = [];
  for (const [flowName, steps] of Object.entries(suite.flows)) {
    const ex = stepsOf(steps);
    if (!ex.every((s) => lock.steps[s.hash])) badFlows.add(flowName);
    const objects = pageObjects();
    const blocks = ex.map((s, i) => {
      const entry = lock.steps[s.hash];
      return entry ? stepBlock(`flow:${flowName}`, i + 1, s.title, s.hash, entry.actions, heal, objects.locate) : failingBlock(`flow:${flowName}`, i + 1, s.title, s.hash, lock.failed?.[s.hash]?.message);
    });
    blocks.unshift(...objects.declarations());
    for (const cls of objects.used.keys()) flowClasses.add(cls);
    flowFns.push(
      `export async function ${flowName.replace(/[^A-Za-z0-9_$]/g, '_')}(page: Page, data: Record<string, unknown>): Promise<void> {\n` +
        `  void data;\n` +
        `${indent(blocks.join('\n'), 2)}\n}`,
    );
  }
  const flowIdent = (n: string) => n.replace(/[^A-Za-z0-9_$]/g, '_');

  const tests: string[] = [];
  const usedFlows = new Set<string>();
  for (const t of suite.tests) {
    const tags = [...new Set([...suite.tags, ...t.tags])].map((x) => (x.startsWith('@') ? x : `@${x}`));
    // A test made only of API calls does not depend on a browser: the config's "api" project runs it once.
    const isApi = (s: FlowStep) => typeof s === 'object' && 'api' in s;
    const apiOnly = t.steps.every((s) => (typeof s === 'object' && 'use' in s ? (suite.flows[s.use]?.every(isApi) ?? false) : isApi(s as FlowStep)));
    if (apiOnly && !tags.includes('@api-only')) tags.push('@api-only');
    const opts: string[] = [];
    if (tags.length) opts.push(`tag: [${tags.map(q).join(', ')}]`);
    if (t.priority) opts.push(`annotation: [{ type: 'priority', description: ${q(t.priority)} }]`);
    const optStr = opts.length ? `{ ${opts.join(', ')} }, ` : '';
    const rows = inputs ? inputs.rows.get(t.id) : dataRows(suite, t);
    if (!rows || (suite.mocks.length > 0 && mocks.length < suite.mocks.length)) {
      incomplete.push(t.id);
      tests.push(`test(${q(`${t.id} ${t.title}`)}, ${optStr}async () => {\n  throw new Error(${q(UNRESOLVED)});\n});`);
      continue;
    }
    const blocks: string[] = [];
    const objects = pageObjects();
    let ok = true;
    t.steps.forEach((s, i) => {
      if (typeof s === 'object' && 'use' in s) {
        if (badFlows.has(s.use)) ok = false;
        usedFlows.add(s.use);
        blocks.push(`${formatMarker(t.id, i + 1, stepHash(s))}\nawait ${flowIdent(s.use)}(page, data);`);
        return;
      }
      const ex = stepsOf([s])[0]!;
      const entry = lock.steps[ex.hash];
      if (!entry) {
        ok = false;
        blocks.push(failingBlock(t.id, i + 1, ex.title, ex.hash, lock.failed?.[ex.hash]?.message));
        return;
      }
      blocks.push(stepBlock(t.id, i + 1, ex.title, ex.hash, entry.actions, heal, objects.locate));
    });
    if (!ok) incomplete.push(t.id);
    blocks.unshift(...objects.declarations());
    for (const cls of objects.used.keys()) testClasses.add(cls);
    const body = indent(blocks.join('\n'), 4);
    if (rows.length <= 1) {
      tests.push(
        `test(${q(`${t.id} ${t.title}`)}, ${optStr}async ({ page }) => {\n` +
          `  const data: Record<string, unknown> = ${JSON.stringify(rows[0] ?? {})};\n` +
          `${mocks.length ? '  await mockRoutes(page, MOCKS);\n' : ''}` +
          `${indent(blocks.join('\n'), 2)}\n});`,
      );
    } else {
      tests.push(
        `for (const [index, data] of ${JSON.stringify(rows, null, 2)}.entries()) {\n` +
          `  test(${q(`${t.id} ${t.title} [`)} + (index + 1) + ']', ${optStr}async ({ page }) => {\n` +
          `${mocks.length ? '    await mockRoutes(page, MOCKS);\n' : ''}${body}\n  });\n}`,
      );
    }
  }

  const result: RenderResult = { incomplete };
  const source = sourceFile.split(String.fromCharCode(92)).join('/');
  const header = '// Generated by Q-Ace from ' + source + '. Edit the YAML and run `q-ace compile`.\n';
  if (flowFns.length > 0) {
    const code = flowFns.join('\n\n');
    result.flows =
      `${header}import { test, expect, type Page } from '@playwright/test';\n${usedImports(code)}${pageImports(flowClasses)}` +
      `${code.includes('expect(') ? '' : '\nvoid expect;\n'}\n${code}\n`;
  }
  if (tests.length > 0) {
    const code = tests.join('\n\n');
    const baseUrl = suite.baseURL ? `test.use({ baseURL: ${valueExpr(suite.baseURL)} });\n\n` : '';
    const flowImport = usedFlows.size
      ? `import { ${[...usedFlows].map(flowIdent).join(', ')} } from './${name}.flows';\n`
      : '';
    const mockConst = mocks.length ? `const MOCKS: MockDef[] = ${JSON.stringify(mocks, null, 2)};\n\n` : '';
    const imports = usedImports(code + baseUrl) + (mocks.length ? "import { mockRoutes, type MockDef } from '@q-ace-dev/cli/runtime';\n" : '');
    result.spec =
      `${header}import { test, expect } from '@playwright/test';\n${imports}${pageImports(testClasses)}${flowImport}` +
      `${code.includes('expect(') ? '' : '\nvoid expect;\n'}\n${baseUrl}${mockConst}${code}\n`;
  }
  return result;
}
