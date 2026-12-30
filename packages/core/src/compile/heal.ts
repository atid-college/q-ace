import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { startAppServers } from '../app-server.js';
import type { QAceConfig } from '../config.js';
import type { TestFailure } from '../failures.js';
import { stepText } from '../hash.js';
import type { LLMProvider } from '../llm/types.js';
import { loadSuiteFile } from '../load.js';
import { readLock, writeLock, type LockEntry, type LockFile } from '../lock.js';
import type { Suite } from '../schema.js';
import { actionToCode, runAction, type CompiledAction } from './actions.js';
import { resolveInputs } from '../data.js';
import { LLM_HEAL_MARK, mockRoutes, type MockDef } from '../runtime/index.js';
import { collectSecrets, compileActions, expandTest, resolveBase, writeSuiteFiles, type Session } from './compiler.js';
import type { ElementTarget } from './locator.js';

export type HealStatus =
  | 'healed-fallback' // a stored fallback locator worked (no LLM)
  | 'healed-llm' // the step was re-resolved by the LLM / agent
  | 'unresolved' // nothing worked
  | 'blocked-assertion' // the step healed, but an expected result still fails: possibly a real bug, nothing changed
  | 'skipped'; // not a healable failure

export interface HealFinding {
  testId: string;
  suite?: string;
  stepTitle?: string;
  stepIndex?: number;
  kind: TestFailure['kind'];
  status: HealStatus;
  reason: string;
  error: string;
  /** Old and new generated code of the step's actions (assertions are never touched). */
  before?: string[];
  after?: string[];
  model?: string;
  /** Lock entry to store when the healing is applied. */
  patch?: { hash: string; entry: LockEntry };
  applied?: boolean;
  /** The user rejected this suggestion in the UI. */
  rejected?: boolean;
  /** Found while the tests ran (in-run healing, see inrun.ts) rather than by healing a failure afterwards. */
  inRun?: boolean;
}

export interface HealEnv {
  cwd: string;
  config: QAceConfig;
  browser: Browser;
  /** Needed for the LLM stage only. */
  provider?: LLMProvider | undefined;
  log?: (m: string) => void;
}

const isExpect = (a: CompiledAction) => a.type === 'expect';
const codeOf = (actions: CompiledAction[]) => actions.map((a) => actionToCode(a));

const skipped = (f: TestFailure, reason: string, extra: Partial<HealFinding> = {}): HealFinding => ({
  testId: f.testId,
  kind: f.kind,
  status: 'skipped',
  reason,
  error: firstLine(f.message),
  ...extra,
});
const firstLine = (m: string) => m.split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? '';

/** Everything a healing attempt for one failed step needs. */
export interface StepContext {
  suite: Suite;
  suiteFile: string;
  testId: string;
  steps: ReturnType<typeof expandTest>;
  index: number;
  rows: Array<Record<string, unknown>>;
  mocks: MockDef[];
}

/** Locates the failing step in the YAML suites (via the marker hash and the test id). */
export async function locateStep(cwd: string, f: TestFailure, lock: LockFile): Promise<StepContext | string> {
  if (!f.marker || !f.source) return 'the failing line is not inside a Q-Ace step (no marker found); hand-edited code is never healed';
  const suiteFile = join(cwd, f.source);
  let suite: Suite;
  try {
    suite = loadSuiteFile(suiteFile);
  } catch (e) {
    return `cannot load ${f.source}: ${(e as Error).message.split('\n')[0]}`;
  }
  const test = suite.tests.find((t) => t.id === f.testId);
  if (!test) return `test ${f.testId} is not in ${f.source} any more`;
  const inputs = await resolveInputs({ cwd, suite, lock });
  const rows = inputs.rows.get(test.id);
  if (!rows) return inputs.errors.get(test.id) ?? 'the test data could not be resolved';
  const steps = expandTest(suite, test.steps);
  const index = steps.findIndex((s) => s.hash === f.marker!.hash);
  if (index < 0) return 'the YAML changed since the code was generated: run "q-ace compile" first';
  return { suite, suiteFile, testId: test.id, steps, index, rows, mocks: inputs.mocks };
}

