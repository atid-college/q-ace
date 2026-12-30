import { analyze, createProvider, loadConfig, providerConfig, renderInsights, trackUsage, writeInsights, type Lang, type LLMProvider } from '@q-ace-dev/core';

export interface AnalyzeCliOptions {
  lang: string;
  runs: string;
  llm: boolean;
  json?: boolean;
}

/** `q-ace analyze`: failure clusters, flaky tests and trends from the run history. Uses no LLM unless an API key is configured. */
export async function analyzeCommand(o: AnalyzeCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const lang: Lang = o.lang === 'he' ? 'he' : 'en';
  let provider: LLMProvider | undefined;
  if (o.llm) {
    try {
      provider = trackUsage(createProvider(providerConfig(config)), cwd, 'analyze');
    } catch (e) {
      console.warn(`No LLM available (${(e as Error).message}): the analysis uses no LLM.\n`);
    }
  }
  const insights = await analyze({ cwd, config, lang, runs: Math.max(1, Number(o.runs) || 1), provider }).catch(async (e: Error) => {
    if (!provider) throw e;
    console.warn(`The LLM step failed (${e.message}): showing the analysis without it.\n`);
    return analyze({ cwd, config, lang, runs: Math.max(1, Number(o.runs) || 1) });
  });
  const file = writeInsights(cwd, insights);
  console.log(o.json ? JSON.stringify(insights, null, 2) : renderInsights(insights));
  console.error(`\nSaved to ${file}`);
  return 0;
}
