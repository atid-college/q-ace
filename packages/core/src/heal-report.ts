import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { HealFinding } from './compile/heal.js';
import { loadConfig } from './config.js';
import { parsePlaywrightReport, type TestFailure } from './failures.js';
import { recordRun, runFromJsonReport, tracesFromJsonReport } from './record.js';
import { archiveRun } from './artifacts.js';
import { inRunEventsFromReport, recordInRunEvents } from './inrun.js';

export const HEAL_DIR = join('.q-ace', 'heal');

/** Runs `playwright test --reporter=json` and returns the failed tests. `args` are extra Playwright arguments. */
export interface RunOptions {
  /** Playwright reporter list; the JSON reporter must be included (default "json"). */
  reporters?: string;
  env?: Record<string, string>;
  /** Show Playwright's own output (default: hidden). */
  inherit?: boolean;
  /** Receives Playwright's output as it is produced (the reporter list must then include a console reporter such as "list"). */
  onOutput?: (text: string) => void;
  /** Append the run to the history database under this source label (the JSON reporter overrides the history reporter here). */
  record?: string;
}

export interface RunStats {
  expected: number;
  unexpected: number;
  flaky: number;
  skipped: number;
}

export async function runAndCollectFailures(
  cwd: string,
  args: string[] = [],
  opts: RunOptions = {},
): Promise<{ failures: TestFailure[]; passed: boolean; stats?: RunStats; error?: string }> {
  let cli: string;
  try {
    cli = createRequire(join(cwd, 'noop.js')).resolve('@playwright/test/cli');
  } catch {
    return { failures: [], passed: false, error: 'Cannot find @playwright/test. Install it: npm i -D @playwright/test' };
  }
  const out = join(cwd, HEAL_DIR, 'run.json');
  mkdirSync(dirname(out), { recursive: true });
  if (existsSync(out)) writeFileSync(out, '');
  const code = await new Promise<number | null>((done) => {
    const child = spawn(process.execPath, [cli, 'test', `--reporter=${opts.reporters ?? 'json'}`, ...args], {
      cwd,
      env: { ...process.env, ...opts.env, PLAYWRIGHT_JSON_OUTPUT_NAME: out },
      stdio: opts.onOutput ? ['ignore', 'pipe', 'pipe'] : opts.inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'ignore', 'ignore'],
    });
    child.stdout?.on('data', (d: Buffer) => opts.onOutput?.(d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => opts.onOutput?.(d.toString('utf8')));
    child.on('close', done);
  });
  try {
    const report = JSON.parse(readFileSync(out, 'utf8')) as unknown;
    const config = loadConfig(cwd);
    recordInRunEvents(cwd, config, inRunEventsFromReport(report));
    if (opts.record) {
      const run = runFromJsonReport(cwd, config, report, opts.record);
      const { runId } = recordRun(cwd, run);
      // The HTML report is complete here: Playwright has exited.
      const reportDir = resolve(cwd, opts.env?.PLAYWRIGHT_HTML_OUTPUT_DIR ?? process.env.PLAYWRIGHT_HTML_OUTPUT_DIR ?? 'playwright-report');
      if (runId !== undefined) archiveRun(cwd, { runId, startedAt: run.startedAt, reportDir, traces: tracesFromJsonReport(report), keep: config.history?.artifacts });
    }
  } catch {
    /* history and in-run suggestions must never break a run */
  }
  return { ...readFailures(cwd, out), passed: code === 0 };
}

/** Failed tests from an existing Playwright JSON report file. */
export function readFailures(cwd: string, reportFile: string): { failures: TestFailure[]; stats?: RunStats; error?: string } {
  try {
    const text = readFileSync(reportFile, 'utf8');
    if (!text.trim()) return { failures: [], error: 'Playwright produced no JSON report (is there a playwright.config.ts?)' };
    const json = JSON.parse(text) as { stats?: RunStats };
    return { failures: parsePlaywrightReport(cwd, json), ...(json.stats ? { stats: json.stats } : {}) };
  } catch (e) {
    return { failures: [], error: `Cannot read ${reportFile}: ${(e as Error).message}` };
  }
}

export interface HealReport {
  createdAt: string;
  mode: 'suggest' | 'apply';
  findings: HealFinding[];
  tokens?: { input: number; output: number; estimated: boolean };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const LABEL: Record<HealFinding['status'], string> = {
  'healed-fallback': 'Healed (stored fallback locator, no LLM)',
  'healed-llm': 'Healed (re-resolved by LLM/agent)',
  unresolved: 'Could not heal',
  'blocked-assertion': 'Step works, but an expected result fails (possible product bug)',
  skipped: 'Not healed',
};

export function renderHealHtml(r: HealReport): string {
  const rows = r.findings
    .map((f) => {
      const diff = f.before && f.after ? `<pre>${f.before.map((l) => `<del>- ${esc(l)}</del>`).join('\n')}\n${f.after.map((l) => `<ins>+ ${esc(l)}</ins>`).join('\n')}</pre>` : '';
      return `<section class="${f.status}"><h2>${esc(f.testId)}${f.stepTitle ? ` &mdash; step ${f.stepIndex}: ${esc(f.stepTitle)}` : ''}</h2>
<p><b>${esc(LABEL[f.status])}</b>${f.applied ? ' &middot; applied' : r.mode === 'suggest' && f.patch ? ' &middot; suggestion only' : ''}</p>
<p>${esc(f.reason)}</p><p class="err">${esc(f.kind)}: ${esc(f.error)}</p>${diff}${f.model ? `<p>Model: ${esc(f.model)}</p>` : ''}</section>`;
    })
    .join('\n');
  const tokens = r.tokens ? `<p>Tokens: ${r.tokens.input} in / ${r.tokens.output} out${r.tokens.estimated ? ' (estimated)' : ''}</p>` : '';
  return `<!doctype html><meta charset="utf-8"><title>Q-Ace healing report</title>
<style>body{font:15px system-ui;max-width:900px;margin:2rem auto;padding:0 1rem;color:#222;background:#fff}
@media(prefers-color-scheme:dark){body{background:#16181d;color:#e6e6e6}}
section{border:1px solid #8884;border-inline-start:5px solid #888;border-radius:6px;padding:.5rem 1rem;margin:1rem 0}
.healed-fallback,.healed-llm{border-inline-start-color:#2a9d4a}.unresolved,.blocked-assertion{border-inline-start-color:#d9534f}
pre{background:#8882;padding:.5rem;overflow:auto}del{color:#d9534f;text-decoration:none}ins{color:#2a9d4a;text-decoration:none}.err{opacity:.8}</style>
<h1>Q-Ace healing report</h1><p>${esc(r.createdAt)} &middot; mode: ${r.mode}</p>${tokens}
${rows || '<p>No failures to heal.</p>'}`;
}

/** Writes `.q-ace/heal/<time>.json` and `.html` (plus `latest.*`) and returns their paths. */
export function writeHealReport(cwd: string, report: HealReport): { json: string; html: string } {
  const dir = join(cwd, HEAL_DIR);
  mkdirSync(dir, { recursive: true });
  const stamp = report.createdAt.replace(/[:.]/g, '-');
  const json = join(dir, `${stamp}.json`);
  const html = join(dir, `${stamp}.html`);
  const data = JSON.stringify(report, null, 2) + '\n';
  const page = renderHealHtml(report);
  writeFileSync(json, data);
  writeFileSync(html, page);
  writeFileSync(join(dir, 'latest.json'), data);
  writeFileSync(join(dir, 'latest.html'), page);
  return { json, html };
}