async function openPage(env: HealEnv, ctx: StepContext): Promise<{ context: BrowserContext; page: Page }> {
  const baseURL = resolveBase(ctx.suite.baseURL ?? env.config.baseURL);
  const context = await env.browser.newContext(baseURL ? { baseURL } : {});
  const page = await context.newPage();
  if (ctx.mocks.length) await mockRoutes(page, ctx.mocks);
  return { context, page };
}

/** Replays the cached steps before `index`, so the page is in the state the failing step starts from. */
async function replayBefore(page: Page, ctx: StepContext, lock: LockFile, session: Session): Promise<void> {
  for (const s of ctx.steps.slice(0, ctx.index)) {
    const entry = lock.steps[s.hash];
    if (!entry) throw new Error(`an earlier step ("${s.title}") is not compiled`);
    for (const a of entry.actions) await runAction(page, a, session.ctx);
  }
}

const withPrimary = (t: ElementTarget, i: number): ElementTarget => {
  const all = [t.primary, ...t.fallbacks];
  const chosen = all[i]!;
  return { ...t, primary: chosen, fallbacks: all.filter((_x, j) => j !== i && j !== 0) };
};

/** Stage 1, no LLM: perform the step's actions; where a locator fails, try the stored fallbacks in order. */
async function tryFallbacks(page: Page, actions: CompiledAction[], session: Session): Promise<{ actions: CompiledAction[]; changed: boolean } | undefined> {
  const out: CompiledAction[] = [];
  let changed = false;
  for (const a of actions) {
    if (!('target' in a) || !a.target || a.type === 'expect') {
      await runAction(page, a, session.ctx);
      out.push(a);
      continue;
    }
    const options = [a.target.primary, ...a.target.fallbacks];
    let done: CompiledAction | undefined;
    for (let i = 0; i < options.length && !done; i++) {
      const candidate = { ...a, target: i === 0 ? a.target : withPrimary(a.target, i) } as CompiledAction;
      try {
        await runAction(page, candidate, session.ctx, 2500);
        done = candidate;
        if (i > 0) changed = true;
      } catch {
        /* try the next one */
      }
    }
    if (!done) return undefined;
    out.push(done);
  }
  return { actions: out, changed };
}

/**
 * Heals one failed test. The order is fixed: stored fallback locators (no LLM), then the LLM with the step's intent,
 * the old code and the error, then verification in the browser. Assertions (`expect`) are carried over unchanged and
 * re-checked; if one fails the finding is `blocked-assertion` and nothing is changed.
 */
