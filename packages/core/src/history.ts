import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';

/**
 * Run history (v0.6). This is the ONLY module that touches `node:sqlite`, which is still experimental on Node 22:
 * everything else uses the `HistoryStore` interface, so the engine can be swapped without touching other code.
 * The database is loaded lazily so commands that never use history do not print the experimental warning.
 */

export const DEFAULT_HISTORY_PATH = join('.q-ace', 'history.db');

export type ResultStatus = 'passed' | 'failed' | 'timedOut' | 'flaky' | 'skipped';

export interface ResultInput {
  /** Full Playwright title, the identity of a test across runs (data-driven rows have different titles). */
  testKey: string;
  /** Test id taken from the title (first word), for example TC-001. */
  testId: string;
  file?: string | undefined;
  project?: string | undefined;
  status: ResultStatus;
  /** Number of retries that were needed (0 when it passed or failed on the first try). */
  retries: number;
  durationMs: number;
  errorKind?: string | undefined;
  errorMessage?: string | undefined;
  fingerprint?: string | undefined;
  /** Hash of the generated spec file at run time: results of different code are not compared for flakiness. */
  codeHash?: string | undefined;
  /** Number of times a stored fallback locator was used during the run (in-run healing); the test still counts as passed. */
  healed?: number | undefined;
}

export interface RunInput {
  startedAt: string;
  durationMs: number;
  /** Who recorded it: the Playwright reporter, or `q-ace ci`. */
  source: string;
  results: ResultInput[];
}

export interface RunRow {
  id: number;
  startedAt: string;
  durationMs: number;
  source: string;
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
}

export interface ResultRow extends ResultInput {
  runId: number;
  runAt: string;
}

export interface HistoryStore {
  addRun(run: RunInput): number;
  /** Newest first. */
  runs(limit: number): RunRow[];
  /** Results of the newest `runs` runs, oldest run first. */
  results(runs: number): ResultRow[];
  /** Results of the given run ids. */
  resultsOf(runIds: number[]): ResultRow[];
  close(): void;
}

export interface HistoryOptions {
  /** Number of newest runs kept (older ones are deleted). Default 500. */
  keep?: number;
}

interface Stmt {
  run(...p: unknown[]): { lastInsertRowid: number | bigint };
  all(...p: unknown[]): Array<Record<string, unknown>>;
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL, duration_ms INTEGER NOT NULL, source TEXT NOT NULL,
  total INTEGER NOT NULL, passed INTEGER NOT NULL, failed INTEGER NOT NULL, flaky INTEGER NOT NULL, skipped INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  test_key TEXT NOT NULL, test_id TEXT NOT NULL, file TEXT, project TEXT,
  status TEXT NOT NULL, retries INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
  error_kind TEXT, error_message TEXT, fingerprint TEXT, code_hash TEXT, healed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS results_run ON results(run_id);
CREATE INDEX IF NOT EXISTS results_test ON results(test_key);
`;

export function historyPath(cwd: string, configured?: string): string {
  const p = configured ?? DEFAULT_HISTORY_PATH;
  return isAbsolute(p) ? p : join(cwd, p);
}

/** Opens (and creates, if needed) the history database at `file`. */
export function openHistory(file: string, opts: HistoryOptions = {}): HistoryStore {
  mkdirSync(dirname(file), { recursive: true });
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (f: string) => Db };
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  try {
    db.exec('ALTER TABLE results ADD COLUMN healed INTEGER NOT NULL DEFAULT 0'); // databases created before in-run healing
  } catch {
    /* the column exists */
  }
  const keep = opts.keep ?? 500;

  const toResult = (r: Record<string, unknown>): ResultRow => ({
    runId: Number(r.run_id),
    runAt: String(r.started_at),
    testKey: String(r.test_key),
    testId: String(r.test_id),
    file: (r.file as string | null) ?? undefined,
    project: (r.project as string | null) ?? undefined,
    status: r.status as ResultStatus,
    retries: Number(r.retries),
    durationMs: Number(r.duration_ms),
    errorKind: (r.error_kind as string | null) ?? undefined,
    errorMessage: (r.error_message as string | null) ?? undefined,
    fingerprint: (r.fingerprint as string | null) ?? undefined,
    codeHash: (r.code_hash as string | null) ?? undefined,
    healed: Number(r.healed ?? 0),
  });
  const SELECT = 'SELECT r.*, runs.started_at FROM results r JOIN runs ON runs.id = r.run_id';

  return {
    addRun(run) {
      const count = (s: ResultStatus[]) => run.results.filter((r) => s.includes(r.status)).length;
      const id = Number(
        db
          .prepare('INSERT INTO runs (started_at, duration_ms, source, total, passed, failed, flaky, skipped) VALUES (?,?,?,?,?,?,?,?)')
          .run(run.startedAt, Math.round(run.durationMs), run.source, run.results.length, count(['passed']), count(['failed', 'timedOut']), count(['flaky']), count(['skipped']))
          .lastInsertRowid,
      );
      const ins = db.prepare(
        'INSERT INTO results (run_id, test_key, test_id, file, project, status, retries, duration_ms, error_kind, error_message, fingerprint, code_hash, healed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      );
      db.exec('BEGIN');
      try {
        for (const r of run.results) {
          ins.run(id, r.testKey, r.testId, r.file ?? null, r.project ?? null, r.status, r.retries, Math.round(r.durationMs), r.errorKind ?? null, r.errorMessage?.slice(0, 4000) ?? null, r.fingerprint ?? null, r.codeHash ?? null, r.healed ?? 0);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      db.prepare('DELETE FROM runs WHERE id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT ?)').run(keep);
      return id;
    },
    runs(limit) {
      return db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit).map((r) => ({
        id: Number(r.id),
        startedAt: String(r.started_at),
        durationMs: Number(r.duration_ms),
        source: String(r.source),
        total: Number(r.total),
        passed: Number(r.passed),
        failed: Number(r.failed),
        flaky: Number(r.flaky),
        skipped: Number(r.skipped),
      }));
    },
    results(runs) {
      return db.prepare(`${SELECT} WHERE r.run_id IN (SELECT id FROM runs ORDER BY id DESC LIMIT ?) ORDER BY r.run_id, r.id`).all(runs).map(toResult);
    },
    resultsOf(runIds) {
      if (runIds.length === 0) return [];
      return db.prepare(`${SELECT} WHERE r.run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY r.run_id, r.id`).all(...runIds).map(toResult);
    },
    close() {
      db.close();
    },
  };
}
