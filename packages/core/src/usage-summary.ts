import { BUNDLED_PRICING, costOf, loadPricing, priceOf, readUsage, type CompileRecord, type LlmCallRecord } from './usage.js';
import { providerConfig } from './config.js';
import type { QAceConfig } from './config.js';

export interface UsageSummary {
  calls: number;
  byModel: Array<{ model: string; calls: number; inputTokens: number; outputTokens: number; cachedTokens: number; costUsd?: number; estimated: boolean }>;
  byCommand: Array<{ command: string; calls: number; inputTokens: number; outputTokens: number }>;
  totalCostUsd: number;
  /** Step compilations that needed no LLM call (lock file or deterministic parser), and a rough value of them. */
  saved: { steps: number; tokens: number; costUsd?: number; model: string } | undefined;
}

/** The numbers behind `q-ace usage`, as data (used by the UI). */
export function usageSummary(cwd: string, config: QAceConfig, range: { from?: number; to?: number } = {}): UsageSummary {
  // `from` is included and `to` is not (milliseconds since 1970).
  const records = readUsage(cwd).filter((r) => {
    const at = Date.parse(r.ts);
    return (range.from === undefined || at >= range.from) && (range.to === undefined || at < range.to);
  });
  const calls = records.filter((r): r is LlmCallRecord => r.type === 'llm');
  const compiles = records.filter((r): r is CompileRecord => r.type === 'compile');
  const pricing = loadPricing(cwd, BUNDLED_PRICING);
  const models = new Map<string, UsageSummary['byModel'][number]>();
  const commands = new Map<string, UsageSummary['byCommand'][number]>();
  for (const r of calls) {
    const m = models.get(r.model) ?? { model: r.model, calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimated: false };
    m.calls++;
    m.inputTokens += r.inputTokens;
    m.outputTokens += r.outputTokens;
    m.cachedTokens += r.cachedTokens;
    m.estimated ||= r.estimated;
    models.set(r.model, m);
    const c = commands.get(r.command) ?? { command: r.command, calls: 0, inputTokens: 0, outputTokens: 0 };
    c.calls++;
    c.inputTokens += r.inputTokens;
    c.outputTokens += r.outputTokens;
    commands.set(r.command, c);
  }
  let total = 0;
  const byModel = [...models.values()].map((m) => {
    const cost = costOf(priceOf(pricing, m.model), m);
    total += cost ?? 0;
    return cost === undefined ? m : { ...m, costUsd: cost };
  });
  let model = config.llm.model ?? '';
  try {
    model = providerConfig(config).model;
  } catch {
    /* no key configured: keep the configured name */
  }
  const avoided = compiles.reduce((a, r) => a + r.cachedSteps + r.deterministicSteps, 0);
  let saved: UsageSummary['saved'];
  if (avoided > 0 && calls.length > 0) {
    const avgIn = calls.reduce((a, r) => a + r.inputTokens, 0) / calls.length;
    const avgOut = calls.reduce((a, r) => a + r.outputTokens, 0) / calls.length;
    const cost = costOf(pricing[model], { inputTokens: avoided * avgIn, outputTokens: avoided * avgOut, cachedTokens: 0 });
    saved = { steps: avoided, tokens: Math.round(avoided * (avgIn + avgOut)), model, ...(cost === undefined ? {} : { costUsd: cost }) };
  }
  return { calls: calls.length, byModel, byCommand: [...commands.values()], totalCostUsd: total, saved };
}
