// LLM calls through the command line tools of Codex, GitHub Copilot and Kiro. Each uses the login saved on this
// machine, or a key from the environment. One process per call.
// The prompt contains text from the application under test, so every tool the agent has is turned off.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approxTokens } from '../usage.js';
import { checkModelName, cliError, findExecutable, inEmptyDir, runCli, withoutEnv, type Exit } from './cli.js';
import { LLMError } from './error.js';
import type { LLMProvider, LLMRequest, LLMResponse } from './types.js';

/** As a model name: let the tool use its own default. */
export const TOOL_DEFAULT = 'default';

interface AgentConfig {
  model: string;
  timeoutMs?: number | undefined;
}

interface Agent {
  id: 'codex' | 'copilot' | 'kiro';
  label: string;
  command: string;
  pathVar: string;
  install: string;
  loginHint: string;
  skipDirs?: RegExp;
  /** Prepares the empty working folder and returns what to run in it. */
  prepare(dir: string, req: LLMRequest, model: string | undefined): { args: string[]; input: string; env: NodeJS.ProcessEnv };
  read(exit: Exit, input: string, model: string): LLMResponse;
}

const instructions = (req: LLMRequest) => (req.jsonMode ? `${req.system}\n\nReply with the JSON only, with no other text.` : req.system);
const onePrompt = (req: LLMRequest) => `${instructions(req)}\n\nDo not use any tools. Answer from this message only.\n\n---\n\n${req.user}`;

/** For a tool that does not report token numbers. */
const estimated = (text: string, input: string, model: string): LLMResponse => ({
  text,
  model,
  usage: { inputTokens: approxTokens(input), outputTokens: approxTokens(text), cachedTokens: 0, estimated: true },
});

const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

const codex: Agent = {
  id: 'codex',
  label: 'Codex',
  command: 'codex',
  pathVar: 'Q_ACE_CODEX_PATH',
  install: 'Install it with "npm install -g @openai/codex" and run "codex login"',
  loginHint: 'Run "codex login" in a terminal, or set CODEX_API_KEY in .env.',
  prepare(_dir, req, model) {
    return {
      args: [
        'exec', '-',
        '--json',
        '--sandbox', 'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '--ignore-user-config',
        '-c', 'features.shell_tool=false',
        '-c', 'web_search=disabled',
        ...(model ? ['--model', model] : []),
      ],
      input: onePrompt(req),
      // OPENAI_API_KEY belongs to the "openai" provider: passing it on could bill the API instead of the subscription.
      env: withoutEnv(['OPENAI_API_KEY']),
    };
  },
  /** `--json` prints one event per line. */
  read(exit, input, model) {
    let text: string | undefined;
    let usage: Record<string, unknown> | undefined;
    const errors: string[] = [];
    for (const line of exit.stdout.split('\n')) {
      let event: { type?: string; item?: { type?: string; text?: unknown }; usage?: Record<string, unknown>; message?: unknown; error?: { message?: unknown } };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue;
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
      if (event.type === 'turn.completed') usage = event.usage;
      if (event.type === 'error' || event.type === 'turn.failed') errors.push(String(event.error?.message ?? event.message ?? ''));
    }
    if (text === undefined) throw cliError(this.label, errors.filter(Boolean).join('; ') || exit.stderr || exit.stdout || `exit code ${exit.code}`, this.loginHint);
    if (!usage) return estimated(text, input, model);
    return {
      text,
      model,
      usage: { inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens), cachedTokens: num(usage.cached_input_tokens), estimated: false },
    };
  },
};

// Every built-in tool of Copilot CLI: it has no single "no tools" switch.
const COPILOT_TOOLS =
  'bash,powershell,list_bash,list_powershell,read_bash,read_powershell,stop_bash,stop_powershell,write_bash,write_powershell,apply_patch,create,edit,view,list_agents,read_agent,task,write_agent,ask_user,glob,grep,rg,skill,web_fetch';