export async function healFailure(env: HealEnv, f: TestFailure, lock: LockFile): Promise<HealFinding> {
  if (f.message.includes(LLM_HEAL_MARK)) return skipped(f, 'already healed by the LLM during the run: review the in-run suggestion');
  if (f.kind !== 'locator') {
    const why: Record<string, string> = {
      assertion: 'an expected result no longer holds. Q-Ace never changes assertions, because this may be a real product bug. If the change is intended, edit the expected result in the suite and compile again',
      timeout: 'a timeout is not a locator problem',
      'app-error': 'the application returned an error: not a test problem',
      environment: 'environment problem (network, browser or server): not a test problem',
      'not-compiled': 'the step has no compiled code: fix the step in the suite and compile again',
      unknown: 'could not classify the error as a locator problem',
    };
    return skipped(f, why[f.kind] ?? 'not healable');
  }
  const located = await locateStep(env.cwd, f, lock);
  if (typeof located === 'string') return skipped(f, located);
  const ctx = located;
  const step = ctx.steps[ctx.index]!;
  const entry = lock.steps[step.hash];
  const base: Partial<HealFinding> = {
    suite: relative(env.cwd, ctx.suiteFile).replace(/\\/g, '/'),
    stepTitle: step.title,
    stepIndex: ctx.index + 1,
  };
  if (!entry) return skipped(f, 'the step is not in the lock file: run "q-ace compile"', base);
  const text = stepText(step.step);
  if (!text) return skipped(f, 'a verification-only step has nothing to heal', base);

  const oldActions = entry.actions.filter((a) => !isExpect(a));
  const expects = entry.actions.filter(isExpect);
  const before = codeOf(oldActions);
  const secrets = collectSecrets(ctx.suite);
  const mk = (page: Page): Session => ({
    page,
    ctx: { data: ctx.rows[0] ?? {}, env: process.env },
    secrets,
    provider: env.provider,
    config: env.config,
    stats: { cachedSteps: 0, deterministicSteps: 0, llmSteps: 0 },
    log: env.log ?? (() => undefined),
    lock,
    model: env.provider?.id ?? 'deterministic',
  });

  const finish = async (page: Page, session: Session, newActions: CompiledAction[], status: 'healed-fallback' | 'healed-llm', model?: string): Promise<HealFinding> => {
    try {
      for (const a of expects) await runAction(page, a, session.ctx); // assertions are re-checked, never changed
    } catch (e) {
      return {
        testId: f.testId, kind: f.kind, ...base, status: 'blocked-assertion', error: firstLine(f.message), before,
        after: codeOf(newActions),
        reason: `the step works again, but an expected result fails (${firstLine((e as Error).message)}). This may be a real product bug; nothing was changed.`,
      };
    }
    const newEntry: LockEntry = { actions: [...newActions, ...expects], ...(model ? { model } : {}), compiledAt: new Date().toISOString() };
    return {
      testId: f.testId, kind: f.kind, ...base, status, error: firstLine(f.message), before, after: codeOf(newActions),
      reason: status === 'healed-fallback' ? 'a stored fallback locator matches' : 'the step was resolved again against the current page',
      ...(model ? { model } : {}), patch: { hash: step.hash, entry: newEntry },
    };
  };

  // Stage 1: fallbacks.
  {
    const { context, page } = await openPage(env, ctx);
    try {
      const session = mk(page);
      await replayBefore(page, ctx, lock, session);
      const healed = await tryFallbacks(page, oldActions, session).catch(() => undefined);
      if (healed && !healed.changed) {
        return { testId: f.testId, kind: f.kind, ...base, status: 'unresolved', error: firstLine(f.message), before, reason: 'the step works when run on its own: the failure may be timing or flakiness, not a changed page' };
      }
      if (healed) return await finish(page, session, healed.actions, 'healed-fallback');
    } catch (e) {
      return skipped(f, `could not reach the failing step: ${firstLine((e as Error).message)}`, base);
    } finally {
      await context.close();
    }
  }

  // Stage 2: the LLM (or the user's agent), starting from a fresh page.
  if (!env.provider) {
    return { testId: f.testId, kind: f.kind, ...base, status: 'unresolved', error: firstLine(f.message), before, reason: 'no stored fallback matched and no LLM is configured (set an API key or use MCP mode)' };
  }
  const { context, page } = await openPage(env, ctx);
  try {
    const session = mk(page);
    await replayBefore(page, ctx, lock, session);
    const hint =
      `this step was compiled to the code below, but it no longer works on the current page.\nOLD CODE:\n${before.join('\n')}\nERROR: ${firstLine(f.message)}\n` +
      'Find the element that matches the step text now. Keep the same intent; do not change what the step does.';
    const done = await compileActions(session, text, hint);
    return await finish(page, session, done.actions, 'healed-llm', done.llm ? env.provider.id : undefined);
  } catch (e) {
    return { testId: f.testId, kind: f.kind, ...base, status: 'unresolved', error: firstLine(f.message), before, reason: firstLine((e as Error).message) };
  } finally {
    await context.close();
  }
}

/** Writes the patches of healed findings to the lock file and regenerates the specs. Returns the findings applied. */
export async function applyPatches(cwd: string, config: QAceConfig, findings: HealFinding[]): Promise<HealFinding[]> {
  const lockPath = join(cwd, config.lockFile);
  const lock = readLock(lockPath);
  const applied = findings.filter((x) => x.patch);
  if (applied.length === 0) return [];
  for (const x of applied) lock.steps[x.patch!.hash] = x.patch!.entry;
  writeLock(lockPath, lock);
  for (const file of new Set(applied.map((x) => x.suite!))) {
    const abs = join(cwd, file);
    await writeSuiteFiles(cwd, config, abs, loadSuiteFile(abs), lock);
  }
  for (const x of applied) x.applied = true;
  return applied;
}

/**
 * A broken locator is usually broken in every step that uses it, but a test stops at its first failure, so only the first
 * one is found. For each healed step, the other steps of the same suite that use exactly the same broken locator get the same
 * locator change (actions only, never an expected result).
 */
