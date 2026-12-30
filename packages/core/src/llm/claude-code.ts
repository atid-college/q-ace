// LLM calls through a locally installed Claude Code (`claude -p`), so they run on the user's Claude subscription
// instead of an API key. One process per call.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkModelName, cliError, findExecutable, inEmptyDir, runCli, withoutEnv, type Exit } from './cli.js';
import { LLMError } from './error.js';
import type { LLMProvider, LLMRequest, LLMResponse } from './types.js';

const NOT_FOUND =
  'Claude Code was not found. Install it, run "claude" once to log in, or set Q_ACE_CLAUDE_PATH to the full path of the executable.';
const LOGIN_HINT = 'Run "claude" in a terminal and log in with your subscription.';

// Credentials that would make Claude Code bill an API account instead of the subscription (a project .env often has
// ANTHROPIC_API_KEY), and variables a parent Claude Code session leaves behind. CLAUDE_CODE_OAUTH_TOKEN stays: it is
// how a subscription is used on a machine without a browser login.
const DROP_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_SIMPLE'];

export function findClaude(env: NodeJS.ProcessEnv = process.env, home?: string): string | undefined {
  return findExecutable('claude', { pathVar: 'Q_ACE_CLAUDE_PATH', env, ...(home ? { home } : {}) });
}

const num = (v: unknown) => (typeof v === 'number' ? v : 0);

/** Reads the `--output-format json` result of one call. */
export function parseClaudeResult(exit: Exit, model: string): LLMResponse {
  let data: Record<string, unknown> | undefined;
  try {
    data = JSON.parse(exit.stdout.trim()) as Record<string, unknown>;
  } catch {
    /* not JSON: report what the process printed */
  }
  if (!data || data.is_error || typeof data.result !== 'string') {
    const detail = String(data?.result || exit.stderr.trim() || exit.stdout.trim() || `exit code ${exit.code}`);
    throw cliError('Claude Code', detail, LOGIN_HINT, num(data?.api_error_status));
  }
  const u = (data.usage ?? {}) as Record<string, unknown>;
  const cached = num(u.cache_read_input_tokens);
  return {
    text: data.result,
    // The prefix says that these calls are not billed per token.
    model: `claude-code/${model}`,
    usage: {
      inputTokens: num(u.input_tokens) + cached + num(u.cache_creation_input_tokens),
      outputTokens: num(u.output_tokens),
      cachedTokens: cached,
      estimated: false,
    },
  };
}

export function claudeCode(cfg: { model: string; timeoutMs?: number | undefined }): LLMProvider {
  const path = findClaude();
  if (!path) throw new LLMError(NOT_FOUND, 400);
  checkModelName(cfg.model);
  return {
    id: `claude-code:${cfg.model}`,
    complete(req: LLMRequest): Promise<LLMResponse> {
      return inEmptyDir(async (dir) => {
        const system = join(dir, 'system.txt');
        writeFileSync(system, req.jsonMode ? `${req.system}\n\nReply with the JSON only, with no other text.` : req.system, 'utf8');
        const args = [
          '-p',
          '--output-format', 'json',
          '--model', cfg.model,
          '--system-prompt-file', system,
          // Page text goes into the prompt, so the model gets no tools, MCP servers, hooks or plugins.
          '--tools', '',
          '--strict-mcp-config',
          '--safe-mode',
          '--no-session-persistence',
        ];
        const exit = await runCli(path, { label: 'Claude Code', args, input: req.user, cwd: dir, env: withoutEnv(DROP_ENV), timeoutMs: cfg.timeoutMs ?? 180000 });
        return parseClaudeResult(exit, cfg.model);
      });
    },
  };
}
