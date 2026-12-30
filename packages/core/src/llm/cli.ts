// Shared by the providers that run a coding agent's command line tool as a plain "prompt in, text out" LLM.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { LLMError } from './error.js';

export interface FindOptions {
  /** Environment variable that holds the full path of the executable. */
  pathVar: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Folders on PATH that hold something else under the same name. */
  skipDirs?: RegExp;
}

/** The path variable, then PATH, then ~/.local/bin (where native installers put it, often not on PATH on Windows). */
export function findExecutable(name: string, o: FindOptions): string | undefined {
  const env = o.env ?? process.env;
  const explicit = env[o.pathVar]?.trim();
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
  const dirs = [...(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean), join(o.home ?? homedir(), '.local', 'bin')];
  for (const dir of dirs) {
    if (o.skipDirs?.test(dir)) continue;
    for (const file of names) {
      const path = join(dir, file);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

export interface Exit {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Name used in error messages. */
  label: string;
  args: string[];
  /** Written to stdin: prompts are too long for a command line. */
  input: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export function runCli(path: string, o: RunOptions): Promise<Exit> {
  return new Promise((resolve, reject) => {
    // An npm install on Windows is a .cmd file, which only runs through a shell: quote every argument for it.
    const viaShell = /\.(cmd|bat)$/i.test(path);
    const options = { cwd: o.cwd, env: o.env, windowsHide: true };
    const child = viaShell ? spawn([path, ...o.args].map((a) => `"${a}"`).join(' '), { ...options, shell: true }) : spawn(path, o.args, options);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      // Through a shell, killing the child would leave the tool itself running.
      if (viaShell && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
      else child.kill();
      reject(new LLMError(`${o.label} did not answer within ${Math.round(o.timeoutMs / 1000)} seconds`, 504));
    }, o.timeoutMs);
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new LLMError(`could not start ${o.label}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin!.on('error', () => {}); // the process may exit before reading; its output says why
    child.stdin!.end(o.input, 'utf8');
  });
}

/** Runs `use` in an empty folder, so no project instructions or settings leak into the prompt. */
export async function inEmptyDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'q-ace-llm-'));
  try {
    return await use(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* a tool that is still shutting down may hold the folder on Windows */
    }
  }
}

export function withoutEnv(names: string[], extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  for (const name of names) delete env[name];
  return env;
}

/** An error from a tool's output, with a status the callers understand and a hint about logging in. */
export function cliError(label: string, detail: string, loginHint: string, status = 0): LLMError {
  const text = detail.trim().slice(-500) || 'no output';
  const code = status || (/(rate|usage|session|weekly) limit|too many requests|quota/i.test(text) ? 429 : 500);
  const hint = /log(ged)? ?in|authenticat|api key|unauthorized|\b401\b|credential/i.test(text) ? ` ${loginHint}` : '';
  return new LLMError(`${label}: ${text}${hint}`, code);
}

/** A model name ends up on a command line. */
export function checkModelName(model: string): void {
  if (!/^[\w./:\-[\]]+$/.test(model)) throw new LLMError(`Invalid model name "${model}"`, 400);
}
