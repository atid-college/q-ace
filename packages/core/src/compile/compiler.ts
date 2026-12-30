import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { healsInRun, type QAceConfig } from '../config.js';
import { apiOf, stepExpects, stepHash, stepText } from '../hash.js';
import { extractJson } from '../llm/providers.js';
import type { LLMProvider } from '../llm/types.js';
import { loadSuiteFile, SuiteError } from '../load.js';
import { readLock, writeLock, type LockFile } from '../lock.js';
import { appDownMessage, filledBaseURL, unreachableApps } from '../preflight.js';
import type { FlowStep, Suite } from '../schema.js';
import { appendUsage } from '../usage.js';
import {
  envRefs,
  RawActions,
  RawAssertions,
  runAction,
  type CompiledAction,
  type RawAction,
  type RawAssertion,
  type ValueContext,
} from './actions.js';
import { resolveInputs, type Inputs } from '../data.js';
import { mockRoutes, type MockDef } from '../runtime/index.js';
import { expandSteps, renderSuite, suiteBaseName } from './codegen.js';
import { recordGenerated } from './generated.js';
import { buildTarget, type ElementTarget } from './locator.js';
import { isCheckStep, isFieldRole, matchByFieldTexts, matchByName, parseExpect, parseStep, type FieldTexts } from './parser.js';
import { buildPomModel, lacksPage, PAGE_HEADER, pageKey, type PomModel } from './pom.js';
import { ACTIONS_SYSTEM, ASSERT_SYSTEM, actionsPrompt, assertPrompt } from './prompts.js';
import { redactSecrets, takeSnapshot, type Snapshot } from './snapshot.js';

/** Launches the Chromium used while compiling (kept here so other packages need no direct Playwright import). */
export function openBrowser(headed = false): Promise<Browser> {
  return chromium.launch({ headless: !headed });
}

export interface CompileOptions {
  cwd: string;
  config: QAceConfig;
  /** Undefined means "cache only": steps that are not in the lock file cannot be compiled. */
  provider?: LLMProvider | undefined;
  /** YAML files or folders; default is config.suitesDir. */
  paths?: string[];
  /** Recompile every step even when it is in the lock file. */
  force?: boolean;
  /** Only these test ids. */
  only?: string[];
  headed?: boolean;
  /** Check mode (CI): fail if anything would change, write nothing, never call the LLM. */
  frozen?: boolean;
  log?: (message: string) => void;
}

export interface TestOutcome {
  id: string;
  status: 'compiled' | 'cached' | 'skipped' | 'failed';
  message?: string;
}

export interface SuiteOutcome {
  file: string;
  tests: TestOutcome[];
  written: string[];
}

export interface CompileReport {
  suites: SuiteOutcome[];
  stats: { cachedSteps: number; deterministicSteps: number; llmSteps: number };
  /** Frozen mode: tests whose YAML is not fully covered by the lock file. */
  stale: string[];
  failed: number;
}

