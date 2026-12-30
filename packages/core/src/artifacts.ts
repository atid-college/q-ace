import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Playwright overwrites `playwright-report/` and `test-results/` on every run. To open the report or a trace of an
 * older run, they are copied to `.q-ace/runs/<runId>/` when the run is recorded. Only the newest runs keep their copy.
 */
export const RUNS_DIR = join('.q-ace', 'runs');
export const DEFAULT_ARTIFACT_RUNS = 20;

const MANIFEST = 'artifacts.json';

export interface TraceSource {
  testKey: string;
  project?: string | undefined;
  /** Absolute path of the trace.zip Playwright wrote. */
  path: string;
}

export interface RunArtifacts {
  /** Start time of the run, to tell it apart from an older run that had the same id (deleted history database). */
  startedAt: string;
  /** A copy of the Playwright HTML report is in `report/`. */
  report: boolean;
  traces: Array<{ testKey: string; project?: string | undefined; file: string }>;
}

export interface ArchiveInput {
  runId: number;
  startedAt: string;
  /** Folder of the HTML report; copied only when it was written during this run. */
  reportDir?: string | undefined;
  traces: TraceSource[];
  /** How many of the newest runs keep their files (0 turns archiving off). */
  keep?: number | undefined;
}

export const runArtifactsDir = (cwd: string, runId: number) => join(cwd, RUNS_DIR, String(runId));

/** Copies the report and traces of a finished run. Never throws: this must not break a test run. */
export function archiveRun(cwd: string, input: ArchiveInput): { error?: string } {
  const keep = input.keep ?? DEFAULT_ARTIFACT_RUNS;
  try {
    const dir = runArtifactsDir(cwd, input.runId);
    rmSync(dir, { recursive: true, force: true });
    if (keep > 0) {
      const manifest: RunArtifacts = { startedAt: input.startedAt, report: false, traces: [] };
      const index = input.reportDir ? join(input.reportDir, 'index.html') : undefined;
      // A report older than the run was left by an earlier one (the HTML reporter is not in this run's reporters).
      if (index && existsSync(index) && statSync(index).mtimeMs >= Date.parse(input.startedAt) - 2000) {
        cpSync(input.reportDir!, join(dir, 'report'), { recursive: true });
        manifest.report = true;
      }
      for (const t of input.traces) {
        if (!existsSync(t.path)) continue;
        const file = `traces/${manifest.traces.length + 1}.zip`;
        mkdirSync(join(dir, 'traces'), { recursive: true });
        cpSync(t.path, join(dir, file));
        manifest.traces.push({ testKey: t.testKey, ...(t.project ? { project: t.project } : {}), file });
      }
      if (manifest.report || manifest.traces.length > 0) writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
    }
    pruneArtifacts(cwd, keep);
    return {};
  } catch (e) {
    return { error: (e as Error).message };
  }
}

function pruneArtifacts(cwd: string, keep: number): void {
  const root = join(cwd, RUNS_DIR);
  if (!existsSync(root)) return;
  const ids = readdirSync(root).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => b - a);
  for (const id of ids.slice(Math.max(0, keep))) rmSync(runArtifactsDir(cwd, id), { recursive: true, force: true });
}

/** What is kept for a run, or undefined when nothing is (or it belongs to another run with the same id). */
export function readRunArtifacts(cwd: string, runId: number, startedAt: string): RunArtifacts | undefined {
  const file = join(runArtifactsDir(cwd, runId), MANIFEST);
  if (!existsSync(file)) return undefined;
  try {
    const a = JSON.parse(readFileSync(file, 'utf8')) as RunArtifacts;
    return a.startedAt === startedAt && Array.isArray(a.traces) ? a : undefined;
  } catch {
    return undefined;
  }
}
