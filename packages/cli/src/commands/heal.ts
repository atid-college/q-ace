import {
  createProvider,
  loadConfig,
  providerConfig,
  readFailures,
  runAndCollectFailures,
  trackUsage,
  writeHealReport,
  HEAL_DIR,
  resolveInRun,
  type LLMProvider,
  type TestFailure,
  type TokenUsage,
} from '@q-ace-dev/core';
import { join } from 'node:path';

export interface HealCliOptions {
  mode: 'suggest' | 'apply';
  from?: string;
  /** Extra arguments passed to `playwright test` (for example a file or --grep). */
  playwrightArgs: string[];
  /** Number of run -> heal -> run rounds in apply mode. */
  rounds?: number;
}

/** Runs the tests, heals locator failures (never assertions) and writes the healing report. Returns an exit code. */
export async function healCommand(opts: HealCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const { openBrowser, healAll, applyPatches, pendingInRun } = await import('@q-ace-dev/core/compile');

  let provider: (LLMProvider & { total: TokenUsage }) | undefined;
  try {
    provider = trackUsage(createProvider(providerConfig(config)), cwd, 'heal');
  } catch (e) {
    console.warn(`No LLM available (${(e as Error).message}): only stored fallback locators can be used.\n`);
  }

  const all = [];
  let last: { failures: TestFailure[]; passed: boolean; error?: string } = { failures: [], passed: true };
  const rounds = opts.mode === 'apply' ? (opts.rounds ?? 3) : 1;
  let failuresToHeal: TestFailure[] = [];
  for (let round = 1; round <= rounds; round++) {
    if (round === 1 && opts.from) {
      const r = readFailures(cwd, opts.from);
      last = { ...r, passed: r.failures.length === 0 };
    } else {
      console.log(round === 1 ? 'Running the tests...' : `Round ${round}: running the tests again...`);
      last = await runAndCollectFailures(cwd, opts.playwrightArgs);
    }
    if (last.error) {
      console.error(last.error);
      return 1;
    }
    failuresToHeal = last.failures;
    if (failuresToHeal.length === 0) break;
    const browser = await openBrowser();
    let findings;
    try {
      findings = await healAll({ cwd, config, browser, provider, failures: failuresToHeal, mode: opts.mode, playwrightArgs: opts.playwrightArgs, log: (m) => console.log(`  ${m}`) });
    } finally {
      await browser.close();
    }
    all.push(...findings);
    if (!findings.some((f) => f.applied)) break; // nothing changed: another run would fail the same way
  }

  // Fallback locators that carried a passing test during the run (in-run healing): suggestions to review, applied with --apply.
  const inRun = pendingInRun(cwd, config);
  if (opts.mode === 'apply' && inRun.length > 0) {
    await applyPatches(cwd, config, inRun);
    resolveInRun(cwd, inRun);
  }
  all.push(...inRun);

  const tokens = provider && (provider.total.inputTokens || provider.total.outputTokens) ? { input: provider.total.inputTokens, output: provider.total.outputTokens, estimated: provider.total.estimated } : undefined;
  const paths = writeHealReport(cwd, { createdAt: new Date().toISOString(), mode: opts.mode, findings: all, ...(tokens ? { tokens } : {}) });

  if (all.length === 0) console.log(last.passed ? 'All tests pass: nothing to heal.' : 'No failures could be read from the report.');
  for (const f of all) {
    const mark = f.inRun ? 'IN-RUN ' : { 'healed-fallback': 'HEALED ', 'healed-llm': 'HEALED ', unresolved: 'FAILED ', 'blocked-assertion': 'BLOCKED', skipped: 'SKIPPED' }[f.status];
    console.log(`\n${mark} ${f.testId}${f.stepTitle ? ` step ${f.stepIndex}: ${f.stepTitle}` : ''}\n        ${f.reason}${f.applied ? ' [applied]' : f.patch ? ' [suggestion: rerun with --apply]' : ''}`);
    if (f.before && f.after && f.patch) {
      for (const l of f.before) console.log(`        - ${l}`);
      for (const l of f.after) console.log(`        + ${l}`);
    }
  }
  if (tokens) console.log(`\nTokens: ${tokens.input} in / ${tokens.output} out${tokens.estimated ? ' (estimated)' : ''}`);
  console.log(`\nReport: ${join(HEAL_DIR, 'latest.html')}`);
  if (opts.mode === 'apply' && last.passed) console.log('Tests now pass.');
  const unhealed = failuresToHeal.length > 0 && !last.passed;
  return unhealed ? 1 : 0;
}