export function findSuiteFiles(cwd: string, paths: string[]): string[] {
  const out: string[] = [];
  const visit = (p: string) => {
    if (!existsSync(p)) throw new Error(`Not found: ${p}`);
    if (statSync(p).isFile()) return void out.push(p);
    for (const e of readdirSync(p, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      if (e.isDirectory()) visit(join(p, e.name));
      else if (/\.ya?ml$/i.test(e.name)) out.push(join(p, e.name));
    }
  };
  for (const p of paths) visit(join(cwd, p));
  return out.sort();
}

export interface Session {
  page: Page;
  ctx: ValueContext;
  secrets: Record<string, string>;
  provider: LLMProvider | undefined;
  config: QAceConfig;
  stats: CompileReport['stats'];
  log: (m: string) => void;
  lock: LockFile;
  model: string;
}

const MAX_ATTEMPTS = 3;

export async function compileProject(opts: CompileOptions): Promise<CompileReport> {
  const log = opts.log ?? (() => undefined);
  const lockPath = join(opts.cwd, opts.config.lockFile);
  const lock = readLock(lockPath);
  const original = JSON.stringify(lock);
  const files = findSuiteFiles(opts.cwd, opts.paths?.length ? opts.paths : [opts.config.suitesDir]);
  if (files.length === 0) throw new Error(`No YAML suites found in ${(opts.paths ?? [opts.config.suitesDir]).join(', ')}.`);

  const report: CompileReport = { suites: [], stats: { cachedSteps: 0, deterministicSteps: 0, llmSteps: 0 }, stale: [], failed: 0 };
  // Before anything is compiled, written or sent to the LLM.
  if (!opts.frozen) await requireApps(opts, files, lock);
  let browser: Browser | undefined;
  const compiledSuites: Array<{ file: string; suite: Suite; inputs: Inputs; outcome: SuiteOutcome }> = [];
  try {
    for (const file of files) {
      const rel = relative(opts.cwd, file);
      let suite: Suite;
      try {
        suite = loadSuiteFile(file);
      } catch (e) {
        if (e instanceof SuiteError) {
          report.failed++;
          report.suites.push({ file: rel, tests: [{ id: '(file)', status: 'failed', message: e.message }], written: [] });
          continue;
        }
        throw e;
      }
      const outcome: SuiteOutcome = { file: rel, tests: [], written: [] };
      report.suites.push(outcome);

      const secrets = collectSecrets(suite);
      const inputs = await resolveInputs({ cwd: opts.cwd, suite, lock, provider: opts.provider, ...(opts.frozen ? { frozen: true } : {}), log });
      for (const t of suite.tests) {
        if (opts.only?.length && !opts.only.includes(t.id)) continue;
        const rows = inputs.rows.get(t.id);
        const inputError = inputs.errors.get(t.id) ?? inputs.errors.get('mocks');
        if (!rows || inputError) {
          if (opts.frozen) report.stale.push(`${rel}: ${t.id}`);
          outcome.tests.push({ id: t.id, status: 'failed', message: inputError ?? 'test data could not be resolved' });
          report.failed++;
          continue;
        }
        const steps = expandTest(suite, t.steps);
        const missing = steps.filter((s) => opts.force || !lock.steps[s.hash]);
        // POM-lite needs to know each element's page; older entries learn it by being replayed (no LLM).
        const unpaged = opts.config.codeStyle === 'pom' && !opts.frozen && steps.some((s) => lock.steps[s.hash] && lacksPage(lock.steps[s.hash]!));
        if (missing.length === 0 && !unpaged) {
          report.stats.cachedSteps += steps.length;
          outcome.tests.push({ id: t.id, status: 'cached' });
          continue;
        }
        if (opts.frozen) {
          report.stale.push(`${rel}: ${t.id}`);
          outcome.tests.push({ id: t.id, status: 'failed', message: `${missing.length} step(s) not compiled` });
          report.failed++;
          continue;
        }
        if (!opts.provider) {
          // Without an LLM only the deterministic parser can compile; keep going, it fails per step if needed.
          log('  (no LLM provider configured: only steps the deterministic parser understands can be compiled)');
        }
        browser ??= await openBrowser(opts.headed);
        log(missing.length ? `${rel} ${t.id}: compiling ${missing.length} of ${steps.length} step(s)` : `${rel} ${t.id}: replaying to record pages for codeStyle "pom"`);
        outcome.tests.push(
          await compileTestSteps(
            { browser, config: opts.config, provider: opts.provider, lock, lockPath, stats: report.stats, log, force: opts.force ?? false, mocks: inputs.mocks },
            suite,
            t.id,
            steps,
            rows,
            secrets,
          ),
        );
        if (outcome.tests[outcome.tests.length - 1]?.status === 'failed') report.failed++;
      }

      // With codeStyle "pom" the files are written after the loop, once every suite has been compiled.
      if (!opts.frozen && opts.config.codeStyle === 'pom') compiledSuites.push({ file, suite, inputs, outcome });
      else if (!opts.frozen) outcome.written.push(...(await writeSuiteFiles(opts.cwd, opts.config, file, suite, lock, inputs)));
      else {
        // The generated code must match what compiling would write now (catches edited data files, hand edits).
        for (const g of await outputFiles(opts.cwd, opts.config, file, suite, lock, inputs)) {
          const onDisk = existsSync(g.path) ? readFileSync(g.path, 'utf8') : undefined;
          // Line endings are ignored: git (core.autocrlf) may have checked the files out with CRLF.
          if (onDisk?.replace(/\r\n/g, '\n') !== g.content.replace(/\r\n/g, '\n') && !outcome.tests.some((x) => x.status === 'failed')) {
            const message = `${relative(opts.cwd, g.path)} is out of date`;
            if (report.stale.some((x) => x.endsWith(`: ${message}`))) continue;
            report.stale.push(`${rel}: ${message}`);
            report.failed++;
          }
        }
      }
    }
    for (const c of compiledSuites) c.outcome.written.push(...(await writeSuiteFiles(opts.cwd, opts.config, c.file, c.suite, lock, c.inputs)));
    // Page classes are shared, so writing one suite also writes the others: report every file once,
    // a suite's own spec and flows under that suite and the rest under the first one.
    const all = new Set(compiledSuites.flatMap((c) => c.outcome.written));
    const isOwn = (path: string, file: string) => ['.spec.ts', '.flows.ts'].some((ext) => basename(path) === suiteBaseName(file) + ext);
    const shared = [...all].filter((p) => !compiledSuites.some((c) => isOwn(p, c.file)));
    compiledSuites.forEach((c, i) => (c.outcome.written = [...c.outcome.written.filter((p) => isOwn(p, c.file)), ...(i === 0 ? shared : [])]));
  } finally {
    await browser?.close();
  }

  if (!opts.frozen) {
    if (JSON.stringify(lock) !== original || !existsSync(lockPath)) writeLock(lockPath, lock);
    appendUsage(opts.cwd, { type: 'compile', ts: new Date().toISOString(), ...report.stats });
  }
  return report;
}

/** Throws when an app that has to be opened to compile does not answer. Suites with mocks may not need a server. */
async function requireApps(opts: CompileOptions, files: string[], lock: LockFile): Promise<void> {
  const urls: string[] = [];
  for (const file of files) {
    let suite: Suite;
    try {
      suite = loadSuiteFile(file);
    } catch {
      continue; // reported by the compile loop
    }
    const url = filledBaseURL(suite.baseURL ?? opts.config.baseURL);
    if (!url || suite.mocks.length > 0) continue;
    const needsBrowser = suite.tests
      .filter((t) => !opts.only?.length || opts.only.includes(t.id))
      .flatMap((t) => expandTest(suite, t.steps))
      .some((s) => {
        const entry = lock.steps[s.hash];
        return opts.force || !entry || (opts.config.codeStyle === 'pom' && lacksPage(entry));
      });
    if (needsBrowser) urls.push(url);
  }
  const down = await unreachableApps(urls);
  if (down.length > 0) throw new Error(appDownMessage(down));
}

/** Everything needed to compile the steps of one test in a browser. */
export interface TestCompileEnv {
  browser: Browser;
  config: QAceConfig;
  provider: LLMProvider | undefined;
  lock: LockFile;
  lockPath: string;
  stats: CompileReport['stats'];
  log: (message: string) => void;
  force: boolean;
  /** Declarative mocks installed in the compile browser, so verification sees the same network as the test. */
  mocks?: MockDef[];
}

/**
 * Compiles the missing steps of one test: replays cached steps, resolves new ones (deterministic parser first, then the
 * provider) and saves the lock file after every step. Used by `q-ace compile` and by the MCP server.
 */
export async function compileTestSteps(
  env: TestCompileEnv,
  suite: Suite,
  testId: string,
  steps: PlannedStep[],
  rows: Array<Record<string, unknown>>,
  secrets: Record<string, string>,
): Promise<TestOutcome> {
  const { lock, lockPath, stats, log } = env;
  const baseURL = resolveBase(suite.baseURL ?? env.config.baseURL);
  const context: BrowserContext = await env.browser.newContext(baseURL ? { baseURL } : {});
  // The first check that did not hold. The code is still written: the test is meant to fail until the product (or the YAML) is fixed.
  let broken: string | undefined;
  try {
    const page = await context.newPage();
    if (env.mocks?.length) await mockRoutes(page, env.mocks);
    const session: Session = {
      page,
      ctx: { data: { ...(rows[0] ?? {}) }, env: process.env, secrets },
      secrets,
      provider: env.provider,
      config: env.config,
      stats,
      log,
      lock,
      model: env.provider?.id ?? 'deterministic',
    };
    for (const s of steps) {
      const entry = lock.steps[s.hash];
      if (entry && !env.force) {
        // Replay cached work so the browser is in the right state for the next new step.
        let learned = false;
        for (const [index, a] of entry.actions.entries()) {
          // Only the page is recorded; the locator and what is asserted stay as they are.
          if ('target' in a && a.target && !a.target.page) {
            const key = pageKey(page.url());
            if (key) {
              a.target.page = key;
              learned = true;
            }
          }
          try {
            await runAction(page, a, session.ctx);
          } catch (e) {
            if (a.type === 'expect' || a.type === 'api') {
              broken ??= (e as Error).message;
              continue;
            }
            // The saved element is not found any more (the page changed). Only when nothing of this step has
            // run yet, look for it again; the checks of the step are kept exactly as they were.
            const found = index === 0 ? await findAgain(session, s.step, entry.actions) : undefined;
            if (!found) throw e;
            const checks = entry.actions.filter((x) => x.type === 'expect');
            for (const check of checks) {
              try {
                await runAction(page, check, session.ctx);
              } catch (failed) {
                broken ??= (failed as Error).message;
              }
            }
            lock.steps[s.hash] = { actions: [...found.actions, ...checks], ...(found.llm ? { model: session.model } : {}), compiledAt: new Date().toISOString() };
            writeLock(lockPath, lock);
            log(`  ~ ${s.title}  [the saved locator no longer matched, compiled again]`);
            break;
          }
        }
        if (learned) writeLock(lockPath, lock);
        stats.cachedSteps++;
        continue;
      }
      const apiCall = apiOf(s.step);
      if (apiCall) {
        // An API step needs no LLM: it is stored as is, and run once now to verify it and to learn the values it saves.
        const action: CompiledAction = { type: 'api', call: apiCall };
        let failure: string | undefined;
        try {
          await runAction(page, action, session.ctx);
        } catch (e) {
          failure = (e as Error).message;
        }
        broken ??= failure;
        lock.steps[s.hash] = { actions: [action], compiledAt: new Date().toISOString() };
        log(`  + ${s.title}  [deterministic]${failure ? '  (does not pass yet)' : ''}`);
        writeLock(lockPath, lock);
        continue;
      }
      let done: StepResult;
      try {
        done = await compileStep(session, s.step, s.title);
      } catch (e) {
        // Remembered, so the generated test can say why this step has no code instead of only asking for a compile.
        lock.failed = { ...lock.failed, [s.hash]: { message: (e as Error).message.split(/\r?\n/)[0]!.slice(0, 300), at: new Date().toISOString() } };
        writeLock(lockPath, lock);
        throw e;
      }
      if (lock.failed?.[s.hash]) {
        delete lock.failed[s.hash];
      }
      lock.steps[s.hash] = { actions: done.actions, ...(done.model ? { model: done.model } : {}), compiledAt: new Date().toISOString() };
      broken ??= done.failure;
      log(`  + ${s.title}  [${done.model ? 'LLM' : 'deterministic'}]${done.failure ? '  (does not pass yet)' : ''}`);
      // Save as we go: a later failure must not throw away steps that did compile.
      writeLock(lockPath, lock);
    }
    if (broken) return { id: testId, status: 'failed', message: `${broken} (the test was generated and will fail when run)` };
    return { id: testId, status: 'compiled' };
  } catch (e) {
    return { id: testId, status: 'failed', message: `${broken ?? (e as Error).message} (the test was generated; what could not be compiled fails when run)` };
  } finally {
    await context.close();
  }
}

export interface GeneratedFile {
  path: string;
  content: string;
}

/** The files compiling would write for a suite (spec and flows), without writing them. */
export function generatedFiles(cwd: string, config: QAceConfig, file: string, suite: Suite, lock: LockFile, inputs: Pick<Inputs, 'rows' | 'mocks'>, pom?: PomModel): GeneratedFile[] {
  const rendered = renderSuite(suite, lock, relative(cwd, file), inputs, { inRunHeal: healsInRun(config), ...(pom ? { pom } : {}) });
  const base = suiteBaseName(file);
  const outDir = join(cwd, config.outDir);
  const out: GeneratedFile[] = [];
  if (rendered.spec) out.push({ path: join(outDir, `${base}.spec.ts`), content: rendered.spec });
  if (rendered.flows) out.push({ path: join(outDir, `${base}.flows.ts`), content: rendered.flows });
  return out;
}

/**
 * Like `generatedFiles`; with `codeStyle: pom` the page classes are shared, so the result also holds them and the code of
 * every other suite: a method name can never change under a spec that is left as it was.
 */
export async function outputFiles(cwd: string, config: QAceConfig, file: string, suite: Suite, lock: LockFile, inputs: Pick<Inputs, 'rows' | 'mocks'>): Promise<GeneratedFile[]> {
  if (config.codeStyle !== 'pom') return generatedFiles(cwd, config, file, suite, lock, inputs);
  const suites = [{ file, suite, inputs }];
  let unreadable = false;
  for (const other of knownSuites(cwd, config)) {
    // Specs are named by base name, so the suite being written wins over a namesake.
    if (suiteBaseName(other) === suiteBaseName(file)) continue;
    try {
      const loaded = loadSuiteFile(other);
      const generated = ['.spec.ts', '.flows.ts'].some((ext) => existsSync(join(cwd, config.outDir, suiteBaseName(other) + ext)));
      const steps = [...Object.values(loaded.flows).flatMap(expandSteps), ...loaded.tests.flatMap((t) => expandTest(loaded, t.steps))];
      if (!generated && !steps.every((x) => lock.steps[x.hash])) continue;
      suites.push({ file: other, suite: loaded, inputs: await resolveInputs({ cwd, suite: loaded, lock }) });
    } catch (e) {
      if (!(e instanceof SuiteError)) throw e;
      unreadable = true;
    }
  }
  // A suite that cannot be read may still have specs on disk: then keep every compiled locator, so nothing they use goes away.
  const entries = unreadable
    ? Object.values(lock.steps)
    : suites.flatMap((s) =>
        [...Object.values(s.suite.flows).flatMap(expandSteps), ...s.suite.tests.flatMap((t) => expandTest(s.suite, t.steps))].flatMap(
          (x) => lock.steps[x.hash] ?? [],
        ),
      );
  const pom = buildPomModel(entries);
  return [
    ...pom.files.map((p) => ({ path: join(cwd, config.outDir, 'pages', `${p.className}.ts`), content: p.content })),
    ...suites.flatMap((s) => generatedFiles(cwd, config, s.file, s.suite, lock, s.inputs, pom)),
  ];
}

/** The suites in `suitesDir`, plus any other suite that already has generated code (compiled by path). */
function knownSuites(cwd: string, config: QAceConfig): string[] {
  const out = new Set(existsSync(join(cwd, config.suitesDir)) ? findSuiteFiles(cwd, [config.suitesDir]) : []);
  const outDir = join(cwd, config.outDir);
  for (const name of existsSync(outDir) ? readdirSync(outDir) : []) {
    if (!name.endsWith('.ts')) continue;
    const source = /^\/\/ Generated by Q-Ace from (.+?)\. Edit the YAML/.exec(readFileSync(join(outDir, name), 'utf8'))?.[1];
    if (source && existsSync(join(cwd, source))) out.add(join(cwd, source));
  }
  return [...out].sort();
}

/** Removes page classes that nothing uses any more. Files without the Q-Ace header are never touched. */
function removeUnusedPages(cwd: string, config: QAceConfig, keep: Set<string>): void {
  const outDir = join(cwd, config.outDir);
  const dir = join(outDir, 'pages');
  if (!existsSync(dir)) return;
  // After switching back to "flat", specs that were not regenerated yet may still import the classes.
  const code = readdirSync(outDir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n');
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!name.endsWith('.ts') || keep.has(path) || code.includes(`from './pages/${name.slice(0, -3)}'`)) continue;
    if (readFileSync(path, 'utf8').startsWith(PAGE_HEADER)) unlinkSync(path);
  }
}

