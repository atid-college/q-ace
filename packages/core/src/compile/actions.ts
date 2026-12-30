import { expect, type Locator, type Page } from '@playwright/test';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ApiCall } from '../schema.js';
import { jsonPath } from '../runtime/index.js';
import { q, specToCode, specToLocator, type ElementTarget, type LocatorSpec } from './locator.js';

// ---------- What the LLM returns (refs point into the ARIA snapshot it was shown) ----------

const ref = z.string().regex(/^(f\d+)?e\d+$/,'ref must look like "e12"');

export const RawAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('goto'), url: z.string().min(1) }),
  z.object({ type: z.enum(['click', 'dblclick', 'check', 'uncheck', 'hover']), ref }),
  z.object({ type: z.enum(['fill', 'select']), ref, value: z.string() }),
  z.object({ type: z.literal('press'), ref: ref.optional(), key: z.string().min(1) }),
]);
export type RawAction = z.infer<typeof RawAction>;

export const RawActions = z.union([
  z.object({ actions: z.array(RawAction).min(1) }),
  z.object({ cannot: z.string().min(1) }),
]);

/** Every assertion says which expected result (1-based) it checks, so skipped or invented checks can be detected. */
const forIndex = z.number().int().min(1);

export const RawAssertion = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['visible', 'hidden', 'checked', 'enabled', 'disabled']), ref: ref.optional(), text: z.string().optional(), for: forIndex }),
  z.object({ type: z.enum(['text', 'value']), ref, value: z.string(), for: forIndex }),
  z.object({ type: z.enum(['url', 'title']), value: z.string(), match: z.enum(['contains', 'exact']).default('contains'), for: forIndex }),
]);
export type RawAssertion = z.infer<typeof RawAssertion>;

export const RawAssertions = z.union([
  z.object({ assertions: z.array(RawAssertion).min(1) }),
  z.object({ cannot: z.string().min(1) }),
]);

// ---------- What is stored in the lock file (locators instead of refs) ----------

export type CompiledAction =
  | { type: 'api'; call: ApiCall }
  | { type: 'goto'; url: string }
  | { type: 'click' | 'dblclick' | 'check' | 'uncheck' | 'hover'; target: ElementTarget }
  | { type: 'fill' | 'select'; target: ElementTarget; value: string }
  | { type: 'press'; target?: ElementTarget; key: string }
  | { type: 'expect'; kind: 'visible' | 'hidden' | 'checked' | 'enabled' | 'disabled'; target: ElementTarget }
  | { type: 'expect'; kind: 'text' | 'value'; target: ElementTarget; value: string }
  | { type: 'expect'; kind: 'textVisible' | 'textHidden'; value: string }
  | { type: 'expect'; kind: 'url' | 'title'; value: string; match: 'contains' | 'exact' };

/** Values used while compiling: the first data row and the real environment variables. */
export interface ValueContext {
  data: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  /** Secret values by name (see redactSecrets): saved API values with names like token or password are added here. */
  secrets?: Record<string, string>;
}

const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Resolves `{{data}}` and `${ENV}` placeholders to real values (used only inside the local browser). */
export function resolveValue(value: string, ctx: ValueContext): string {
  return value.replace(PLACEHOLDER, (_m, dataPath: string | undefined, envName: string | undefined) => {
    if (envName) {
      const v = ctx.env[envName];
      if (v === undefined) throw new Error(`environment variable ${envName} is not set. Add it to the project's .env file (in the UI: Settings).`);
      return v;
    }
    let cur: unknown = ctx.data;
    for (const key of (dataPath as string).split('.')) {
      if (cur === null || typeof cur !== 'object' || !(key in cur)) throw new Error(`no data value for {{${dataPath}}}`);
      cur = (cur as Record<string, unknown>)[key];
    }
    return String(cur);
  });
}

