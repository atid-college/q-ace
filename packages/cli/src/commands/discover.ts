import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createProvider, loadConfig, providerConfig, trackUsage } from '@q-ace-dev/core';

export interface DiscoverCliOptions {
  url?: string;
  maxPages: number;
  depth: number;
  storageState?: string;
  /** --login: log in first with the credentials of the environment. */
  login?: boolean;
  userVar?: string;
  passwordVar?: string;
  llm?: boolean;
  /** --explore: the LLM performs real flows. */
  explore?: boolean;
  /** Raw value of --flows. */
  flows?: string;
  /** Raw value of --techniques. */
  techniques?: string;
  /** --instructions: free text for the LLM. */
  instructions?: string;
  /** Raw value of --tests-per-page. */
  testsPerPage?: string;
  out?: string;
  name?: string;
  dryRun?: boolean;
  force?: boolean;
  headed?: boolean;
  /** --menus: also open menus and tabs. */
  menus?: boolean;
}

/** `q-ace discover [url]`: crawls the app read-only and drafts a YAML suite for review. */
export async function discoverCommand(o: DiscoverCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const { TECHNIQUES, CALLS_PER_FLOW, DEFAULT_FLOWS, MAX_FLOWS, discover, parseTechniques, parseTestsPerPage, resolveBase } = await import('@q-ace-dev/core/compile');
  const testsPerPage = o.testsPerPage === undefined ? undefined : parseTestsPerPage(o.testsPerPage);
  if (o.testsPerPage !== undefined && testsPerPage === undefined) throw new Error(`--tests-per-page must be "auto" or a whole number from 1 to 30, not "${o.testsPerPage}".`);
  if (testsPerPage !== undefined && (!o.llm || o.explore)) console.warn('warning: --tests-per-page has no effect without --llm.');
  const url = o.url ?? resolveBase(config.baseURL);
  if (!url) throw new Error('Give the address to crawl: q-ace discover https://your-app.example (or set baseURL in q-ace.config.json).');
  const flows = o.flows === undefined ? undefined : Number(o.flows);
  if (flows !== undefined && !(Number.isInteger(flows) && flows >= 1 && flows <= MAX_FLOWS)) throw new Error(`--flows must be a whole number from 1 to ${MAX_FLOWS}, not "${o.flows}".`);
  const techniques = o.techniques === undefined ? undefined : parseTechniques(o.techniques);
  if (o.techniques !== undefined && !techniques) throw new Error(`--techniques takes ${TECHNIQUES.join(', ')} or all, not "${o.techniques}".`);
  if ((techniques || o.instructions) && !o.llm && !o.explore) console.warn('warning: --techniques and --instructions have no effect without --llm or --explore.');
  if (o.explore) {
    console.warn('warning: --explore really uses the app (adds, submits, saves). Run it only against a test environment.');
    console.log(`Exploring up to ${flows ?? DEFAULT_FLOWS} flow(s): about ${(flows ?? DEFAULT_FLOWS) * CALLS_PER_FLOW} LLM calls at most.`);
  }
  const provider = o.llm || o.explore ? trackUsage(createProvider(providerConfig(config)), cwd, 'discover') : undefined;
  const result = await discover({
    url,
    maxPages: o.maxPages,
    depth: o.depth,
    ...(o.storageState ? { storageState: resolve(cwd, o.storageState) } : {}),
    ...(o.login ? { login: { ...(o.userVar ? { userVar: o.userVar } : {}), ...(o.passwordVar ? { passwordVar: o.passwordVar } : {}) } } : {}),
    ...(o.name ? { suiteName: o.name } : {}),
    provider,
    ...(techniques ? { techniques } : {}),
    ...(o.instructions ? { instructions: o.instructions } : {}),
    ...(o.explore ? { explore: flows !== undefined ? { maxFlows: flows } : {} } : {}),
    ...(testsPerPage !== undefined ? { testsPerPage } : {}),
    ...(o.headed ? { headed: true } : {}),
    ...(o.menus ? { menus: true } : {}),
    log: (m) => console.log(m),
  });
  console.log(`\nFound ${result.pages.length} page(s); drafted ${result.tests} test(s)${result.llmTests ? ` (${result.llmTests} suggested by the LLM)` : ''}.`);
  for (const w of result.warnings) console.warn(`warning: ${w}`);
  if (o.dryRun) {
    console.log(`\n${result.yaml}`);
    return 0;
  }
  const out = resolve(cwd, o.out ?? join(config.suitesDir, 'discovered.yaml'));
  if (existsSync(out) && !o.force) throw new Error(`${relative(cwd, out)} already exists. Use --force to overwrite it, or --out to choose another file.`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, result.yaml, 'utf8');
  console.log(`\nWrote ${relative(cwd, out)}. Review it, then: q-ace validate && q-ace compile`);
  return 0;
}
