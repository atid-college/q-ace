import { createProvider, loadConfig, providerConfig, trackUsage, type LLMProvider } from '@q-ace-dev/core';

export interface CiCliOptions {
  heal: 'off' | 'suggest' | 'apply';
  skipFrozen?: boolean;
  playwrightArgs: string[];
}

/** `q-ace ci`: frozen check, tests with HTML/JUnit/JSON reports, optional healing. Exit code 0 only when the build is green. */
export async function ciCommand(opts: CiCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const { runCi, CI_DIR } = await import('@q-ace-dev/core/compile');

  let provider: LLMProvider | undefined;
  if (opts.heal !== 'off') {
    try {
      provider = trackUsage(createProvider(providerConfig(config)), cwd, 'heal');
    } catch (e) {
      console.warn(`No LLM for healing (${(e as Error).message}): only stored fallback locators will be used.`);
    }
  }
  const r = await runCi({ cwd, config, heal: opts.heal, provider, ...(opts.skipFrozen ? { skipFrozen: true } : {}), playwrightArgs: opts.playwrightArgs, log: (m) => console.log(m) });

  if (r.outcome === 'stale') {
    console.error('\n--frozen: the YAML changed without recompiling. Run "q-ace compile" and commit the result:');
    for (const s of r.stale) console.error(`  ${s}`);
  }
  for (const f of r.findings) console.log(`${f.status.padEnd(18)} ${f.testId}: ${f.reason}${f.applied ? ' [applied]' : ''}`);
  if (r.outcome === 'healed') console.log('\nTests failed, were healed and now pass. Review and commit the changed files (the CI template opens a PR).');
  console.log(`\nSummary: ${CI_DIR}/summary.md${r.prBodyFile ? ` | PR body: ${CI_DIR}/pr-body.md` : ''}`);
  return r.exitCode;
}
