import { agentCli, TOOL_DEFAULT } from './agent-clis.js';
import { claudeCode } from './claude-code.js';
import { LLMError } from './error.js';
import type { LLMProvider, LLMRequest, LLMResponse } from './types.js';

export { LLMError };

export type ProviderName = 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'openai-compatible' | 'claude-code' | 'codex' | 'copilot' | 'kiro';

export interface ProviderConfig {
  provider: ProviderName;
  model: string;
  apiKey?: string | undefined;
  /** Required for openai-compatible (Ollama, LM Studio, OpenRouter, Azure...). */
  baseUrl?: string | undefined;
  timeoutMs?: number | undefined;
}

export const DEFAULT_MODELS: Record<Exclude<ProviderName, 'openai-compatible'>, string> = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-5-mini',
  gemini: 'gemini-3.5-flash-lite',
  openrouter: 'openrouter/auto',
  'claude-code': 'claude-sonnet-5-5',
  // What these offer depends on the plan, so the tool picks unless Q_ACE_MODEL is set.
  codex: TOOL_DEFAULT,
  copilot: TOOL_DEFAULT,
  kiro: TOOL_DEFAULT,
};

type Json = Record<string, unknown>;

async function postJson(url: string, headers: Record<string, string>, body: Json, timeoutMs: number): Promise<Json> {
  let lastError: LLMError | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      lastError = new LLMError(`network error: ${(e as Error).message}`, 503);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return (await res.json()) as Json;
    const detail = (await res.text()).slice(0, 500);
    lastError = new LLMError(`${res.status} ${res.statusText}: ${detail}`, res.status);
    if (res.status !== 429 && res.status < 500) break; // not retryable (bad key, bad request...)
    const retryAfter = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 1000 * 2 ** attempt);
  }
  throw lastError ?? new LLMError('request failed');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});

function anthropic(cfg: ProviderConfig): LLMProvider {
  return {
    id: `anthropic:${cfg.model}`,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      const data = await postJson(
        'https://api.anthropic.com/v1/messages',
        { 'x-api-key': cfg.apiKey ?? '', 'anthropic-version': '2023-06-01' },
        {
          model: cfg.model,
          max_tokens: req.maxTokens ?? 2048,
          system: req.cacheSystem
            ? [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }]
            : req.system,
          messages: [{ role: 'user', content: req.user }],
        },
        cfg.timeoutMs ?? 60000,
      );
      const content = Array.isArray(data.content) ? (data.content as Json[]) : [];
      const text = content.map((c) => (typeof c.text === 'string' ? c.text : '')).join('');
      const u = obj(data.usage);
      const cached = num(u.cache_read_input_tokens);
      return {
        text,
        model: cfg.model,
        usage: {
          inputTokens: num(u.input_tokens) + cached + num(u.cache_creation_input_tokens),
          outputTokens: num(u.output_tokens),
          cachedTokens: cached,
          estimated: false,
        },
      };
    },
  };
}

function openai(cfg: ProviderConfig, compatible: boolean, defaultBase = 'https://api.openai.com/v1'): LLMProvider {
  const base = (cfg.baseUrl ?? defaultBase).replace(/\/+$/, '');
  return {
    id: `${cfg.provider}:${cfg.model}`,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      const body: Json = {
        model: cfg.model,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
      };
      if (req.jsonMode) body.response_format = { type: 'json_object' };
      if (req.maxTokens) body[compatible ? 'max_tokens' : 'max_completion_tokens'] = req.maxTokens;
      const data = await postJson(
        `${base}/chat/completions`,
        cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
        body,
        cfg.timeoutMs ?? 60000,
      );
      const choice = obj(Array.isArray(data.choices) ? data.choices[0] : undefined);
      const text = String(obj(choice.message).content ?? '');
      const u = obj(data.usage);
      return {
        text,
        model: cfg.model,
        usage: {
          inputTokens: num(u.prompt_tokens),
          outputTokens: num(u.completion_tokens),
          cachedTokens: num(obj(u.prompt_tokens_details).cached_tokens),
          estimated: false,
        },
      };
    },
  };
}

function gemini(cfg: ProviderConfig): LLMProvider {
  return {
    id: `gemini:${cfg.model}`,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      const generationConfig: Json = {};
      if (req.jsonMode) generationConfig.responseMimeType = 'application/json';
      if (req.maxTokens) generationConfig.maxOutputTokens = req.maxTokens;
      const data = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`,
        { 'x-goog-api-key': cfg.apiKey ?? '' },
        {
          systemInstruction: { parts: [{ text: req.system }] },
          contents: [{ role: 'user', parts: [{ text: req.user }] }],
          generationConfig,
        },
        cfg.timeoutMs ?? 60000,
      );
      const cand = obj(Array.isArray(data.candidates) ? data.candidates[0] : undefined);
      const parts = obj(cand.content).parts;
      const text = Array.isArray(parts) ? (parts as Json[]).map((p) => (typeof p.text === 'string' ? p.text : '')).join('') : '';
      const u = obj(data.usageMetadata);
      return {
        text,
        model: cfg.model,
        usage: {
          inputTokens: num(u.promptTokenCount),
          // Gemini bills its internal thinking tokens as output but reports them separately.
          outputTokens: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount),
          cachedTokens: num(u.cachedContentTokenCount),
          estimated: false,
        },
      };
    },
  };
}

export function createProvider(cfg: ProviderConfig): LLMProvider {
  // These run an installed command line tool, which uses its own login (or a key it reads from the environment).
  if (cfg.provider === 'claude-code') return claudeCode(cfg);
  if (cfg.provider === 'codex' || cfg.provider === 'copilot' || cfg.provider === 'kiro') return agentCli(cfg.provider, cfg);
  if (cfg.provider !== 'openai-compatible' && !cfg.apiKey?.trim()) {
    throw new LLMError(`No API key for provider "${cfg.provider}". Set it in the environment (see .env.example).`, 400);
  }
  switch (cfg.provider) {
    case 'anthropic':
      return anthropic(cfg);
    case 'openai':
      return openai(cfg, false);
    case 'openai-compatible':
      if (!cfg.baseUrl) throw new LLMError('openai-compatible needs Q_ACE_BASE_URL in .env.', 400);
      return openai(cfg, true);
    case 'gemini':
      return gemini(cfg);
    case 'openrouter':
      // The base URL is fixed: Q_ACE_BASE_URL belongs to openai-compatible and must not receive this key.
      return openai({ ...cfg, baseUrl: undefined }, true, 'https://openrouter.ai/api/v1');
  }
}

/** Pulls the first JSON object out of a model reply, tolerating code fences and surrounding prose. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const candidate = fenced ?? text;
  const braces = candidate.indexOf('{');
  const brackets = candidate.indexOf('[');
  // A reply that is a bare array (starts with "[" before any "{") is parsed as an array.
  const isArray = brackets >= 0 && (braces < 0 || brackets < braces);
  const start = isArray ? brackets : braces;
  const end = candidate.lastIndexOf(isArray ? ']' : '}');
  if (start < 0 || end <= start) throw new Error('reply contains no JSON object');
  return JSON.parse(candidate.slice(start, end + 1));
}
