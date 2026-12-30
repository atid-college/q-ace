import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LLMProvider, LLMRequest, LLMResponse, TokenUsage } from './llm/types.js';

export const USAGE_FILE = join('.q-ace', 'usage.jsonl');

export interface LlmCallRecord {
  type: 'llm';
  ts: string;
  command: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimated: boolean;
}

/** One line per `q-ace compile`, so the usage report can say how many LLM calls were avoided. */
export interface CompileRecord {
  type: 'compile';
  ts: string;
  cachedSteps: number;
  deterministicSteps: number;
  llmSteps: number;
}

export type UsageRecord = LlmCallRecord | CompileRecord;

export function appendUsage(cwd: string, record: UsageRecord): void {
  const file = join(cwd, USAGE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
}

export function readUsage(cwd: string): UsageRecord[] {
  const file = join(cwd, USAGE_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as UsageRecord];
      } catch {
        return []; // ignore a torn line
      }
    });
}

/** Deletes the usage log: the report starts again from zero. */
export function resetUsage(cwd: string): void {
  rmSync(join(cwd, USAGE_FILE), { force: true });
}

/** Wraps a provider so every call is logged to `.q-ace/usage.jsonl` and summed in memory. */
export function trackUsage(provider: LLMProvider, cwd: string, command: string): LLMProvider & { total: TokenUsage } {
  const total: TokenUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimated: false };
  return {
    id: provider.id,
    total,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      const res = await provider.complete(req);
      total.inputTokens += res.usage.inputTokens;
      total.outputTokens += res.usage.outputTokens;
      total.cachedTokens += res.usage.cachedTokens;
      total.estimated ||= res.usage.estimated;
      appendUsage(cwd, { type: 'llm', ts: new Date().toISOString(), command, model: res.model, ...res.usage });
      return res;
    },
  };
}

// ---------- Pricing and estimates ----------

export interface ModelPrice {
  /** USD per million input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
  /** USD per million cached input tokens (defaults to input). */
  cachedInput?: number;
}

export type PricingTable = Record<string, ModelPrice>;

export function costOf(price: ModelPrice | undefined, usage: Pick<TokenUsage, 'inputTokens' | 'outputTokens' | 'cachedTokens'>): number | undefined {
  if (!price) return undefined;
  const fresh = Math.max(0, usage.inputTokens - usage.cachedTokens);
  return (fresh * price.input + usage.cachedTokens * (price.cachedInput ?? price.input) + usage.outputTokens * price.output) / 1e6;
}

/**
 * The price of a model as it appears in the usage log. Calls through a Claude subscription are logged as
 * `claude-code/<model>` and priced as the same model through the API: a reference value, not a bill.
 */
export const priceOf = (pricing: PricingTable, model: string): ModelPrice | undefined => pricing[model] ?? pricing[model.replace(/^claude-code\//, '')];

/** Very rough token count (about 4 characters per token). */
export const approxTokens = (text: string) => Math.ceil(text.length / 4);

export function loadPricing(cwd: string, bundled: PricingTable): PricingTable {
  const file = join(cwd, 'pricing.json');
  if (!existsSync(file)) return bundled;
  try {
    return { ...bundled, ...(JSON.parse(readFileSync(file, 'utf8')) as PricingTable) };
  } catch {
    return bundled;
  }
}

/** Prices in USD per million tokens. Approximate and out of date quickly: override in ./pricing.json. */
export const BUNDLED_PRICING: PricingTable = {
  // Claude: https://platform.claude.com/docs/en/about-claude/pricing (December 2026).
  'claude-fable-5-2': { input: 8, output: 40, cachedInput: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cachedInput: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cachedInput: 0.1 },
  // Prompts up to 100,000 tokens (longer ones cost more; Q-Ace prompts are far smaller).
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cachedInput: 0.01 },
  'gpt-5-mini': { input: 0.25, output: 2, cachedInput: 0.025 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cachedInput: 0.03 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.075 },
};

/** Priced only so that past calls keep a cost: `estimate` does not offer them. */
export const RETIRED_MODELS: ReadonlySet<string> = new Set(['gemini-2.5-flash']);
