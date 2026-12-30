import { join } from 'node:path';
import type { QAceConfig } from '../config.js';
import { readStore, type StoredItem } from '../inrun.js';
import { readLock, type LockEntry, type LockFile } from '../lock.js';
import { actionToCode, type CompiledAction } from './actions.js';
import type { HealFinding } from './heal.js';

/**
 * Promotes fallback `used` of an action to primary (the old primary no longer matches, so it is dropped), or takes the
 * element an LLM found. Assertions are refused.
 */
function promote(action: CompiledAction | undefined, { used, target, from }: StoredItem): CompiledAction | undefined {
  if (!action || action.type === 'expect' || !('target' in action) || !action.target) return undefined;
  if (target) return JSON.stringify(action.target.primary) === from ? ({ ...action, target } as CompiledAction) : undefined;
  const chosen = action.target.fallbacks[used];
  if (!chosen) return undefined;
  return { ...action, target: { ...action.target, primary: chosen, fallbacks: action.target.fallbacks.filter((_f, j) => j !== used) } } as CompiledAction;
}

/** Pending, rejected and applied-but-not-yet-forgotten in-run suggestions as heal findings (with a patch for the lock file). */
export function inRunFindings(cwd: string, config: QAceConfig): HealFinding[] {
  const store = readStore(cwd);
  if (store.items.length === 0) return [];
  const lock: LockFile = readLock(join(cwd, config.lockFile));
  const working = new Map<string, LockEntry>();
  const out: HealFinding[] = [];
  for (const it of store.items) {
    const entry = lock.steps[it.hash];
    const action = entry?.actions[it.index];
    const next = promote(action, it);
    if (!entry || !action || !next) continue; // the lock changed since: the suggestion is stale
    const base = working.get(it.hash) ?? entry;
    const actions = base.actions.map((a, i) => (i === it.index ? next : a));
    const patchEntry: LockEntry = { ...base, actions, compiledAt: new Date().toISOString() };
    if (!it.rejected) working.set(it.hash, patchEntry);
    out.push({
      testId: it.testId,
      ...(it.suite ? { suite: it.suite } : {}),
      ...(it.stepTitle ? { stepTitle: it.stepTitle } : {}),
      ...(it.stepIndex ? { stepIndex: it.stepIndex } : {}),
      kind: 'locator',
      status: it.target ? 'healed-llm' : 'healed-fallback',
      inRun: true,
      reason: it.target
        ? `healed during the run: no stored locator matched and the LLM found the element (the expected results held; seen in ${it.tests.join(', ')})`
        : `healed during the run: the primary locator did not match and stored fallback #${it.used + 1} did (the test passed; seen in ${it.tests.join(', ')})`,
      ...(it.model ? { model: it.model } : {}),
      error: 'primary locator not found during the run',
      before: [actionToCode(action)],
      after: [actionToCode(next)],
      ...(it.suite ? { patch: { hash: it.hash, entry: patchEntry } } : {}),
      ...(it.rejected ? { rejected: true } : {}),
    });
  }
  return out;
}

/** Suggestions still waiting for a decision. */
export const pendingInRun = (cwd: string, config: QAceConfig) => inRunFindings(cwd, config).filter((f) => f.patch && !f.rejected && !f.applied);