/**
 * Writes `<suite>.spec.ts` and `<suite>.flows.ts` with every test; returns the relative paths written.
 * Without `inputs` the data and mocks stored so far are used (nothing is created with an LLM).
 */
export async function writeSuiteFiles(cwd: string, config: QAceConfig, file: string, suite: Suite, lock: LockFile, inputs?: Pick<Inputs, 'rows' | 'mocks'>): Promise<string[]> {
  const resolved = inputs ?? (await resolveInputs({ cwd, suite, lock }));
  const written: string[] = [];
  const files = await outputFiles(cwd, config, file, suite, lock, resolved);
  for (const g of files) {
    mkdirSync(dirname(g.path), { recursive: true });
    if (!existsSync(g.path) || readFileSync(g.path, 'utf8') !== g.content) writeFileSync(g.path, g.content, 'utf8');
    written.push(relative(cwd, g.path));
  }
  recordGenerated(cwd, files);
  removeUnusedPages(cwd, config, new Set(files.map((g) => g.path)));
  return written;
}

export function resolveBase(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = process.env[name];
    if (v === undefined) throw new Error(`baseURL needs environment variable ${name}, which is not set`);
    return v;
  });
}

export function collectSecrets(suite: Suite): Record<string, string> {
  const names = new Set(envRefs(JSON.stringify(suite)));
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = process.env[n];
    if (v) out[n] = v;
  }
  return out;
}

