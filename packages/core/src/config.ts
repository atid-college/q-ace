import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MODELS, type ProviderConfig, type ProviderName } from './llm/providers.js';

export interface QAceConfig {
  /** Folder (or file list) of YAML suites. */
  suitesDir: string;
  /** Where generated Playwright code is written. */
  outDir: string;
  lockFile: string;
  /** Fallback when a suite has no baseURL. May contain ${ENV_VAR}. */
  baseURL?: string;
  /** Attribute used by getByTestId. */
  testIdAttribute: string;
  /** Comes only from the environment / `.env` (Q_ACE_PROVIDER, Q_ACE_MODEL, Q_ACE_BASE_URL), never from q-ace.config.json. */
  llm: { provider: ProviderName; model?: string; baseUrl?: string };
  /**
   * In-run healing (opt-in): generated code tries a step's stored fallback locators during the run when the primary fails.
   * Changing it needs `q-ace compile` again (no LLM calls: the lock file already holds the fallbacks).
   */
  inRunHeal?: boolean;
  /**
   * LLM healing during the run (opt-in, also turns on in-run healing): when no stored locator works, an LLM is asked for the
   * element. `onHeal`: the result of such a test (default `pass`, marked healed). Off in CI unless `inCI`. Needs `q-ace compile`
   * after turning it on.
   */
  llmHeal?: { enabled?: boolean; onHeal?: 'pass' | 'fail'; inCI?: boolean; maxPerRun?: number };
  /**
   * `standard` (default, also accepted as `flat`) writes locators inline; `pom` (POM-lite) writes one page class per page into `<outDir>/pages`.
   * Changing it needs `q-ace compile` again (no LLM calls).
   */
  codeStyle?: 'standard' | 'flat' | 'pom';
  /** Run history database (v0.6). */
  history?: {
    path?: string;
    keep?: number;
    /** Newest runs that keep a copy of their Playwright report and traces (default 20, 0 turns it off). */
    artifacts?: number;
  };
}

const DEFAULTS: Omit<QAceConfig, 'llm'> = {
  suitesDir: 'suites',
  outDir: 'tests/generated',
  lockFile: 'q-ace.lock.json',
  testIdAttribute: 'data-testid',
};

const KEY_ENV: Record<ProviderName, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  'openai-compatible': 'Q_ACE_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  // No key needed: these use the login of the installed tool. The tools read CODEX_API_KEY, COPILOT_GITHUB_TOKEN and
  // KIRO_API_KEY themselves when someone prefers a key.
  'claude-code': '',
  codex: '',
  copilot: '',
  kiro: '',
};

export const CONFIG_FILE = 'q-ace.config.json';

let warnedOldLlm = false;

/** Older projects set the LLM in q-ace.config.json. Say what to move, once, instead of silently using another provider. */
function warnOldLlm(llm: Partial<QAceConfig['llm']>): void {
  if (warnedOldLlm) return;
  warnedOldLlm = true;
  const lines = [
    llm.provider && `Q_ACE_PROVIDER=${llm.provider}`,
    llm.model && `Q_ACE_MODEL=${llm.model}`,
    llm.baseUrl && `Q_ACE_BASE_URL=${llm.baseUrl}`,
  ].filter(Boolean);
  console.warn(`${CONFIG_FILE}: "llm" is no longer read. Delete it${lines.length ? ` and put this in .env: ${lines.join('  ')}` : ''}`);
}

/** Loads `.env` (if present) and q-ace.config.json. The LLM settings and API keys come only from the environment. */
export function loadConfig(cwd: string): QAceConfig {
  const envFile = join(cwd, '.env');
  if (existsSync(envFile)) {
    try {
      process.loadEnvFile(envFile);
    } catch {
      /* a malformed .env should not stop the CLI */
    }
  }
  let fileCfg: Partial<QAceConfig> = {};
  const path = join(cwd, CONFIG_FILE);
  if (existsSync(path)) {
    try {
      fileCfg = JSON.parse(readFileSync(path, 'utf8')) as Partial<QAceConfig>;
    } catch (e) {
      throw new Error(`${CONFIG_FILE}: ${(e as Error).message}`);
    }
  }
  const { llm: oldLlm, ...rest } = fileCfg;
  if (oldLlm) warnOldLlm(oldLlm);
  const e = process.env;
  const cfg: QAceConfig = { ...DEFAULTS, ...rest, llm: { provider: (e.Q_ACE_PROVIDER || 'gemini') as ProviderName } };
  if (e.Q_ACE_MODEL) cfg.llm.model = e.Q_ACE_MODEL;
  if (e.Q_ACE_BASE_URL) cfg.llm.baseUrl = e.Q_ACE_BASE_URL;
  if (cfg.codeStyle !== undefined && !['standard', 'flat', 'pom'].includes(cfg.codeStyle)) {
    throw new Error(`${CONFIG_FILE}: "codeStyle" must be "standard" or "pom"`);
  }
  const llmHeal = cfg.llmHeal;
  if (llmHeal?.onHeal !== undefined && !['pass', 'fail'].includes(llmHeal.onHeal)) {
    throw new Error(`${CONFIG_FILE}: "llmHeal.onHeal" must be "pass" or "fail"`);
  }
  if (llmHeal?.maxPerRun !== undefined && !(Number.isInteger(llmHeal.maxPerRun) && llmHeal.maxPerRun > 0)) {
    throw new Error(`${CONFIG_FILE}: "llmHeal.maxPerRun" must be a positive whole number`);
  }
  return cfg;
}

/** Whether generated actions go through `withFallbacks`. */
export const healsInRun = (cfg: QAceConfig) => cfg.inRunHeal === true || cfg.llmHeal?.enabled === true;

/** Builds the provider settings, or explains what is missing. */
export function providerConfig(cfg: QAceConfig): ProviderConfig {
  const name = cfg.llm.provider;
  if (!(name in KEY_ENV)) {
    throw new Error(`Unknown LLM provider "${name}". Use ${Object.keys(KEY_ENV).join(', ')}.`);
  }
  const model = cfg.llm.model ?? (name === 'openai-compatible' ? undefined : DEFAULT_MODELS[name]);
  if (!model) throw new Error('openai-compatible needs Q_ACE_MODEL in .env.');
  return { provider: name, model, apiKey: KEY_ENV[name] ? process.env[KEY_ENV[name]] : undefined, baseUrl: cfg.llm.baseUrl };
}

export const apiKeyVariable = (name: ProviderName) => KEY_ENV[name];