const copilot: Agent = {
  id: 'copilot',
  label: 'GitHub Copilot',
  command: 'copilot',
  pathVar: 'Q_ACE_COPILOT_PATH',
  install: 'Install it with "npm install -g @github/copilot" and run "copilot login"',
  loginHint: 'Run "copilot login" in a terminal, or set COPILOT_GITHUB_TOKEN in .env.',
  // VS Code puts a "copilot" on PATH that only offers to install the real one.
  skipDirs: /copilot-shim/i,
  prepare(_dir, req, model) {
    return {
      // No -p: the prompt comes on stdin. No --allow-* flag: whatever needs approval is refused.
      args: ['-s', '--no-ask-user', '--no-custom-instructions', '--disable-builtin-mcps', '--no-auto-update', `--excluded-tools=${COPILOT_TOOLS}`, ...(model ? [`--model=${model}`] : [])],
      input: onePrompt(req),
      // GH_TOKEN and GITHUB_TOKEN in a project .env are usually for something else and would replace the Copilot login.
      env: withoutEnv(['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_ALLOW_ALL'], { COPILOT_AUTO_UPDATE: 'false' }),
    };
  },
  read(exit, input, model) {
    const text = stripAnsi(exit.stdout).trim();
    if (exit.code !== 0 || !text) throw cliError(this.label, exit.stderr || text || `exit code ${exit.code}`, this.loginHint);
    return estimated(text, input, model);
  },
};

const kiro: Agent = {
  id: 'kiro',
  label: 'Kiro',
  command: 'kiro-cli',
  pathVar: 'Q_ACE_KIRO_PATH',
  install: 'Install the Kiro CLI (https://kiro.dev/docs/cli/) and run "kiro-cli login"',
  loginHint: 'Run "kiro-cli login" in a terminal, or set KIRO_API_KEY in .env.',
  prepare(dir, req, model) {
    // A custom agent in the working folder is how Kiro is told to have no tools.
    mkdirSync(join(dir, '.kiro', 'agents'), { recursive: true });
    const agent = { name: 'q-ace', description: 'Answers Q-Ace questions', prompt: instructions(req), tools: [], allowedTools: [], resources: [], includeMcpJson: false };
    writeFileSync(join(dir, '.kiro', 'agents', 'q-ace.json'), JSON.stringify(agent), 'utf8');
    return {
      args: ['chat', '--no-interactive', '--agent', 'q-ace', '--wrap', 'never', ...(model ? ['--model', model] : [])],
      input: req.user,
      env: withoutEnv([], { NO_COLOR: '1' }),
    };
  },
  read(exit, input, model) {
    const text = stripAnsi(exit.stdout).trim().replace(/^> /, '');
    if (exit.code !== 0 || !text) throw cliError(this.label, stripAnsi(exit.stderr) || text || `exit code ${exit.code}`, this.loginHint);
    return estimated(text, input, model);
  },
};

const AGENT_CLIS = { codex, copilot, kiro };

export function agentCli(id: Agent['id'], cfg: AgentConfig): LLMProvider {
  const agent = AGENT_CLIS[id];
  const path = findExecutable(agent.command, { pathVar: agent.pathVar, ...(agent.skipDirs ? { skipDirs: agent.skipDirs } : {}) });
  if (!path) throw new LLMError(`${agent.label} was not found. ${agent.install}, or set ${agent.pathVar} to the full path of the executable.`, 400);
  checkModelName(cfg.model);
  const model = cfg.model === TOOL_DEFAULT ? undefined : cfg.model;
  return {
    id: `${id}:${cfg.model}`,
    complete(req: LLMRequest): Promise<LLMResponse> {
      return inEmptyDir(async (dir) => {
        const { args, input, env } = agent.prepare(dir, req, model);
        const exit = await runCli(path, { label: agent.label, args, input, cwd: dir, env, timeoutMs: cfg.timeoutMs ?? 180000 });
        // For Kiro the instructions travel in a file, but they count as input too.
        return agent.read(exit, id === 'kiro' ? `${req.system}\n${input}` : input, `${id}/${cfg.model}`);
      });
    },
  };
}