export interface PlannedStep {
  step: FlowStep;
  title: string;
  hash: string;
}

/** Flattens `use: flow` calls: the flow's steps are compiled in place so the browser state is right. */
export function expandTest(suite: Suite, steps: Suite['tests'][number]['steps']): PlannedStep[] {
  const flat: FlowStep[] = [];
  for (const s of steps) {
    if (typeof s === 'object' && 'use' in s) flat.push(...(suite.flows[s.use] ?? []));
    else flat.push(s);
  }
  return expandSteps(flat);
}

// ---------- Compiling one step ----------

interface StepResult {
  actions: CompiledAction[];
  /** Set when the LLM was used. */
  model?: string;
  /** An expected result that did not hold when it was checked. */
  failure?: string;
}

async function compileStep(s: Session, step: FlowStep, title: string): Promise<StepResult> {
  const written = stepText(step);
  const check = written !== undefined && written !== '' && isCheckStep(written);
  const text = check ? undefined : written;
  const expectations = check ? [written, ...stepExpects(step)] : stepExpects(step);
  const actions: CompiledAction[] = [];
  let usedLlm = false;
  let failure: string | undefined;

  // Phase 1: what the step does (verification-only steps have no action).
  if (text) {
    const done = await compileActions(s, text);
    actions.push(...done.actions);
    usedLlm ||= done.llm;
  }

  // Phase 2: what should be true afterwards.
  if (expectations.length > 0) {
    const asserts = await compileAssertions(s, expectations);
    actions.push(...asserts.actions);
    usedLlm ||= asserts.llm;
    failure = asserts.failure;
  }
  if (usedLlm) s.stats.llmSteps++;
  else s.stats.deterministicSteps++;
  void title;
  return { actions, ...(usedLlm ? { model: s.model } : {}), ...(failure ? { failure } : {}) };
}

