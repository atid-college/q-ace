import {
  BUNDLED_PRICING,
  costOf,
  loadConfig,
  loadPricing,
  priceOf,
  providerConfig,
  readUsage,
  RETIRED_MODELS,
  type CompileRecord,
  type LlmCallRecord,
} from '@q-ace-dev/core';

const fmt = (n: number) => n.toLocaleString('en-US');
const usd = (n: number | undefined) => (n === undefined ? 'n/a' : `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`);

function currentModel(config: ReturnType<typeof loadConfig>): string {
  try {
    return providerConfig(config).model;
  } catch {
    return config.llm.model ?? '';
  }
}

export async function estimateCommand(paths: string[]): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const { planCompile, estimateTokens } = await import('@q-ace-dev/core/compile');
  const plan = await planCompile(cwd, config, paths);
  const history = readUsage(cwd).filter((r): r is LlmCallRecord => r.type === 'llm' && r.command === 'compile');
  const est = estimateTokens(plan, history);
  const pricing = loadPricing(cwd, BUNDLED_PRICING);
  const current = currentModel(config);

  console.log(`Suites: ${plan.tests} test(s)${plan.skippedTests ? `, ${plan.skippedTests} skipped (data could not be resolved)` : ''}`);
  console.log(
    `Unique steps: ${plan.cachedSteps} cached | ${plan.deterministicSteps} deterministic (likely no LLM) | ${plan.llmSteps} need the LLM`,
  );
  console.log(`Expected results needing the LLM: ${plan.llmExpectations}`);
  if (plan.llmData) console.log(`Fake data / mocks needing the LLM: ${plan.llmData}`);
  console.log(`\nEstimated: ${est.calls} LLM call(s), about ${fmt(est.inputTokens)} input / ${fmt(est.outputTokens)} output tokens`);
  console.log(
    `(${est.fromHistory ? 'averages from your past compiles' : 'built-in average snapshot size; real pages vary a lot'}; lower bound: retries are not counted)`,
  );
  if (est.calls === 0) {
    console.log('\nNothing to send to an LLM: compile will cost no tokens.');
    return 0;
  }
  console.log('\nApproximate cost (prices are editable in ./pricing.json and may be out of date):');
  for (const [model, price] of Object.entries(pricing)) {
    if (RETIRED_MODELS.has(model) && model !== current) continue;
    const cost = costOf(price, { inputTokens: est.inputTokens, outputTokens: est.outputTokens, cachedTokens: 0 });
    console.log(`  ${model === current ? '*' : ' '} ${model.padEnd(24)} ${usd(cost)}`);
  }
  console.log('\nMCP mode (v0.2) will use your own subscription instead: no per-token cost, but it counts toward its usage limits.');
  return 0;
}

export function usageCommand(): number {
  const cwd = process.cwd();
  const records = readUsage(cwd);
  const calls = records.filter((r): r is LlmCallRecord => r.type === 'llm');
  const compiles = records.filter((r): r is CompileRecord => r.type === 'compile');
  if (records.length === 0) {
    console.log('No usage recorded yet (q-ace compile logs it to .q-ace/usage.jsonl).');
    return 0;
  }
  const config = loadConfig(cwd);
  const pricing = loadPricing(cwd, BUNDLED_PRICING);

  const byModel = new Map<string, { calls: number; i: number; o: number; c: number; est: boolean }>();
  const byCommand = new Map<string, number>();
  for (const r of calls) {
    const m = byModel.get(r.model) ?? { calls: 0, i: 0, o: 0, c: 0, est: false };
    m.calls++;
    m.i += r.inputTokens;
    m.o += r.outputTokens;
    m.c += r.cachedTokens;
    m.est ||= r.estimated;
    byModel.set(r.model, m);
    byCommand.set(r.command, (byCommand.get(r.command) ?? 0) + 1);
  }
  if (calls.length === 0) console.log('No LLM calls so far: every compile was served by the lock file or the deterministic parser.');
  else console.log('LLM usage by model');
  let total = 0;
  for (const [model, m] of byModel) {
    const cost = costOf(priceOf(pricing, model), { inputTokens: m.i, outputTokens: m.o, cachedTokens: m.c });
    total += cost ?? 0;
    console.log(
      `  ${model.padEnd(26)} ${String(m.calls).padStart(5)} calls  ${fmt(m.i).padStart(10)} in (${fmt(m.c)} cached)  ${fmt(m.o).padStart(8)} out  ${usd(cost)}${m.est ? '  (estimated)' : ''}`,
    );
  }
  if (calls.length > 0) console.log(`  Total approximate cost: ${usd(total)}`);
  if ([...byModel.keys()].some((m) => m.startsWith('claude-code/'))) {
    console.log('  claude-code: what the same tokens would cost through the API. With a subscription you are not charged per token.');
  }
  if (calls.length > 0) console.log('\nCalls by command: ' + [...byCommand].map(([c, n]) => `${c} ${n}`).join(', '));

  const avgIn = calls.length ? calls.reduce((a, r) => a + r.inputTokens, 0) / calls.length : 0;
  const avgOut = calls.length ? calls.reduce((a, r) => a + r.outputTokens, 0) / calls.length : 0;
  const avoided = compiles.reduce((a, r) => a + r.cachedSteps + r.deterministicSteps, 0);
  if (avoided > 0 && calls.length > 0) {
    const model = currentModel(config);
    const saved = costOf(pricing[model], { inputTokens: avoided * avgIn, outputTokens: avoided * avgOut, cachedTokens: 0 });
    console.log(
      `\nSaved: ${fmt(avoided)} step compilation(s) needed no LLM call (lock file or deterministic parser), roughly ` +
        `${fmt(Math.round(avoided * (avgIn + avgOut)))} tokens${saved !== undefined ? ` (about ${usd(saved)} at ${model})` : ''}. ` +
        'An estimate, based on your average call.',
    );
  }
  return 0;
}
