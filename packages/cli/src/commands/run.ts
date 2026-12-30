import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { healsInRun, loadConfig, withApiProject, WRAPPER_CONFIG, wrapperSource } from '@q-ace-dev/core';

/** Removes `--llm-heal` / `--no-llm-heal` from the Playwright arguments and passes the choice to the tests through the environment. */
export function takeLlmHealFlag(cwd: string, args: string[]): string[] {
  const on = args.includes('--llm-heal');
  const off = args.includes('--no-llm-heal');
  if (on && off) throw new Error('use either --llm-heal or --no-llm-heal');
  if (on && !healsInRun(loadConfig(cwd))) {
    throw new Error('--llm-heal needs code compiled for in-run healing: set "inRunHeal": true (or "llmHeal": { "enabled": true }) in q-ace.config.json, then run "q-ace compile".');
  }
  if (on || off) process.env.Q_ACE_LLM_HEAL = on ? '1' : '0';
  return args.filter((a) => a !== '--llm-heal' && a !== '--no-llm-heal');
}

/** After a run: names the YAML tests that have no generated code, which Playwright cannot know about. Never fails the run. */
export async function warnMissingCode(cwd: string, args: string[]): Promise<void> {
  if (args.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-V')) return;
  try {
    const { missingCode, missingCodeMessage } = await import('@q-ace-dev/core/compile');
    const missing = await missingCode(cwd, loadConfig(cwd));
    if (missing.length) console.warn(`\n${missingCodeMessage(missing)}`);
  } catch (e) {
    console.warn(`q-ace: could not check for tests without generated code: ${(e as Error).message}`);
  }
}

/** Runs `playwright test` in the project. All arguments are passed through unchanged; the history reporter is added. */
export function runCommand(args: string[]): number {
  const cwd = process.cwd();
  const userConfig = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'].find((f) => existsSync(join(cwd, f)));
  if (!userConfig) {
    console.error('No playwright.config.ts here. Run "q-ace init" first (or add one that points testDir at tests/generated).');
    return 1;
  }
  // Generated tests read ${BASE_URL}, ${PASSWORD} and similar through env(): load .env like `compile` does (existing variables win).
  const envFile = join(cwd, '.env');
  if (existsSync(envFile)) {
    try {
      process.loadEnvFile(envFile);
    } catch {
      /* a malformed .env should not stop the run */
    }
  }
  let cli: string;
  try {
    cli = createRequire(join(cwd, 'noop.js')).resolve('@playwright/test/cli');
  } catch {
    console.error('Cannot find @playwright/test. Install it: npm i -D @playwright/test');
    return 1;
  }

  // Add the history reporter unless the user chose their own config or reporters, or already lists ours.
  const own = args.some((a) => a === '-c' || a === '--config' || a.startsWith('--config=') || a === '--reporter' || a.startsWith('--reporter='));
  const source = readFileSync(join(cwd, userConfig), 'utf8');
  const listed = /q-ace\/reporter|@q-ace-dev\/(cli\/)?reporter/.test(source);
  const wrapper = join(cwd, WRAPPER_CONFIG);
  args = withApiProject(source, args);
  let pwArgs = args;
  let wrapped = false;
  if (!own && !listed) {
    try {
      const reporter = createRequire(import.meta.url).resolve('@q-ace-dev/reporter');
      writeFileSync(wrapper, wrapperSource(userConfig, reporter), 'utf8');
      pwArgs = ['--config', WRAPPER_CONFIG, ...args];
      wrapped = true;
    } catch {
      console.warn('q-ace: history reporter not available; this run is not recorded.');
    }
  }
  try {
    const res = spawnSync(process.execPath, [cli, 'test', ...pwArgs], { cwd, stdio: 'inherit' });
    if (res.status !== 0 && res.status !== null) console.error('\nOpen the report with: npx playwright show-report   (insights: q-ace analyze)');
    return res.status ?? 1;
  } finally {
    if (wrapped) rmSync(wrapper, { force: true });
  }
}