/**
 * Compiles the actions of a cached step again, or returns undefined when that does not work. A step that names its
 * element (Click "Save") is only matched by that name, so the LLM can never swap in a different element; and the
 * result must do the same kinds of actions as before, because the entry is shared by every test with this step.
 */
async function findAgain(s: Session, step: FlowStep, saved: CompiledAction[]): Promise<{ actions: CompiledAction[]; llm: boolean } | undefined> {
  const text = stepText(step);
  if (!text) return undefined;
  const kinds = (actions: CompiledAction[]) => actions.filter((a) => a.type !== 'expect').map((a) => a.type).join();
  const named = parseStep(text) !== undefined;
  try {
    const found = await compileActions(named ? { ...s, provider: undefined } : s, text);
    return kinds(found.actions) === kinds(saved) ? found : undefined;
  } catch {
    return undefined;
  }
}

/** `hint` seeds the first prompt with what went wrong before (used by healing). */
export async function compileActions(s: Session, text: string, hint?: string): Promise<{ actions: CompiledAction[]; llm: boolean }> {
  const parsed = parseStep(text);
  if (parsed?.kind === 'goto' && !hint) {
    const action: CompiledAction = { type: 'goto', url: parsed.url };
    await runAction(s.page, action, s.ctx);
    return { actions: [action], llm: false };
  }

  let feedback: string | undefined = hint;
  let snapshot: Snapshot | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    snapshot = await takeSnapshot(s.page);
    let raw: RawAction[] | undefined;
    let llm = false;

    // First attempt: try the deterministic parser against the snapshot.
    if (attempt === 0 && parsed) {
      raw = await deterministicActions(parsed, snapshot, s.ctx, s.page);
    }
    if (!raw) {
      llm = true;
      const reply = await askLlm(s, ACTIONS_SYSTEM, actionsPrompt(text, s.page.url(), redactSecrets(snapshot.text, s.secrets), feedback), RawActions);
      if (!reply.ok) {
        feedback = reply.error;
        continue;
      }
      if ('cannot' in reply.value) throw new Error(`step "${text}" cannot be done: ${reply.value.cannot}`);
      raw = reply.value.actions;
    }
    try {
      const compiled = await resolveActions(s, raw, snapshot);
      for (const a of compiled) await runAction(s.page, a, s.ctx);
      return { actions: compiled, llm };
    } catch (e) {
      feedback = (e as Error).message.split('\n')[0];
      if (!llm && !s.provider) throw e;
    }
  }
  throw new Error(`step "${text}" could not be compiled: ${feedback ?? 'unknown error'}`);
}

