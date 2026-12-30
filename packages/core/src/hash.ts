import { createHash } from 'node:crypto';
import type { ApiCall, FlowStep, Step } from './schema.js';

const norm = (s: string) => s.trim().replace(/\s+/g, ' ');

/** Canonical form of a step: its text plus expected results. `use` steps are resolved elsewhere. */
export function canonicalStep(step: FlowStep | Step): { step: string; expect: string[] } {
  if (typeof step === 'string') return { step: norm(step), expect: [] };
  if ('use' in step) return { step: `use:${norm(step.use)}`, expect: [] };
  if ('api' in step) return { step: `api:${JSON.stringify(step.api)}`, expect: [] };
  return { step: 'step' in step ? norm(step.step) : '', expect: stepExpects(step).map(norm) };
}

/** The action text of a step; empty for verification-only steps. */
export function stepText(step: FlowStep): string {
  return typeof step === 'string' ? step : 'step' in step ? step.step : '';
}

/** The API call of an `api` step, if it is one. */
export function apiOf(step: FlowStep | Step): ApiCall | undefined {
  return typeof step === 'object' && 'api' in step ? step.api : undefined;
}

/** The expected results of a step (as a list). */
export function stepExpects(step: FlowStep | Step): string[] {
  if (typeof step === 'string' || 'use' in step || 'api' in step || step.expect === undefined) return [];
  return Array.isArray(step.expect) ? step.expect : [step.expect];
}

/** Title shown in the Playwright report for a step. */
export function stepTitle(step: FlowStep): string {
  const api = apiOf(step);
  if (api) return `API ${api.method} ${api.url}`;
  const text = norm(stepText(step));
  return text || `Verify: ${stepExpects(step).map(norm).join('; ')}`;
}

/**
 * Stable short hash of a step's meaning. The compiler sends a step to the LLM only when its hash
 * is missing from the lock file, so whitespace-only edits never cost tokens.
 */
export function stepHash(step: FlowStep | Step): string {
  return createHash('sha256').update(JSON.stringify(canonicalStep(step))).digest('hex').slice(0, 12);
}

/** Marker comment placed above each generated block, e.g. `// @q-ace TC-001#3 h:ab12f0ab12f0`. */
export function formatMarker(testId: string, stepIndex: number, hash: string): string {
  return `// @q-ace ${testId}#${stepIndex} h:${hash}`;
}

const MARKER = /^\s*\/\/ @q-ace (\S+)#(\d+) h:([0-9a-f]+)\s*$/;

export function parseMarker(line: string): { testId: string; stepIndex: number; hash: string } | undefined {
  const m = MARKER.exec(line);
  return m ? { testId: m[1]!, stepIndex: Number(m[2]), hash: m[3]! } : undefined;
}
