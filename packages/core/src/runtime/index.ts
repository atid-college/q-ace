/**
 * `@q-ace-dev/cli/runtime`: the only Q-Ace module imported by generated test code.
 * Keep it tiny and dependency-free.
 */

type Data = Record<string, unknown>;

/**
 * Replaces `{{name}}` and `{{user.email}}` placeholders with values from `data`.
 * Unknown placeholders throw, so a typo in YAML fails loudly instead of typing "undefined".
 */
export function interpolate(template: string, data: Data): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    let value: unknown = data;
    for (const key of path.split('.')) {
      if (value === null || typeof value !== 'object' || !(key in value)) {
        throw new Error(`Q-Ace: no data value for "{{${path}}}"`);
      }
      value = (value as Data)[key];
    }
    return String(value);
  });
}

/** Reads a required environment variable (secrets and URLs are never written into generated code). */
export function env(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Q-Ace: environment variable ${name} is not set. Add it to the project's .env file (in the UI: Settings).`);
  return value;
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A declarative network mock (see `mocks` in a suite). */
export interface MockDef {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  status?: number;
  json?: unknown;
  body?: string;
  delayMs?: number;
}

interface RouteLike {
  request(): { method(): string };
  fulfill(o: { status: number; contentType?: string; body: string }): Promise<void>;
  fallback(): Promise<void>;
}
interface PageLike {
  route(url: string, handler: (route: RouteLike) => Promise<void>): Promise<unknown>;
}

/** Installs mocks with `page.route()`. A path such as "/api/users" matches on any host. */
export async function mockRoutes(page: PageLike, mocks: MockDef[]): Promise<void> {
  for (const m of mocks) {
    const pattern = m.url.startsWith('/') ? `**${m.url}` : m.url;
    await page.route(pattern, async (route) => {
      if (route.request().method() !== (m.method ?? 'GET')) return route.fallback();
      if (m.delayMs) await new Promise((r) => setTimeout(r, m.delayMs));
      const json = m.json !== undefined;
      return route.fulfill({ status: m.status ?? 200, ...(json ? { contentType: 'application/json' } : {}), body: json ? JSON.stringify(m.json) : (m.body ?? '') });
    });
  }
}

// ---------- In-run healing (opt-in: `inRunHeal: true` in q-ace.config.json) ----------

/** Annotation type under which a healed locator is reported (Playwright keeps it in every report). */
export const HEAL_ANNOTATION = 'q-ace-healed';

/** Starts the failure message of a test that was healed by the LLM while `llmHeal.onHeal` is `fail`. */
export const LLM_HEAL_MARK = 'Q-Ace: healed by the LLM during the run';

interface ActOptions {
  timeout: number;
}
interface HealLocator {
  click(o?: ActOptions): Promise<void>;
  dblclick(o?: ActOptions): Promise<void>;
  hover(o?: ActOptions): Promise<void>;
  check(o?: ActOptions): Promise<void>;
  uncheck(o?: ActOptions): Promise<void>;
  fill(value: string, o?: ActOptions): Promise<void>;
  selectOption(value: string, o?: ActOptions): Promise<unknown>;
  press(key: string, o?: ActOptions): Promise<void>;
}

/** Only a locator problem (nothing found, several found, not actionable in time) may be healed; assertions never go through here. */
const LOCATOR_ERROR = /Timeout \d+ms exceeded|strict mode violation|waiting for (getBy|locator)|resolved to \d+ elements/i;

async function reportHeal(ref: string, used: number): Promise<void> {
  try {
    const { test } = (await import('@playwright/test')) as { test: { info(): { annotations: Array<{ type: string; description?: string }> } } };
    test.info().annotations.push({ type: HEAL_ANNOTATION, description: JSON.stringify({ ref, used }) });
  } catch {
    console.warn(`q-ace: healed ${ref} with fallback ${used}, but it could not be recorded (is @playwright/test resolvable from q-ace?)`);
  }
}

/**
 * The action of a step with in-run healing. The primary locator gets `Q_ACE_HEAL_PRIMARY_MS` (default 5000);
 * if it fails as a locator problem, each stored fallback is tried in order (`Q_ACE_HEAL_FALLBACK_MS`, default 3000), and then,
 * only when LLM healing is turned on, an LLM is asked for the element. What works lets the test go on and the use is recorded
 * as an annotation, to be reviewed. If nothing works the primary's own error is thrown. Without LLM healing there is no LLM and
 * no network. `ref` is `<step hash>:<index of the action in the lock entry>`.
 */
export function withFallbacks<L extends HealLocator>(primary: L, fallbacks: L[], ref: string) {
  const primaryMs = Number(process.env.Q_ACE_HEAL_PRIMARY_MS) || 5000;
  const fallbackMs = Number(process.env.Q_ACE_HEAL_FALLBACK_MS) || 3000;
  // Loaded only when needed, so this module stays tiny.
  const llm = () => import('../inrun-llm.js');
  const run = async (act: (l: L, o?: ActOptions) => Promise<unknown>): Promise<void> => {
    // With nothing to fall back on, the action keeps Playwright's own timeout.
    const canHeal = fallbacks.length > 0 || (await llm()).llmHealOn();
    try {
      await act(primary, canHeal ? { timeout: primaryMs } : undefined);
      return;
    } catch (error) {
      if (!canHeal || !LOCATOR_ERROR.test(error instanceof Error ? error.message : String(error))) throw error;
      for (let i = 0; i < fallbacks.length; i++) {
        try {
          await act(fallbacks[i]!, { timeout: fallbackMs });
        } catch {
          continue;
        }
        await reportHeal(ref, i);
        return;
      }
      if (await (await llm()).healWithLlm({ locator: primary, ref, act: (l) => act(l as L, { timeout: fallbackMs }) })) return;
      throw error;
    }
  };
  return {
    click: () => run((l, o) => l.click(o)),
    dblclick: () => run((l, o) => l.dblclick(o)),
    hover: () => run((l, o) => l.hover(o)),
    check: () => run((l, o) => l.check(o)),
    uncheck: () => run((l, o) => l.uncheck(o)),
    fill: (value: string) => run((l, o) => l.fill(value, o)),
    selectOption: (value: string) => run((l, o) => l.selectOption(value, o)),
    press: (key: string) => run((l, o) => l.press(key, o)),
  };
}

/** Reads `user.name` or `items.0.id` from parsed JSON; undefined when any part is missing. */
export function jsonPath(value: unknown, path: string): unknown {
  let cur = value;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !(key in (cur as object))) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}
