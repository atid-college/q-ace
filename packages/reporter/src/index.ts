import { archiveRun, explainingError, failedOnlyByHealing, healEventsOf, loadConfig, recordInRunEvents, recordRun, toResultInput, type ArchiveInput, type FinishedTest, type InRunEvent, type TraceSource } from '@q-ace-dev/core';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/* Structural types for the parts of Playwright's reporter API used here, so this package needs no run-time import of Playwright. */
interface PwTest {
  id: string;
  title: string;
  location: { file: string };
  parent?: { project?: () => { name?: string } | undefined };
  outcome(): FinishedTest['outcome'];
  annotations?: Array<{ type?: string; description?: string }>;
}
interface PwResult {
  status: string;
  duration: number;
  error?: { message?: string };
  errors?: Array<{ message?: string }>;
  attachments?: Array<{ name: string; path?: string }>;
}
interface PwConfig {
  configFile?: string;
  reporter?: Array<[string, unknown?]>;
}
interface PwFullResult {
  startTime: Date;
  duration: number;
}

export interface QAceReporterOptions {
  /** History database; default is the `history.path` of q-ace.config.json, else `.q-ace/history.db`. */
  path?: string;
  /** Source label stored with the run (default "reporter"). */
  source?: string;
}

/** Where the HTML reporter of this run writes, resolved the way Playwright does it; undefined when it is not used. */
function htmlReportDir(config: PwConfig): string | undefined {
  const html = config.reporter?.find(([name]) => name === 'html');
  if (!html) return undefined;
  const env = process.env.PLAYWRIGHT_HTML_OUTPUT_DIR ?? process.env.PLAYWRIGHT_HTML_REPORT;
  if (env) return resolve(env);
  const configDir = config.configFile ? dirname(config.configFile) : process.cwd();
  const folder = (html[1] as { outputFolder?: string } | undefined)?.outputFolder;
  if (folder) return resolve(configDir, folder);
  let dir = configDir;
  while (!existsSync(join(dir, 'package.json')) && dirname(dir) !== dir) dir = dirname(dir);
  return join(existsSync(join(dir, 'package.json')) ? dir : configDir, 'playwright-report');
}

/**
 * Playwright reporter that appends every run to the Q-Ace history database (`.q-ace/history.db`).
 * It never fails the test run: when history cannot be written it prints one warning line.
 * Use it next to the other reporters: `reporter: [['html'], ['@q-ace-dev/cli/reporter']]`.
 */
export default class QAceReporter {
  private tests = new Map<string, { test: PwTest; attempts: FinishedTest['attempts'] }>();
  private heals = new Map<string, InRunEvent[]>();
  /** Tests that failed only because LLM healing is set to fail them. */
  private healOnly = new Set<string>();
  /** Newest trace of each test, by test id. */
  private traces = new Map<string, TraceSource>();
  private reportDir: string | undefined;
  private toArchive: ArchiveInput | undefined;
  constructor(private readonly options: QAceReporterOptions = {}) {}

  onBegin(config: PwConfig): void {
    this.reportDir = htmlReportDir(config);
  }

  printsToStdio(): boolean {
    return false;
  }

  onTestEnd(test: PwTest, result: PwResult): void {
    const entry = this.tests.get(test.id) ?? { test, attempts: [] };
    entry.attempts.push({ status: result.status, durationMs: result.duration, error: explainingError(result)?.message });
    this.tests.set(test.id, entry);
    const trace = result.attachments?.find((a) => a.name === 'trace' && a.path)?.path;
    if (trace) this.traces.set(test.id, { testKey: test.title, project: test.parent?.project?.()?.name || undefined, path: trace });
    this.heals.set(test.id, healEventsOf(test.title, test.location.file, test.annotations));
    if (failedOnlyByHealing(result.errors)) this.healOnly.add(test.id);
    else this.healOnly.delete(test.id);
  }

  onEnd(result: PwFullResult): void {
    const cwd = process.cwd();
    const results = [...this.tests.values()].map(({ test, attempts }) =>
      toResultInput(
        {
          title: test.title,
          file: test.location.file,
          project: test.parent?.project?.()?.name,
          outcome: test.outcome(),
          attempts,
          healed: this.heals.get(test.id)?.length,
        },
        (f) => (isAbsolute(f) ? f : resolve(cwd, f)),
      ),
    );
    try {
      // Fallback locators that carried a PASSED test become suggestions to review (q-ace heal --apply, or the UI).
      const passed = [...this.tests.values()].filter(({ test }) => test.outcome() === 'expected' || test.outcome() === 'flaky' || this.healOnly.has(test.id));
      recordInRunEvents(cwd, loadConfig(cwd), passed.flatMap(({ test }) => this.heals.get(test.id) ?? []));
    } catch {
      /* never fail a run */
    }
    const startedAt = result.startTime.toISOString();
    const r = recordRun(cwd, { startedAt, durationMs: result.duration, source: this.options.source ?? 'reporter', results }, this.options.path ? { path: this.options.path } : {});
    if (r.error) console.warn(`q-ace reporter: could not write run history (${r.error})`);
    if (r.runId !== undefined) this.toArchive = { runId: r.runId, startedAt, reportDir: this.reportDir, traces: [...this.traces.values()] };
  }

  /** Runs after every reporter finished `onEnd`, so the HTML report is on disk. */
  onExit(): void {
    if (!this.toArchive) return;
    const cwd = process.cwd();
    let keep: number | undefined;
    try {
      keep = loadConfig(cwd).history?.artifacts;
    } catch {
      /* a broken config file: keep the default */
    }
    const r = archiveRun(cwd, { ...this.toArchive, keep });
    if (r.error) console.warn(`q-ace reporter: could not keep the report of this run (${r.error})`);
  }
}