function propagate(cwd: string, lock: LockFile, findings: HealFinding[]): HealFinding[] {
  const out: HealFinding[] = [];
  const patched = new Set(findings.flatMap((x) => (x.patch ? [x.patch.hash] : [])));
  const key = (t: unknown) => JSON.stringify(t);
  const reported = new Set(findings.map((x) => `${x.testId}#${x.stepIndex ?? ''}`)); // a step that already has a finding keeps it
  for (const f of [...findings]) {
    if (!f.patch || !f.suite || f.inRun) continue;
    const oldEntry = lock.steps[f.patch.hash];
    if (!oldEntry) continue;
    const olds = oldEntry.actions.filter((a) => !isExpect(a));
    const news = f.patch.entry.actions.filter((a) => !isExpect(a));
    const changes = new Map<string, ElementTarget>(); // old primary locator -> the healed target
    olds.forEach((a, i) => {
      const n = news[i];
      if ('target' in a && a.target && n && 'target' in n && n.target && key(a.target.primary) !== key(n.target.primary)) changes.set(key(a.target.primary), n.target);
    });
    if (changes.size === 0) continue;
    let suite: Suite;
    try {
      suite = loadSuiteFile(join(cwd, f.suite));
    } catch {
      continue;
    }
    for (const test of suite.tests) {
      expandTest(suite, test.steps).forEach((st, index) => {
        const entry = lock.steps[st.hash];
        if (!entry || patched.has(st.hash) || reported.has(`${test.id}#${index + 1}`)) return;
        let touched = false;
        const actions = entry.actions.map((a) => {
          if (isExpect(a) || !('target' in a) || !a.target) return a;
          const healed = changes.get(key(a.target.primary));
          if (!healed) return a;
          touched = true;
          return { ...a, target: healed } as CompiledAction;
        });
        if (!touched) return;
        patched.add(st.hash);
        out.push({
          testId: test.id, suite: f.suite, stepTitle: st.title, stepIndex: index + 1, kind: 'locator', status: f.status,
          error: f.error, before: codeOf(entry.actions.filter((a) => !isExpect(a))), after: codeOf(actions.filter((a) => !isExpect(a))),
          reason: `the same locator as in ${f.testId} step ${f.stepIndex ?? ''}, which was healed: the same change is proposed here`,
          patch: { hash: st.hash, entry: { ...entry, actions, compiledAt: new Date().toISOString() } },
        });
      });
    }
  }
  return out;
}

export interface HealRunOptions extends HealEnv {
  failures: TestFailure[];
  mode: 'suggest' | 'apply';
  /** The arguments of the failed `playwright test` run: they say which config (and so which `webServer`) to use. */
  playwrightArgs?: string[];
}

/** Heals every failure (one finding each); with mode `apply` the patches are written to the lock file and specs. */
export async function healAll(opts: HealRunOptions): Promise<HealFinding[]> {
  const lock = readLock(join(opts.cwd, opts.config.lockFile));
  const findings: HealFinding[] = [];
  // The same step failing in several browsers is one problem, and a generated file whose suite is gone is one problem too.
  const seen = new Set<string>();
  const orphans = new Set<string>();
  const work: TestFailure[] = [];
  for (const f of opts.failures) {
    if (f.source && !existsSync(join(opts.cwd, f.source))) {
      if (!orphans.has(f.source)) {
        orphans.add(f.source);
        const generated = f.file ? relative(opts.cwd, f.file) : 'a generated file';
        findings.push(skipped(f, `${generated} was generated from ${f.source}, which no longer exists. Delete the generated file (its tests still run and fail).`));
      }
      continue;
    }
    const key = [f.source ?? '', f.testId, f.marker?.hash ?? f.message.slice(0, 80)].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    work.push(f);
  }
  // Only locator failures open a page; the app Playwright had started for the test run is stopped by now.
  const app = work.some((f) => f.kind === 'locator') ? await startAppServers(opts.cwd, opts.playwrightArgs, opts.log) : undefined;
  try {
    let n = 0;
    for (const f of work) {
      n++;
      opts.log?.(`[${n}/${work.length}] healing ${f.testId} (${f.kind})`);
      findings.push(await healFailure(opts, f, lock));
    }
  } finally {
    await app?.stop();
  }
  findings.push(...propagate(opts.cwd, lock, findings));
  if (opts.mode === 'apply') await applyPatches(opts.cwd, opts.config, findings);
  return findings;
}
