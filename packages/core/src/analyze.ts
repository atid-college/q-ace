import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QAceConfig } from './config.js';
import { historyPath, openHistory } from './history.js';
import { buildInsights, enrichWithLlm, renderInsights, type Insights, type Lang } from './insights.js';
import type { LLMProvider } from './llm/types.js';

export const ANALYZE_DIR = join('.q-ace', 'analyze');

export interface AnalyzeOptions {
  cwd: string;
  config: QAceConfig;
  lang?: Lang;
  /** Newest runs whose failures are clustered (default 1). */
  runs?: number;
  /** Runs used for flakiness and trends (default 20). */
  window?: number;
  /** When given, one representative per cluster is sent to it. Without it the analysis uses no LLM. */
  provider?: LLMProvider | undefined;
}

/** Values of environment variables that look like secrets, so they can be hidden from the LLM. */
export function envSecrets(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v && /PASS|SECRET|TOKEN|KEY|CREDENTIAL/i.test(k)) out[k] = v;
  return out;
}

/** Reads the history, builds the insights and (optionally) lets an LLM judge each cluster. */
export async function analyze(opts: AnalyzeOptions): Promise<Insights> {
  const file = historyPath(opts.cwd, opts.config.history?.path);
  const window = opts.window ?? 20;
  let runs: ReturnType<ReturnType<typeof openHistory>['runs']> = [];
  let rows: ReturnType<ReturnType<typeof openHistory>['results']> = [];
  if (existsSync(file)) {
    const store = openHistory(file);
    try {
      runs = store.runs(window);
      rows = store.results(window);
    } finally {
      store.close();
    }
  }
  const insights = buildInsights(runs, rows, { runs: opts.runs ?? 1, window, lang: opts.lang ?? 'en' });
  if (opts.provider) await enrichWithLlm(insights, opts.provider, envSecrets());
  return insights;
}

/** Writes `.q-ace/analyze/latest.md` and `latest.json`; returns the markdown path. */
export function writeInsights(cwd: string, insights: Insights): string {
  const dir = join(cwd, ANALYZE_DIR);
  mkdirSync(dir, { recursive: true });
  const md = join(dir, 'latest.md');
  writeFileSync(md, renderInsights(insights), 'utf8');
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(insights, null, 2) + '\n', 'utf8');
  return md;
}
