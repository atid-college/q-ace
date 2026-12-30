import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { CompiledAction } from './compile/actions.js';
import type { Recipe } from './data.js';
import type { MockDef } from './runtime/index.js';

export const LOCK_VERSION = 1;

/** One compiled step: the cache entry that saves an LLM call. */
export interface LockEntry {
  /**
   * What the step does, as structured actions with locators (and fallback locators for `q-ace heal`).
   * Playwright code is generated from this; it is also replayed to bring the browser to the right state.
   */
  actions: CompiledAction[];
  /** Model that produced the entry; undefined for the deterministic parser. */
  model?: string;
  compiledAt: string;
}

export interface LockFile {
  version: typeof LOCK_VERSION;
  /** Keyed by step hash (see stepHash). */
  steps: Record<string, LockEntry>;
  /** Steps that could not be compiled, keyed by step hash: why, so the generated test can say it when it runs. */
  failed?: Record<string, { message: string; at: string }>;
  /** Fake-data recipes written by the LLM, keyed by a hash of description + fields (v0.5). */
  fakes?: Record<string, { describe: string; recipe: Recipe }>;
  /** Natural-language mocks turned into declarative ones, keyed by a hash of the text (v0.5). */
  mocks?: Record<string, { text: string; mock: MockDef }>;
}

export const emptyLock = (): LockFile => ({ version: LOCK_VERSION, steps: {} });

export function readLock(path: string): LockFile {
  if (!existsSync(path)) return emptyLock();
  const data = JSON.parse(readFileSync(path, 'utf8')) as LockFile;
  if (data.version !== LOCK_VERSION) {
    throw new Error(`${path}: unsupported lock file version ${String(data.version)} (expected ${LOCK_VERSION})`);
  }
  return data;
}

/** Writes with sorted keys and a trailing newline, so git diffs stay small and stable. */
export function writeLock(path: string, lock: LockFile): void {
  const byKey = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  const sorted: LockFile = {
    version: lock.version,
    steps: byKey(lock.steps),
    ...(lock.failed && Object.keys(lock.failed).length ? { failed: byKey(lock.failed) } : {}),
    ...(lock.fakes && Object.keys(lock.fakes).length ? { fakes: byKey(lock.fakes) } : {}),
    ...(lock.mocks && Object.keys(lock.mocks).length ? { mocks: byKey(lock.mocks) } : {}),
  };
  writeFileSync(path, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
}
