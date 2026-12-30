import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { startUi } from '@q-ace-dev/ui';
import { VERSION } from '../version.js';

export interface UiCliOptions {
  port: number;
  open: boolean;
}

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true, windowsVerbatimArguments: true }).on('error', () => undefined).unref();
  } catch {
    /* the URL is printed anyway */
  }
}

/** `q-ace ui`: serves the management UI on 127.0.0.1 until Ctrl+C. */
export async function uiCommand(opts: UiCliOptions): Promise<number> {
  let reporterPath: string | undefined;
  try {
    reporterPath = createRequire(import.meta.url).resolve('@q-ace-dev/reporter');
  } catch {
    /* runs started from the UI are then not recorded in the history */
  }
  const ui = await startUi({ cwd: process.cwd(), port: opts.port, version: VERSION, ...(reporterPath ? { reporterPath } : {}) });
  console.log(`Q-Ace UI: ${ui.url}`);
  console.log('Listens on 127.0.0.1 only; the address contains an access token. Press Ctrl+C to stop.');
  if (opts.open) openBrowser(ui.url);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
  await ui.close();
  return 0;
}
