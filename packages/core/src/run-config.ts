import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** Name of the temporary wrapper config that adds the history reporter to the user's own reporters. */
export const WRAPPER_CONFIG = 'playwright.q-ace.config.ts';

export const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'];

/** Source of a Playwright config that re-exports the user's config with the Q-Ace history reporter added. */
export function wrapperSource(userConfigFile: string, reporterPath: string): string {
  const base = './' + userConfigFile.replace(/\.[cm]?[jt]s$/, '');
  return `// Temporary file written by Q-Ace; it is deleted when the run ends.
import base from ${JSON.stringify(base)};
const cfg: any = (base as any).default ?? base;
const current = cfg.reporter ?? (process.env.CI ? 'dot' : 'list');
const list = Array.isArray(current) ? current : [[current]];
const video = process.env.Q_ACE_VIDEO; // set by the UI (Record video)
export default { ...cfg, ...(video ? { use: { ...cfg.use, video } } : {}), reporter: [...list, [${JSON.stringify(reporterPath.split(String.fromCharCode(92)).join('/'))}]] };
`;
}

/** Choosing a browser with --project must not leave out the API-only tests, so the config's "api" project is added. */
export function withApiProject(configSource: string, args: string[]): string[] {
  const chooses = args.some((a) => a === '--project' || a.startsWith('--project='));
  const hasApi = /\bname\s*:\s*['"`]api['"`]/.test(configSource);
  const already = args.some((a, i) => a === '--project=api' || (a === 'api' && args[i - 1] === '--project'));
  return chooses && hasApi && !already ? [...args, '--project=api'] : args;
}

export interface PlaywrightRun {
  /** Resolves with the exit code once the run ended. */
  done: Promise<number>;
  child: ChildProcess;
}

/**
 * Starts `playwright test` asynchronously (used by the UI). Output lines go to `onOutput`. The history reporter is
 * added unless the arguments choose their own config or reporter. `reporterPath` is the file of `@q-ace-dev/reporter`.
 */
export function startPlaywrightTest(cwd: string, args: string[], reporterPath: string | undefined, onOutput: (chunk: string) => void, extraEnv: Record<string, string> = {}): PlaywrightRun | { error: string } {
  const userConfig = PLAYWRIGHT_CONFIGS.find((f) => existsSync(join(cwd, f)));
  if (!userConfig) return { error: 'No playwright.config.ts in the project. Run "q-ace init" first.' };
  let cli: string;
  try {
    cli = createRequire(join(cwd, 'noop.js')).resolve('@playwright/test/cli');
  } catch {
    return { error: 'Cannot find @playwright/test. Install it: npm i -D @playwright/test' };
  }
  const own = args.some((a) => a === '-c' || a === '--config' || a.startsWith('--config=') || a === '--reporter' || a.startsWith('--reporter='));
  const source = readFileSync(join(cwd, userConfig), 'utf8');
  const listed = /q-ace\/reporter|@q-ace-dev\/(cli\/)?reporter/.test(source);
  const wrapper = join(cwd, WRAPPER_CONFIG);
  args = withApiProject(source, args);
  let pwArgs = args;
  let wrapped = false;
  if (!own && !listed && reporterPath) {
    writeFileSync(wrapper, wrapperSource(userConfig, reporterPath), 'utf8');
    pwArgs = ['--config', WRAPPER_CONFIG, ...args];
    wrapped = true;
  }
  const child = spawn(process.execPath, [cli, 'test', ...pwArgs], { cwd, env: { ...process.env, ...extraEnv, FORCE_COLOR: '0', PLAYWRIGHT_HTML_OPEN: 'never' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (d: Buffer) => onOutput(d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => onOutput(d.toString('utf8')));
  const done = new Promise<number>((resolve) => {
    const end = (code: number | null) => {
      if (wrapped) rmSync(wrapper, { force: true });
      resolve(code ?? 1);
    };
    child.on('close', end);
    child.on('error', (e) => {
      onOutput(`${e.message}\n`);
      end(1);
    });
  });
  return { done, child };
}
