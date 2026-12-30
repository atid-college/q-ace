import { apiKeyVariable, createProvider, loadConfig, providerConfig, trackUsage, type LLMProvider, type TokenUsage } from '@q-ace-dev/core';

export interface CompileCliOptions {
  paths: string[];
  force?: boolean;
  only?: string[];
  headed?: boolean;
  frozen?: boolean;
}

export async function compileCommand(opts: CompileCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const { compileProject } = await import('@q-ace-dev/core/compile');

  let provider: (LLMProvider & { total: TokenUsage }) | undefined;
  if (!opts.frozen) {
    try {
      provider = trackUsage(createProvider(providerConfig(config)), cwd, 'compile');
    } catch (e) {
      console.warn(`No LLM available: ${(e as Error).message}`);
      const key = apiKeyVariable(config.llm.provider);
      console.warn(`(${key ? `Set ${key} in .env` : 'Fix the LLM setup'} to compile new steps. Cached and simple steps still work.)\n`);
    }
  }

  const report = await compileProject({
    cwd,
    config,
    provider,
    paths: opts.paths,
    ...(opts.force ? { force: true } : {}),
    ...(opts.only ? { only: opts.only } : {}),
    ...(opts.headed ? { headed: true } : {}),
    ...(opts.frozen ? { frozen: true } : {}),
    log: (m) => console.log(m),
  });

  for (const s of report.suites) {
    console.log(`\n${s.file}`);
    for (const t of s.tests) {
      const mark = { compiled: 'compiled', cached: 'up to date', skipped: 'skipped', failed: 'FAILED' }[t.status];
      console.log(`  ${t.id.padEnd(12)} ${mark}${t.message ? `: ${t.message}` : ''}`);
    }
    for (const w of s.written) console.log(`  wrote ${w}`);
  }
  const st = report.stats;
  console.log(`\nSteps: ${st.cachedSteps} from lock file, ${st.deterministicSteps} deterministic, ${st.llmSteps} via LLM.`);
  if (provider && (provider.total.inputTokens || provider.total.outputTokens)) {
    console.log(
      `Tokens this run: ${provider.total.inputTokens} in (${provider.total.cachedTokens} cached) / ${provider.total.outputTokens} out. See: q-ace usage`,
    );
  }
  if (opts.frozen && report.stale.length > 0) {
    console.error(`\n--frozen: YAML changed without recompiling (run "q-ace compile"):\n  ${report.stale.join('\n  ')}`);
  }
  return report.failed > 0 ? 1 : 0;
}