async function deterministicActions(
  parsed: NonNullable<ReturnType<typeof parseStep>>,
  snapshot: Snapshot,
  ctx: ValueContext,
  page: Page,
): Promise<RawAction[] | undefined> {
  if (parsed.kind === 'click') {
    const name = tryResolve(parsed.name, ctx);
    const hit = matchByName(snapshot.entries.values(), 'clickable', name);
    return hit ? [{ type: 'click', ref: hit.ref }] : undefined;
  }
  if (parsed.kind === 'fill') {
    const name = tryResolve(parsed.name, ctx);
    const hit = matchByName(snapshot.entries.values(), 'field', name) ?? (await matchFieldByTexts(page, snapshot, name));
    return hit ? [{ type: 'fill', ref: hit.ref, value: parsed.value }] : undefined;
  }
  return undefined;
}

/** Reads placeholder / aria-label / label text of the fields on the page (no LLM involved). */
async function matchFieldByTexts(page: Page, snapshot: Snapshot, name: string) {
  const fields = [...snapshot.entries.values()].filter((e) => isFieldRole(e.role)).slice(0, 40);
  const withTexts: FieldTexts[] = [];
  for (const entry of fields) {
    const texts = await page
      .locator(`aria-ref=${entry.ref}`)
      .evaluate((el) => {
        const e = el as HTMLInputElement;
        const labels = e.labels ? Array.from(e.labels).map((l) => (l.textContent ?? '').trim()) : [];
        return [e.getAttribute('placeholder'), e.getAttribute('aria-label'), ...labels].filter((t): t is string => !!t && !!t.trim());
      }, undefined, { timeout: 1000 })
      .catch(() => [] as string[]);
    withTexts.push({ entry, texts });
  }
  return matchByFieldTexts(withTexts, name);
}

