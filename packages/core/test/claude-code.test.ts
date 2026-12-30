import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { providerConfig, loadConfig } from '../src/config.js';
import { findClaude, parseClaudeResult } from '../src/llm/claude-code.js';
import { createProvider } from '../src/llm/providers.js';

// A folder with a space in its name, as "C:\Program Files" would be.
const dir = mkdtempSync(join(tmpdir(), 'q-ace claude '));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

/** A stand-in for the claude executable that answers with what it received. */
function fakeClaude(): string {
  const script = join(dir, 'fake.mjs');
  writeFileSync(
    script,
    `let input = '';
process.stdin.setEncoding('utf8').on('data', (d) => (input += d)).on('end', () => {
  const seen = { args: process.argv.slice(2), input, apiKey: process.env.ANTHROPIC_API_KEY ?? null };
  console.log(JSON.stringify({ is_error: false, result: JSON.stringify(seen), usage: { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 } }));
});
`,
  );
  if (process.platform === 'win32') {
    const path = join(dir, 'claude.cmd');
    writeFileSync(path, `@"${process.execPath}" "${script}" %*\r\n`);
    return path;
  }
  const path = join(dir, 'claude');
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('claude-code provider', () => {
  it('sends the prompt on stdin, disables tools and never passes the API key on', async () => {
    vi.stubEnv('Q_ACE_CLAUDE_PATH', fakeClaude());
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-should-not-leak');
    const provider = createProvider({ provider: 'claude-code', model: 'claude-sonnet-5-5' });
    const res = await provider.complete({ system: 'rules', user: 'שלום "world" & more', jsonMode: true });
    const seen = JSON.parse(res.text) as { args: string[]; input: string; apiKey: string | null };
    expect(seen.input).toBe('שלום "world" & more');
    expect(seen.apiKey).toBeNull();
    expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('');
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe('claude-sonnet-5-5');
    expect(res.model).toBe('claude-code/claude-sonnet-5-5');
    expect(res.usage).toEqual({ inputTokens: 7, outputTokens: 3, cachedTokens: 2, estimated: false });
  });

  it('needs no API key in the configuration', () => {
    vi.stubEnv('Q_ACE_PROVIDER', 'claude-code');
    vi.stubEnv('Q_ACE_MODEL', '');
    expect(providerConfig(loadConfig(dir))).toMatchObject({ provider: 'claude-code', model: 'claude-sonnet-5-5', apiKey: undefined });
  });

  it('says how to fix a missing executable', () => {
    vi.stubEnv('Q_ACE_CLAUDE_PATH', join(dir, 'nope'));
    expect(findClaude()).toBeUndefined();
    expect(() => createProvider({ provider: 'claude-code', model: 'sonnet' })).toThrow(/Claude Code was not found/);
  });

  it('refuses a model name that could break the command line', () => {
    vi.stubEnv('Q_ACE_CLAUDE_PATH', fakeClaude());
    expect(() => createProvider({ provider: 'claude-code', model: 'x" & calc' })).toThrow(/Invalid model name/);
  });

  it('turns failures into errors with a useful status', () => {
    const fail = (stdout: string, stderr = '') => () => parseClaudeResult({ code: 1, stdout, stderr }, 'm');
    expect(fail(JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' }))).toThrow(/log in with your subscription/);
    expect(fail('', "error: unknown option '--safe-mode'")).toThrow(/unknown option/);
    try {
      fail(JSON.stringify({ is_error: true, result: 'You have hit your usage limit' }))();
    } catch (e) {
      expect(e).toMatchObject({ status: 429 });
    }
    expect.assertions(3);
  });
});