/** Names of `${ENV}` variables a string refers to. */
export function envRefs(value: string): string[] {
  return [...value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
}

/** JS expression that rebuilds `value` at test time (data from `data`, secrets from the environment). */
export function valueExpr(value: string): string {
  const parts: string[] = [];
  let last = 0;
  for (const m of value.matchAll(PLACEHOLDER)) {
    if (m.index > last) parts.push(q(value.slice(last, m.index)));
    parts.push(m[2] ? `env(${q(m[2])})` : `interpolate(${q(m[0])}, data)`);
    last = m.index + m[0].length;
  }
  if (last < value.length) parts.push(q(value.slice(last)));
  if (parts.length === 0) return q('');
  return parts.length === 1 ? parts[0]! : parts.join(' + ');
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isMatcher = (v: unknown): v is { exists?: boolean; contains?: unknown } => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && (keys[0] === 'exists' || keys[0] === 'contains');
};

const SECRET_NAME = /pass(word)?|secret|token|key/i;

/** Performs an API step with `page.request` and checks the response; throws a readable error on a mismatch. */
async function runApi(page: Page, call: ApiCall, ctx: ValueContext): Promise<void> {
  const r = (v: string) => resolveValue(v, ctx);
  const deep = (v: unknown): unknown =>
    typeof v === 'string' ? r(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
  const url = r(call.url);
  const what = `API ${call.method} ${url}`;
  const res = await page.request.fetch(url, {
    method: call.method,
    ...(call.headers ? { headers: Object.fromEntries(Object.entries(call.headers).map(([k, v]) => [k, r(v)])) } : {}),
    ...(call.json !== undefined ? { data: deep(call.json) } : call.body !== undefined ? { data: r(call.body) } : {}),
  });
  const status = res.status();
  const want = call.expect.status;
  const okStatus = typeof want === 'number' ? status === want : status >= Number(want[0]) * 100 && status < Number(want[0]) * 100 + 100;
  if (!okStatus) throw new Error(`${what}: expected status ${String(want)}, got ${status}`);
  for (const [name, text] of Object.entries(call.expect.headers ?? {})) {
    const got = res.headers()[name.toLowerCase()] ?? '';
    if (!got.includes(r(text))) throw new Error(`${what}: expected header ${name} to contain "${r(text)}", got "${got}"`);
  }
  const needsBody = Object.keys(call.expect.json ?? {}).length > 0 || Object.keys(call.save ?? {}).length > 0;
  const body: unknown = needsBody ? await res.json().catch(() => { throw new Error(`${what}: the response is not JSON`); }) : undefined;
  for (const [path, want] of Object.entries(call.expect.json ?? {})) {
    const got = jsonPath(body, path);
    if (isMatcher(want)) {
      if ('exists' in want && (got !== undefined) !== want.exists) throw new Error(`${what}: expected ${path} ${want.exists ? 'to exist' : 'to be missing'}`);
      if ('contains' in want) {
        const needle = typeof want.contains === 'string' ? r(want.contains) : want.contains;
        const has = typeof got === 'string' ? got.includes(String(needle)) : Array.isArray(got) && got.some((x) => isDeepStrictEqual(x, needle));
        if (!has) throw new Error(`${what}: expected ${path} to contain ${JSON.stringify(needle)}, got ${JSON.stringify(got)}`);
      }
    } else if (!isDeepStrictEqual(got, deep(want))) throw new Error(`${what}: expected ${path} to be ${JSON.stringify(deep(want))}, got ${JSON.stringify(got)}`);
  }
  for (const [name, path] of Object.entries(call.save ?? {})) {
    const value = jsonPath(body, path);
    if (value === undefined) throw new Error(`${what}: cannot save "${name}": ${path} is not in the response`);
    ctx.data[name] = value;
    if (SECRET_NAME.test(name) && ctx.secrets && typeof value === 'string') ctx.secrets[name] = value;
  }
}

// ---------- Executing an action in a real page (compile-time verification and replay) ----------

export async function runAction(page: Page, action: CompiledAction, ctx: ValueContext, timeout = 5000): Promise<void> {
  const loc = (t: ElementTarget): Locator => specToLocator(page, t.primary);
  switch (action.type) {
    case 'api':
      return runApi(page, action.call, ctx);
    case 'goto':
      await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined); // lets a form submit or redirect from the previous step finish (WebKit drops its cookies otherwise)
      await page.goto(resolveValue(action.url, ctx), { timeout: Math.max(timeout, 15000) });
      return;
    case 'click':
      return loc(action.target).click({ timeout });
    case 'dblclick':
      return loc(action.target).dblclick({ timeout });
    case 'hover':
      return loc(action.target).hover({ timeout });
    case 'check':
      return loc(action.target).check({ timeout });
    case 'uncheck':
      return loc(action.target).uncheck({ timeout });
    case 'fill':
      return loc(action.target).fill(resolveValue(action.value, ctx), { timeout });
    case 'select':
      await loc(action.target).selectOption(resolveValue(action.value, ctx), { timeout });
      return;
    case 'press':
      if (action.target) return loc(action.target).press(action.key, { timeout });
      return page.keyboard.press(action.key);
    case 'expect': {
      switch (action.kind) {
        case 'visible':
          return expect(loc(action.target)).toBeVisible({ timeout });
        case 'hidden':
          return expect(loc(action.target)).toBeHidden({ timeout });
        case 'checked':
          return expect(loc(action.target)).toBeChecked({ timeout });
        case 'enabled':
          return expect(loc(action.target)).toBeEnabled({ timeout });
        case 'disabled':
          return expect(loc(action.target)).toBeDisabled({ timeout });
        case 'text':
          return expect(loc(action.target)).toContainText(resolveValue(action.value, ctx), { timeout });
        case 'value':
          return expect(loc(action.target)).toHaveValue(resolveValue(action.value, ctx), { timeout });
        case 'textVisible':
          return expect(page.getByText(resolveValue(action.value, ctx)).filter({ visible: true }).first()).toBeVisible({ timeout });
        case 'textHidden':
          return expect(page.getByText(resolveValue(action.value, ctx)).filter({ visible: true })).toHaveCount(0, { timeout });
        case 'url': {
          const v = resolveValue(action.value, ctx);
          return expect(page).toHaveURL(action.match === 'exact' ? v : new RegExp(escapeRegExp(v)), { timeout });
        }
        case 'title': {
          const v = resolveValue(action.value, ctx);
          return expect(page).toHaveTitle(action.match === 'exact' ? v : new RegExp(escapeRegExp(v)), { timeout });
        }
      }
    }
  }
}

// ---------- Generating Playwright code ----------

/** JS source of a JSON value in which every string may hold {{data}} and ${ENV} placeholders. */
function jsLiteral(v: unknown): string {
  if (typeof v === 'string') return valueExpr(v);
  if (Array.isArray(v)) return `[${v.map(jsLiteral).join(', ')}]`;
  if (v && typeof v === 'object') return `{ ${Object.entries(v).map(([k, x]) => `${q(k)}: ${jsLiteral(x)}`).join(', ')} }`;
  return JSON.stringify(v) ?? 'undefined';
}

/** Flat Playwright code for an API step: `page.request.fetch`, then `expect` lines on the response. Assertions fail as assertions (never healed). */
function apiToCode(call: ApiCall): string {
  const opts = [`method: ${q(call.method)}`];
  if (call.headers) opts.push(`headers: ${jsLiteral(call.headers)}`);
  if (call.json !== undefined) opts.push(`data: ${jsLiteral(call.json)}`);
  else if (call.body !== undefined) opts.push(`data: ${valueExpr(call.body)}`);
  const L = [`const res = await page.request.fetch(${valueExpr(call.url)}, { ${opts.join(', ')} });`];
  const want = call.expect.status;
  if (typeof want === 'number') L.push(`expect(res.status()).toBe(${want});`);
  else {
    const lo = Number(want[0]) * 100;
    L.push(`expect(res.status()).toBeGreaterThanOrEqual(${lo});`, `expect(res.status()).toBeLessThan(${lo + 100});`);
  }
  for (const [name, text] of Object.entries(call.expect.headers ?? {})) L.push(`expect(res.headers()[${q(name.toLowerCase())}] ?? '').toContain(${valueExpr(text)});`);
  const checks = Object.entries(call.expect.json ?? {});
  const saves = Object.entries(call.save ?? {});
  if (checks.length || saves.length) L.push('const body: unknown = await res.json();');
  for (const [path, want] of checks) {
    const got = `jsonPath(body, ${q(path)}), ${q('response ' + path)}`;
    if (isMatcher(want)) {
      if ('exists' in want) L.push(`expect(${got}).${want.exists ? 'toBeDefined' : 'toBeUndefined'}();`);
      if ('contains' in want) L.push(`expect(${got}).toContain(${jsLiteral(want.contains)});`);
    } else L.push(`expect(${got}).toEqual(${jsLiteral(want)});`);
  }
  for (const [name, path] of saves) L.push(`data[${q(name)}] = jsonPath(body, ${q(path)});`);
  return L.join('\n');
}

/**
 * With `healRef` (in-run healing), actions on a target go through `withFallbacks`
 * from `@q-ace-dev/cli/runtime`. Assertions (`expect`) are never wrapped: they are not healed.
 */
export function actionToCode(action: CompiledAction, healRef?: string, locate?: (t: ElementTarget) => string | undefined): string {
  const l = (t: ElementTarget) => locate?.(t) ?? specToCode(t.primary);
  if (action.type === 'api') return apiToCode(action.call);
  if (healRef && action.type !== 'expect' && 'target' in action && action.target) {
    const w = `withFallbacks(${l(action.target)}, [${action.target.fallbacks.map((f) => specToCode(f)).join(', ')}], ${q(healRef)})`;
    switch (action.type) {
      case 'fill':
        return `await ${w}.fill(${valueExpr(action.value)});`;
      case 'select':
        return `await ${w}.selectOption(${valueExpr(action.value)});`;
      case 'press':
        return `await ${w}.press(${q(action.key)});`;
      default:
        return `await ${w}.${action.type}();`;
    }
  }
  switch (action.type) {
    case 'goto':
      return `await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {}); await page.goto(${valueExpr(action.url)});`;
    case 'click':
    case 'dblclick':
    case 'hover':
    case 'check':
    case 'uncheck':
      return `await ${l(action.target)}.${action.type}();`;
    case 'fill':
      return `await ${l(action.target)}.fill(${valueExpr(action.value)});`;
    case 'select':
      return `await ${l(action.target)}.selectOption(${valueExpr(action.value)});`;
    case 'press':
      return action.target
        ? `await ${l(action.target)}.press(${q(action.key)});`
        : `await page.keyboard.press(${q(action.key)});`;
    case 'expect':
      switch (action.kind) {
        case 'visible':
          return `await expect(${l(action.target)}).toBeVisible();`;
        case 'hidden':
          return `await expect(${l(action.target)}).toBeHidden();`;
        case 'checked':
          return `await expect(${l(action.target)}).toBeChecked();`;
        case 'enabled':
          return `await expect(${l(action.target)}).toBeEnabled();`;
        case 'disabled':
          return `await expect(${l(action.target)}).toBeDisabled();`;
        case 'text':
          return `await expect(${l(action.target)}).toContainText(${valueExpr(action.value)});`;
        case 'value':
          return `await expect(${l(action.target)}).toHaveValue(${valueExpr(action.value)});`;
        case 'textVisible':
          return `await expect(page.getByText(${valueExpr(action.value)}).filter({ visible: true }).first()).toBeVisible();`;
        case 'textHidden':
          return `await expect(page.getByText(${valueExpr(action.value)}).filter({ visible: true })).toHaveCount(0);`;
        case 'url':
          return action.match === 'exact'
            ? `await expect(page).toHaveURL(${valueExpr(action.value)});`
            : `await expect(page).toHaveURL(new RegExp(escapeRegExp(${valueExpr(action.value)})));`;
        case 'title':
          return action.match === 'exact'
            ? `await expect(page).toHaveTitle(${valueExpr(action.value)});`
            : `await expect(page).toHaveTitle(new RegExp(escapeRegExp(${valueExpr(action.value)})));`;
      }
  }
}

export type { LocatorSpec };