/** Names may contain {{data}}; use the sample row for matching, or the raw text when it cannot be resolved. */
function tryResolve(name: string, ctx: ValueContext): string {
  return name.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, p: string) => {
    let cur: unknown = ctx.data;
    for (const k of p.split('.')) {
      if (cur && typeof cur === 'object' && k in cur) cur = (cur as Record<string, unknown>)[k];
      else return m;
    }
    return String(cur);
  });
}

/** The locators of a snapshot element, plus the page it is on (recorded in every code style, so switching is cheap). */
async function pagedTarget(s: Session, ref: string, snapshot: Snapshot): Promise<ElementTarget> {
  const target = await buildTarget(s.page, ref, snapshot.entries.get(ref), s.config.testIdAttribute);
  const page = pageKey(s.page.url());
  return page ? { ...target, page } : target;
}

async function resolveActions(s: Session, raw: RawAction[], snapshot: Snapshot): Promise<CompiledAction[]> {
  // Resolve every ref to a locator first: after the first action the page may change and refs go stale.
  const target = (ref: string) => pagedTarget(s, ref, snapshot);
  const out: CompiledAction[] = [];
  for (const a of raw) {
    switch (a.type) {
      case 'goto':
        out.push({ type: 'goto', url: a.url });
        break;
      case 'fill':
      case 'select':
        out.push({ type: a.type, target: await target(a.ref), value: a.value });
        break;
      case 'press':
        out.push({ type: 'press', ...(a.ref ? { target: await target(a.ref) } : {}), key: a.key });
        break;
      default:
        out.push({ type: a.type, target: await target(a.ref) });
    }
  }
  return out;
}

