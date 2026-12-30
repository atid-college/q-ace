// Healing opens pages itself, after `playwright test` has ended and stopped the app it had started (`webServer`).
// To keep the app up, Playwright is asked to start it again: a second, temporary run with the user's config whose only
// test waits until healing is over. So `webServer` behaves exactly as in a test run (command, cwd, env, url, timeout).

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { PLAYWRIGHT_CONFIGS } from './run-config.js';

export interface AppServers {
  /** Stops the app (if it was started here). Safe to call more than once. */
  stop(): Promise<void>;
}

const NOTHING: AppServers = { stop: async () => undefined };

/** The config file `playwright test <args>` would use, when it has a `webServer`. */
function configWithWebServer(cwd: string, args: string[]): string | undefined {
  const flag = args.findIndex((a) => a === '-c' || a === '--config');
  const given = flag >= 0 ? args[flag + 1] : args.find((a) => a.startsWith('--config='))?.slice('--config='.length);
  let file = given ? resolve(cwd, given) : cwd;
  if (!existsSync(file)) return undefined;
  if (statSync(file).isDirectory()) {
    const found = PLAYWRIGHT_CONFIGS.map((n) => join(file, n)).find((p) => existsSync(p));
    if (!found) return undefined;
    file = found;
  }
  return /\bwebServer\b/.test(readFileSync(file, 'utf8')) ? file : undefined;
}

const slash = (p: string) => p.split(sep).join('/');

function wrapperConfig(dir: string, configFile: string): string {
  const rel = slash(relative(dir, configFile));
  return `// Temporary file written by Q-Ace to keep the app running while it heals; it is deleted afterwards.
import base from ${JSON.stringify(rel.startsWith('.') ? rel : `./${rel}`)};
import { resolve } from 'node:path';
const cfg: any = (base as any).default ?? base;
const root = ${JSON.stringify(slash(resolve(configFile, '..')))};
// Relative paths are resolved against the config file's folder, and an app that already runs is used as it is.
const fix = (s: any) => ({ ...s, cwd: resolve(root, s.cwd ?? '.'), reuseExistingServer: true });
export default {
  ...cfg,
  webServer: Array.isArray(cfg.webServer) ? cfg.webServer.map(fix) : cfg.webServer && fix(cfg.webServer),
  testDir: ${JSON.stringify(slash(dir))},
  testMatch: 'keeper.spec.ts',
  testIgnore: [],
  outputDir: ${JSON.stringify(slash(join(dir, 'results')))}, // never clear the user's test-results
  projects: [{ name: 'q-ace-app' }],
  use: {},
  reporter: 'line',
  globalSetup: undefined,
  globalTeardown: undefined,
  grep: /.*/,
  grepInvert: undefined,
  shard: undefined,
  forbidOnly: false,
  timeout: 0,
  globalTimeout: 0,
  retries: 0,
  repeatEach: 1,
  workers: 1,
};
`;
}

/** The test that holds the run open: until the "stop" file appears, or Q-Ace itself is gone. */
function keeperSpec(ready: string, stop: string): string {
  return `import { test } from '@playwright/test';
import { existsSync, writeFileSync } from 'node:fs';
const alive = () => {
  try {
    return process.kill(${process.pid}, 0);
  } catch {
    return false;
  }
};
test('keeps the app running while Q-Ace heals', async () => {
  writeFileSync(${JSON.stringify(slash(ready))}, '');
  while (!existsSync(${JSON.stringify(slash(stop))}) && alive()) await new Promise((r) => setTimeout(r, 200));
});
`;
}

/**
 * Starts the app of the Playwright config's `webServer` and keeps it running until `stop()`. Does nothing without a
 * `webServer`. A failure to start is only logged: healing then reports the steps it could not reach.
 */
export async function startAppServers(cwd: string, args: string[] = [], log: (m: string) => void = () => undefined): Promise<AppServers> {
  const configFile = configWithWebServer(cwd, args);
  if (!configFile) return NOTHING;
  let cli: string;
  try {
    cli = createRequire(join(cwd, 'noop.js')).resolve('@playwright/test/cli');
  } catch {
    return NOTHING;
  }
  mkdirSync(join(cwd, '.q-ace'), { recursive: true });
  const dir = mkdtempSync(join(cwd, '.q-ace', 'app-'));
  const ready = join(dir, 'ready');
  const stop = join(dir, 'stop');
  const config = join(dir, 'playwright.config.ts');
  writeFileSync(config, wrapperConfig(dir, configFile));
  writeFileSync(join(dir, 'keeper.spec.ts'), keeperSpec(ready, stop));

  log("Starting the app (webServer of the Playwright config) for healing...");
  let output = '';
  let ended = false;
  const child = spawn(process.execPath, [cli, 'test', '-c', config], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const collect = (d: Buffer) => (output = (output + d.toString('utf8')).slice(-2000));
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const closed = new Promise<void>((done) => {
    const end = () => ((ended = true), done());
    child.on('close', end);
    child.on('error', end);
  });

  let stopping: Promise<void> | undefined;
  const servers: AppServers = {
    stop: () =>
      (stopping ??= (async () => {
        writeFileSync(stop, '');
        // Playwright ends the test and then shuts its servers down; kill only if it hangs.
        const hang = setTimeout(() => child.kill(), 30_000);
        await closed;
        clearTimeout(hang);
        rmSync(dir, { recursive: true, force: true });
      })()),
  };

  // Playwright's own `webServer.timeout` ends the run when the app does not come up.
  while (!existsSync(ready) && !ended) await new Promise((r) => setTimeout(r, 100));
  if (ended) {
    log(`Could not start the app:\n${output.trim()}`);
    await servers.stop();
    return NOTHING;
  }
  return servers;
}
