import { join } from 'node:path';
import type { QAceConfig } from '../config.js';
import { apiOf, stepExpects, stepText } from '../hash.js';
import { readLock } from '../lock.js';
import { loadSuiteFile } from '../load.js';
import type { Suite } from '../schema.js';
import { resolveInputs } from '../data.js';
import { expandSteps } from './codegen.js';
import { findSuiteFiles } from './compiler.js';
import { isCheckStep, looksDeterministic, parseExpect } from './parser.js';

export interface CompilePlan {
  tests: number;
  skippedTests: number;
  /** Unique steps (by hash) already in the lock file. */
  cachedSteps: number;
  /** Unique uncached steps whose wording the deterministic parser handles (it may still fall back to the LLM). */
  deterministicSteps: number;
  /** Unique uncached steps that need an LLM call for the action. */
  llmSteps: number;
  /** Expected-result lines that need an LLM call (not understood by the deterministic parser). */
  llmExpectations: number;
  /** Fake-data recipes, negative data sets and natural-language mocks not stored yet: one LLM call each. */
  llmData: number;
}

/** Counts what `q-ace compile` would have to do, without opening a browser or calling any LLM. */
export async function planCompile(cwd: string, config: QAceConfig, paths?: string[]): Promise<CompilePlan> {
  const lock = readLock(join(cwd, config.lockFile));
  const plan: CompilePlan = { tests: 0, skippedTests: 0, cachedSteps: 0, deterministicSteps: 0, llmSteps: 0, llmExpectations: 0, llmData: 0 };
  const seen = new Set<string>();
  for (const file of findSuiteFiles(cwd, paths?.length ? paths : [config.suitesDir])) {
    const suite: Suite = loadSuiteFile(file);
    const inputs = await resolveInputs({ cwd, suite, lock });
    plan.llmData += [...inputs.errors.values()].filter((m) => /not (compiled|generated) yet/.test(m)).length;
    for (const t of suite.tests) {
      if (!inputs.rows.has(t.id) && !/not (compiled|generated) yet/.test(inputs.errors.get(t.id) ?? '')) {
        plan.skippedTests++;
        continue;
      }
      plan.tests++;
      const flat = t.steps.flatMap((s) => (typeof s === 'object' && 'use' in s ? (suite.flows[s.use] ?? []) : [s]));
      for (const e of expandSteps(flat)) {
        if (seen.has(e.hash)) continue;
        seen.add(e.hash);
        if (lock.steps[e.hash]) {
          plan.cachedSteps++;
          continue;
        }
        const text = stepText(e.step);
        if (apiOf(e.step)) plan.deterministicSteps++;
        else if (!text || isCheckStep(text)) {
          // verification-only step: no action call
        } else if (looksDeterministic(text)) plan.deterministicSteps++;
        else plan.llmSteps++;
        plan.llmExpectations += stepExpects(e.step).filter((x) => !parseExpect(x)).length;
      }
    }
  }
  return plan;
}

export interface Estimate {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** True when the averages came from past usage in .q-ace/usage.jsonl instead of built-in defaults. */
  fromHistory: boolean;
}

/** Defaults used when there is no usage history yet (snapshot size varies a lot between apps). */
export const DEFAULT_CALL_TOKENS = { systemPrompt: 450, snapshot: 2500, output: 120 };

/** Lower-bound estimate: one LLM call per step/expectation, no retries. */
export function estimateTokens(
  plan: CompilePlan,
  history: Array<{ inputTokens: number; outputTokens: number }>,
): Estimate {
  const calls = plan.llmSteps + plan.llmExpectations + plan.llmData;
  const fromHistory = history.length > 0;
  const avgIn = fromHistory
    ? history.reduce((a, r) => a + r.inputTokens, 0) / history.length
    : DEFAULT_CALL_TOKENS.systemPrompt + DEFAULT_CALL_TOKENS.snapshot;
  const avgOut = fromHistory ? history.reduce((a, r) => a + r.outputTokens, 0) / history.length : DEFAULT_CALL_TOKENS.output;
  return { calls, inputTokens: Math.round(calls * avgIn), outputTokens: Math.round(calls * avgOut), fromHistory };
}
