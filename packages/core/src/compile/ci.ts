import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QAceConfig } from '../config.js';
import type { TestFailure } from '../failures.js';
import { HEAL_DIR, runAndCollectFailures, writeHealReport, type RunStats } from '../heal-report.js';
import type { LLMProvider } from '../llm/types.js';
import { compileProject, openBrowser } from './compiler.js';
import { healAll, applyPatches, type HealFinding } from './heal.js';
import { pendingInRun } from './inrun.js';
import { resolveInRun } from '../inrun.js';

export const CI_DIR = join('.q-ace', 'ci');

export interface CiOptions {
  cwd: string;
  config: QAceConfig;
  heal: 'off' | 'suggest' | 'apply';
  /** Needed for the LLM stage of healing only. */
  provider?: LLMProvider | undefined;
  /** Skip the "YAML is fully compiled" check. */
  skipFrozen?: boolean;
  /** Extra arguments for `playwright test`. */
  playwrightArgs?: string[];
  log?: (m: string) => void;
}

export interface CiResult {
  exitCode: number;
  /** Why it ended: frozen check, tests failed, or ok. */
  outcome: 'ok' | 'stale' | 'failed' | 'healed' | 'error';
  stale: string[];
  stats?: RunStats | undefined;
  failures: TestFailure[];
  findings: HealFinding[];
  /** Steps that passed only because a stored fallback locator was used during the run (in-run healing). */
  inRun: HealFinding[];
  summaryFile: string;
  prBodyFile?: string;
}

const first = (m: string) => m.split('\n').find((l) => l.trim())?.trim().slice(0, 160) ?? '';
const cell = (s: string) => s.replace(/\|/g, '\\|');

export function renderSummary(r: Pick<CiResult, 'outcome' | 'stale' | 'stats' | 'failures' | 'findings' | 'inRun'>): string {
  const L: string[] = ['## Q-Ace test results', ''];
  if (r.outcome === 'stale') {
    L.push('**The YAML changed without recompiling.** Run `q-ace compile` locally and commit the generated files and `q-ace.lock.json`.', '', ...r.stale.map((s) => `- ${s}`));
    return L.join('\n') + '\n';
  }
  if (r.stats) L.push(`Passed ${r.stats.expected}, Failed ${r.stats.unexpected}, Flaky ${r.stats.flaky}, Skipped ${r.stats.skipped}`, '');
  if (r.failures.length === 0) L.push(r.outcome === 'ok' ? 'All tests passed.' : 'No failures could be read.');
  else {
    L.push('| Test | Class | Error |', '|---|---|---|', ...r.failures.map((f) => `| ${cell(f.testId)} | ${f.kind} | ${cell(first(f.message))} |`));
  }
  if (r.findings.length) {
    L.push('', '### Healing', '');
    for (const f of r.findings) {
      L.push(`- **${f.testId}**${f.stepTitle ? ` (step ${f.stepIndex}: ${f.stepTitle})` : ''}: ${f.status}${f.applied ? ' (applied)' : ''}. ${f.reason}`);
    }
  }
  return L.join('\n') + '\n';
}

export function renderPrBody(findings: HealFinding[]): string {
  const L = ['## Q-Ace: healed tests', '', 'Locators of the steps below stopped matching the application. Q-Ace re-verified each healed step in a browser. **Assertions were not changed.** Please review the diff.', ''];
  for (const f of findings.filter((x) => x.applied)) {
    L.push(`### ${f.testId}${f.stepTitle ? `: ${f.stepTitle}` : ''}`, `${f.reason} (${f.status}${f.model ? `, ${f.model}` : ''})`, '', '```diff', ...(f.before ?? []).map((l) => `- ${l}`), ...(f.after ?? []).map((l) => `+ ${l}`), '```', '');
  }
  const blocked = findings.filter((x) => x.status === 'blocked-assertion');
  if (blocked.length) L.push('### Possible product bugs', '', ...blocked.map((f) => `- ${f.testId}: ${f.reason}`), '');
  return L.join('\n');
}