async function compileAssertions(s: Session, expectations: string[]): Promise<{ actions: CompiledAction[]; llm: boolean; failure?: string }> {
  const out: CompiledAction[] = [];
  const rest: string[] = [];
  for (const e of expectations) {
    const p = parseExpect(e);
    if (p?.kind === 'text-visible') out.push({ type: 'expect', kind: 'textVisible', value: p.text });
    else if (p?.kind === 'text-hidden') out.push({ type: 'expect', kind: 'textHidden', value: p.text });
    else if (p?.kind === 'url-contains') out.push({ type: 'expect', kind: 'url', value: p.value, match: 'contains' });
    else rest.push(e);
  }
  let llm = false;
  if (rest.length > 0) {
    llm = true;
    let feedback: string | undefined;
    let ok = false;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !ok; attempt++) {
      const snapshot = await takeSnapshot(s.page);
      const reply = await askLlm(s, ASSERT_SYSTEM, assertPrompt(rest, s.page.url(), redactSecrets(snapshot.text, s.secrets), feedback), RawAssertions);
      if (!reply.ok) {
        feedback = reply.error;
        continue;
      }
      if ('cannot' in reply.value) throw new Error(`expected result cannot be checked: ${reply.value.cannot}`);
      const covered = new Set(reply.value.assertions.map((a) => a.for));
      const missing = rest.map((_e, i) => i + 1).filter((n) => !covered.has(n));
      const stray = [...covered].filter((n) => n < 1 || n > rest.length);
      if (missing.length > 0 || stray.length > 0) {
        feedback =
          missing.length > 0
            ? `no assertion for expected result number(s) ${missing.join(', ')}; every expected result needs one`
            : `assertion "for" must be between 1 and ${rest.length}`;
        continue;
      }
      try {
        const compiled = await resolveAssertions(s, reply.value.assertions, snapshot);
        // Verify now: an assertion that fails here is reported, never silently weakened.
        for (const a of compiled) await runAction(s.page, a, s.ctx);
        out.push(...compiled);
        ok = true;
      } catch (e) {
        feedback = (e as Error).message.split('\n')[0];
      }
    }
    if (!ok) {
      throw new Error(
        `expected result(s) could not be verified: ${rest.join('; ')} (${feedback ?? 'unknown error'}). ` +
          'This may be a real product bug; Q-Ace never weakens assertions.',
      );
    }
  }
  // Deterministic assertions also run once against the live page. Their code is exactly what the YAML says,
  // so it is kept even when the check does not hold now.
  let failure: string | undefined;
  for (const a of out.filter((x) => x.type === 'expect' && (x.kind === 'textVisible' || x.kind === 'textHidden' || x.kind === 'url'))) {
    try {
      await runAction(s.page, a, s.ctx);
    } catch (e) {
      failure ??= (e as Error).message;
    }
  }
  return { actions: out, llm, ...(failure ? { failure } : {}) };
}

async function resolveAssertions(s: Session, raw: RawAssertion[], snapshot: Snapshot): Promise<CompiledAction[]> {
  const target = (ref: string) => pagedTarget(s, ref, snapshot);
  const out: CompiledAction[] = [];
  for (const a of raw) {
    switch (a.type) {
      case 'url':
      case 'title':
        out.push({ type: 'expect', kind: a.type, value: a.value, match: a.match });
        break;
      case 'text':
      case 'value':
        out.push({ type: 'expect', kind: a.type, target: await target(a.ref), value: a.value });
        break;
      default:
        if (a.ref) out.push({ type: 'expect', kind: a.type, target: await target(a.ref) });
        else if (a.text && a.type === 'visible') out.push({ type: 'expect', kind: 'textVisible', value: a.text });
        else if (a.text && a.type === 'hidden') out.push({ type: 'expect', kind: 'textHidden', value: a.text });
        else throw new Error(`assertion "${a.type}" needs a "ref"`);
    }
  }
  return out;
}

async function askLlm<T>(
  s: Session,
  system: string,
  user: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string; path: PropertyKey[] }> } } },
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  if (!s.provider) {
    throw new Error('this step needs an LLM, but no provider is configured (set an API key; see .env.example)');
  }
  const res = await s.provider.complete({ system, user, jsonMode: true, cacheSystem: true, maxTokens: 1500 });
  let json: unknown;
  try {
    json = extractJson(res.text);
  } catch (e) {
    return { ok: false, error: `your reply was not valid JSON (${(e as Error).message})` };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, error: `your JSON did not match the format: ${first ? `${first.path.join('.')} ${first.message}` : 'unknown'}` };
  }
  return { ok: true, value: parsed.data };
}

export { stepHash };
