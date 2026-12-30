// Reads and edits the project's .env file for the Settings page. Comments, blank lines and the order of untouched lines are kept.

export interface SettingField {
  key: string;
  group: 'llm' | 'app' | 'heal';
  secret?: boolean;
  /** Fixed choices (rendered as a select). */
  options?: string[];
  numeric?: boolean;
}

/** The variables Q-Ace itself understands. Anything else in .env is shown as a custom variable. */
export const SETTING_FIELDS: SettingField[] = [
  { key: 'Q_ACE_PROVIDER', group: 'llm', options: ['gemini', 'anthropic', 'openai', 'openrouter', 'openai-compatible', 'claude-code', 'codex', 'copilot', 'kiro'] },
  { key: 'Q_ACE_MODEL', group: 'llm' },
  { key: 'Q_ACE_BASE_URL', group: 'llm' },
  { key: 'ANTHROPIC_API_KEY', group: 'llm', secret: true },
  { key: 'OPENAI_API_KEY', group: 'llm', secret: true },
  { key: 'GEMINI_API_KEY', group: 'llm', secret: true },
  { key: 'OPENROUTER_API_KEY', group: 'llm', secret: true },
  { key: 'Q_ACE_API_KEY', group: 'llm', secret: true },
  { key: 'CODEX_API_KEY', group: 'llm', secret: true },
  { key: 'COPILOT_GITHUB_TOKEN', group: 'llm', secret: true },
  { key: 'KIRO_API_KEY', group: 'llm', secret: true },
  { key: 'BASE_URL', group: 'app' },
  { key: 'PASSWORD', group: 'app', secret: true },
  { key: 'Q_ACE_HEAL_PRIMARY_MS', group: 'heal', numeric: true },
  { key: 'Q_ACE_HEAL_FALLBACK_MS', group: 'heal', numeric: true },
];

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
/** Variables that change how child processes load code or find programs: never written from the UI. */
const BLOCKED = new Set(['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'PATH', 'PATHEXT', 'COMSPEC', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'PLAYWRIGHT_BROWSERS_PATH']);

export const isValidKey = (key: string) => KEY_RE.test(key) && !BLOCKED.has(key.toUpperCase());
/** Names that probably hold a secret: their values are never sent to the browser. */
export const looksSecret = (key: string) => SETTING_FIELDS.find((f) => f.key === key)?.secret ?? /(KEY|SECRET|PASSWORD|PASS|TOKEN|CREDENTIAL)/i.test(key);

function parseValue(raw: string): string {
  const v = raw.trim();
  const q = v[0];
  if (q === '"' || q === "'" || q === '`') {
    const end = v.indexOf(q, 1);
    if (end > 0) {
      const inner = v.slice(1, end);
      return q === '"' ? inner.replace(/\\n/g, '\n') : inner;
    }
  }
  const hash = v.search(/\s#/);
  return (hash >= 0 ? v.slice(0, hash) : v).trim();
}

/** Variables of an .env source (the last assignment of a name wins, like in Node). */
export function parseEnv(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const m = LINE_RE.exec(line);
    if (m) out.set(m[1]!, parseValue(m[2]!));
  }
  return out;
}

/** Writes a value so Node's loadEnvFile (and parseEnv) read it back unchanged. Throws when that is impossible. */
export function formatValue(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('a value cannot contain a line break');
  if (value === '' || /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"') && !value.includes('\\n')) return `"${value}"`;
  if (!value.includes('`')) return '`' + value + '`';
  throw new Error('a value cannot contain all of the quote characters \' " and `');
}

/** Applies edits to the .env text: `set` replaces (or appends) assignments, `unset` removes them. */
export function editEnv(source: string, set: Record<string, string>, unset: string[]): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source === '' ? [] : source.split(/\r?\n/);
  const done = new Set<string>();
  const drop = new Set(unset);
  const out: string[] = [];
  for (const line of lines) {
    const m = LINE_RE.exec(line);
    const key = m?.[1];
    if (key === undefined) {
      out.push(line);
    } else if (drop.has(key)) {
      continue;
    } else if (Object.hasOwn(set, key)) {
      if (done.has(key)) continue; // a duplicate assignment: keep only the first, updated
      done.add(key);
      out.push(`${key}=${formatValue(set[key]!)}`);
    } else {
      out.push(line);
    }
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  for (const [key, value] of Object.entries(set)) if (!done.has(key)) out.push(`${key}=${formatValue(value)}`);
  return out.length === 0 ? '' : out.join(eol) + eol;
}