/**
 * CI mode: (1) frozen check, no LLM, nothing written; (2) run the tests with Playwright (HTML, JUnit and JSON
 * reports); (3) optionally heal failures and re-run. Needs no LLM unless healing falls back to it.
 */
export async function runCi(opts: CiOptions): Promise<CiResult> {
  const log = opts.log ?? (() => undefined);
  const dir = join(opts.cwd, CI_DIR);
  mkdirSync(dir, { recursive: true });
  const summaryFile = join(dir, 'summary.md');
  const result: CiResult = { exitCode: 0, outcome: 'ok', stale: [], failures: [], findings: [], inRun: [], summaryFile };
  const finish = (): CiResult => {
    const md = renderSummary(result);
    writeFileSync(summaryFile, md, 'utf8');
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
    return result;
  };

  if (!opts.skipFrozen) {
    log('Checking that the YAML is fully compiled (--frozen)...');
    const frozen = await compileProject({ cwd: opts.cwd, config: opts.config, frozen: true });
    if (frozen.failed > 0 || frozen.stale.length > 0) {
      result.stale = frozen.stale.length ? frozen.stale : frozen.suites.flatMap((s) => s.tests.filter((t) => t.status === 'failed').map((t) => `${s.file}: ${t.id} ${t.message ?? ''}`));
      return Object.assign(result, { outcome: 'stale' as const, exitCode: 1 }) && finish();
    }
  }

  const run = async () => {
    log('Running the tests...');
    return runAndCollectFailures(opts.cwd, opts.playwrightArgs ?? [], {
      reporters: 'list,html,junit,json',
      inherit: true,
      record: 'ci',
      env: { PLAYWRIGHT_JUNIT_OUTPUT_NAME: join(dir, 'results.xml'), PLAYWRIGHT_HTML_OPEN: 'never' },
    });
  };
  let run1 = await run();
  if (run1.error) {
    log(run1.error);
    return Object.assign(result, { outcome: 'error' as const, exitCode: 1 }) && finish();
  }
  result.failures = run1.failures;
  result.stats = run1.stats;
  // In-run healing: tests that passed on a fallback locator. They stay green; the suggestions are listed, and applied in apply mode.
  result.inRun = pendingInRun(opts.cwd, opts.config);
  if (opts.heal === 'apply' && result.inRun.length > 0) {
    await applyPatches(opts.cwd, opts.config, result.inRun);
    resolveInRun(opts.cwd, result.inRun);
    const prBodyFile = join(dir, 'pr-body.md');
    writeFileSync(prBodyFile, renderPrBody(result.inRun), 'utf8');
    result.prBodyFile = prBodyFile;
  }
  if (run1.passed) return finish();
  result.outcome = 'failed';
  result.exitCode = 1;

  if (opts.heal !== 'off' && run1.failures.length > 0) {
    log(`Healing (${opts.heal})...`);
    const browser = await openBrowser();
    try {
      result.findings = await healAll({ cwd: opts.cwd, config: opts.config, browser, provider: opts.provider, failures: run1.failures, mode: opts.heal, playwrightArgs: opts.playwrightArgs ?? [], log });
    } finally {
      await browser.close();
    }
    writeHealReport(opts.cwd, { createdAt: new Date().toISOString(), mode: opts.heal, findings: result.findings });
    if (result.findings.some((f) => f.applied)) {
      const prBodyFile = join(dir, 'pr-body.md');
      writeFileSync(prBodyFile, renderPrBody([...result.inRun, ...result.findings]), 'utf8');
      result.prBodyFile = prBodyFile;
      const run2 = await run();
      // The healed code is in the working tree for the PR; the build is green only if it passes now.
      if (run2.passed) {
        result.outcome = 'healed';
        result.exitCode = 0;
        result.stats = run2.stats;
      } else {
        result.failures = run2.failures;
        result.stats = run2.stats;
      }
    }
  }
  return finish();
}

export { HEAL_DIR };
