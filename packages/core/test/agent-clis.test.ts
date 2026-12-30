import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, providerConfig } from '../src/config.js';
import { findExecutable } from '../src/llm/cli.js';
import { createProvider, type ProviderName } from '../src/llm/providers.js';

const dir = mkdtempSync(join(tmpdir(), 'q-ace agents '));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** A stand-in executable: `body` is the Node code that runs with `input` (stdin) and `seen` (what it was given). */
function fakeTool(name: string, body: string): string {
  const script = join(dir, `${name}.mjs`);
  writeFileSync(
    script,
    `import { existsSync, readFileSync } from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8').on('data', (d) => (input += d)).on('end', () => {
  const agentFile = '.kiro/agents/q-ace.json';
  const seen = {
    args: process.argv.slice(2), input,
    env: Object.fromEntries(['OPENAI_API_KEY', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'CODEX_API_KEY'].map((k) => [k, process.env[k] ?? null])),
    agent: existsSync(agentFile) ? JSON.parse(readFileSync(agentFile, 'utf8')) : null,
  };
  ${body}
});
`,
  );
  if (process.platform === 'win32') {
    const path = join(dir, `${name}.cmd`);
    writeFileSync(path, `@"${process.execPath}" "${script}" %*\r\n`);
    return path;
  }
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

interface Seen {
  args: string[];
  input: string;
  env: Record<string, string | null>;
  agent: { tools: unknown[]; prompt: string } | null;
}

const ask = { system: 'rules', user: 'שלום "world" & more', jsonMode: true };

describe('codex provider', () => {
  const events = `console.log(JSON.stringify({ type: 'thread.started' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(seen) } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } }));`;

  it('runs "codex exec" without tools and reads the answer and tokens from the events', async () => {
    vi.stubEnv('Q_ACE_CODEX_PATH', fakeTool('codex', events));
    vi.stubEnv('OPENAI_API_KEY', 'sk-for-the-openai-provider');
    vi.stubEnv('CODEX_API_KEY', 'sk-codex');
    const res = await createProvider({ provider: 'codex', model: 'default' }).complete(ask);
    const seen = JSON.parse(res.text) as Seen;
    expect(seen.args.slice(0, 2)).toEqual(['exec', '-']);
    expect(seen.args).toContain('features.shell_tool=false');
    expect(seen.args).not.toContain('--model');
    expect(seen.input).toContain('rules');
    expect(seen.input).toContain(ask.user);
    expect(seen.env).toMatchObject({ OPENAI_API_KEY: null, CODEX_API_KEY: 'sk-codex' });
    expect(res.model).toBe('codex/default');
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 3, cachedTokens: 4, estimated: false });
  });

  it('reports what went wrong', async () => {
    vi.stubEnv('Q_ACE_CODEX_PATH', fakeTool('codex', `console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Not logged in' } })); process.exitCode = 1;`));
    await expect(createProvider({ provider: 'codex', model: 'default' }).complete(ask)).rejects.toThrow(/Not logged in.*codex login/);
  });
});

describe('copilot provider', () => {
  it('sends the prompt on stdin, excludes the tools and keeps GITHUB_TOKEN out', async () => {
    vi.stubEnv('Q_ACE_COPILOT_PATH', fakeTool('copilot', 'console.log(JSON.stringify(seen));'));
    vi.stubEnv('GITHUB_TOKEN', 'ghp_something-else');
    vi.stubEnv('COPILOT_GITHUB_TOKEN', 'github_pat_copilot');
    const res = await createProvider({ provider: 'copilot', model: 'claude-sonnet-5.5' }).complete(ask);
    const seen = JSON.parse(res.text) as Seen;
    expect(seen.input).toContain(ask.user);
    expect(seen.args.find((a) => a.startsWith('--excluded-tools='))).toContain('powershell');
    expect(seen.args).toContain('--model=claude-sonnet-5.5');
    expect(seen.args.join(' ')).not.toContain('--allow');
    expect(seen.env).toMatchObject({ GITHUB_TOKEN: null, COPILOT_GITHUB_TOKEN: 'github_pat_copilot' });
    expect(res.usage.estimated).toBe(true);
  });

  it('is not fooled by the stand-in that VS Code puts on PATH', () => {
    const shim = join(dir, 'copilot-shim');
    mkdirSync(shim, { recursive: true });
    writeFileSync(join(shim, process.platform === 'win32' ? 'copilot.exe' : 'copilot'), '');
    const find = (skipDirs?: RegExp) => findExecutable('copilot', { pathVar: 'NONE', env: { PATH: [shim].join(delimiter) }, home: shim, ...(skipDirs ? { skipDirs } : {}) });
    expect(find()).toBeDefined();
    expect(find(/copilot-shim/)).toBeUndefined();
  });
});

describe('kiro provider', () => {
  it('gives Kiro an agent with no tools and cleans its output', async () => {
    vi.stubEnv('Q_ACE_KIRO_PATH', fakeTool('kiro-cli', `process.stdout.write('\\u001b[32m> \\u001b[0m' + JSON.stringify(seen));`));
    const res = await createProvider({ provider: 'kiro', model: 'default' }).complete(ask);
    const seen = JSON.parse(res.text) as Seen;
    expect(seen.args).toEqual(['chat', '--no-interactive', '--agent', 'q-ace', '--wrap', 'never']);
    expect(seen.agent!.tools).toEqual([]);
    expect(seen.agent!.prompt).toContain('rules');
    expect(seen.input).toBe(ask.user);
  });
});

describe('openrouter provider', () => {
  it('calls OpenRouter with its own key, whatever Q_ACE_BASE_URL says', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
    await createProvider({ provider: 'openrouter', model: 'openrouter/auto', apiKey: 'sk-or-1', baseUrl: 'https://elsewhere.example' }).complete(ask);
    expect(calls[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0]!.headers.authorization).toBe('Bearer sk-or-1');
  });

  it('needs a key', () => {
    expect(() => createProvider({ provider: 'openrouter', model: 'openrouter/auto' })).toThrow(/No API key/);
  });
});

describe('configuration', () => {
  it.each(['codex', 'copilot', 'kiro'] as ProviderName[])('%s needs no key and no model', (name) => {
    vi.stubEnv('Q_ACE_PROVIDER', name);
    vi.stubEnv('Q_ACE_MODEL', '');
    expect(providerConfig(loadConfig(dir))).toMatchObject({ provider: name, model: 'default', apiKey: undefined });
  });

  it('says how to install a missing tool', () => {
    vi.stubEnv('Q_ACE_KIRO_PATH', join(dir, 'nope'));
    expect(() => createProvider({ provider: 'kiro', model: 'default' })).toThrow(/Kiro was not found.*kiro-cli login/);
  });
});
