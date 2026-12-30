import type { Browser, Locator, Page } from '@playwright/test';
import { Document } from 'yaml';
import { envSecrets } from '../analyze.js';
import type { LLMProvider } from '../llm/types.js';
import { extractJson } from '../llm/providers.js';
import { parseSuite, SuiteError } from '../load.js';
import { openBrowser } from './compiler.js';
import { exploreFlows, type ExploreOptions } from './explore.js';
import { exploreMenus, MAX_MENU_CLICKS, newMenuBudget } from './menus.js';
import { redactSecrets, takeSnapshot } from './snapshot.js';
import { techniquePrompt, techniqueTag, type Technique } from './techniques.js';

/**
 * `q-ace discover`: crawls an app and drafts a YAML suite. Read-only by design: it only opens pages (GET) found through links of
 * the same origin; it never clicks, never submits a form and never types (opt-in exceptions: the `login` option fills the login form once, with credentials from the environment, and `menus` opens menus and tabs, see menus.ts). The draft is deterministic (page loads, main navigation,
 * form fields that are visible as text); with a provider, one extra call per page proposes functional tests from the page's
 * ARIA snapshot (secret values replaced by their names; no cookies or storage state are ever sent).
 */
export type TestsPerPage = 'auto' | number;
/** Hard ceiling of LLM tests per page with `auto`. */
export const AUTO_TESTS_CEILING = 12;
/** Largest number a user can ask for. */
export const MAX_TESTS_PER_PAGE = 30;

/** Strict reading of user input (CLI, UI): `auto` or a whole number from 1 to 30; anything else is undefined. */
export function parseTestsPerPage(value: unknown): TestsPerPage | undefined {
  if (value === 'auto') return 'auto';
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= MAX_TESTS_PER_PAGE ? n : undefined;
}

export interface DiscoverOptions {
  /** Start address. */
  url: string;
  /** Most pages to open (default 20). */
  maxPages?: number;
  /** Link depth from the start page (default 3). */
  depth?: number;
  /** Playwright storage-state file (a saved login), for areas behind authentication. */
  storageState?: string | undefined;
  suiteName?: string;
  /** Written as the suite's `baseURL` (for example `${BASE_URL}`); defaults to the crawled origin. */
  baseURL?: string;
  /** Extra suite tags, added after `discovered`. */
  tags?: string[];
  /**
   * Log in before crawling: the username and password are read from these environment variables (the project's .env, in the UI:
   * Settings). The only form the crawler ever fills; the values never reach the draft or an LLM, only the placeholders do.
   */
  login?: { userVar?: string; passwordVar?: string; env?: NodeJS.ProcessEnv };
  /** Optional: ask the LLM for functional tests per page. */
  provider?: LLMProvider | undefined;
  /** Most LLM tests per page (1 to 30), or `auto` (default): the model decides by page complexity, up to 12. Needs `provider`. */
  testsPerPage?: TestsPerPage;
  headed?: boolean;
  /** Opt-in: also open menus, tabs and navigation buttons to find pages no link leads to. Requests that could change data are blocked. */
  menus?: boolean;
  /**
   * Opt-in, needs `provider`: the LLM performs real flows in the app (this changes its data; use a test environment) and the tests
   * are written from what happened. Replaces the per-page LLM suggestions, which only guess from a static page.
   */
  explore?: ExploreOptions | undefined;
  /** Test design techniques for the LLM's tests (per page, or the explored flows). Needs `provider`. */
  techniques?: Technique[] | undefined;
  /** The user's own instructions to the LLM about what to test (secrets are masked). Needs `provider`. */
  instructions?: string | undefined;
  /** An already open browser (tests); otherwise one is opened and closed. */
  browser?: Browser;
  log?: (m: string) => void;
}

export interface DiscoveredPage {
  path: string;
  title: string;
  heading?: string;
  links: Array<{ name: string; path: string }>;
  /** With `menus`: what to click on this page to get somewhere. */
  menus?: Array<{ clicks: string[]; path: string }>;
  /** Visible text labels of the form fields of the page that also appear as text (safe to expect). */
  fieldLabels: string[];
  hasPasswordField: boolean;
  /** The page redirected somewhere else (login, for example). */
  redirectedTo?: string;
  depth: number;
}

export interface DiscoverResult {
  yaml: string;
  suiteName: string;
  pages: DiscoveredPage[];
  tests: number;
  warnings: string[];
  llmTests: number;
  /** Set when the crawl logged in first (the draft then has a `login` flow). */
  loggedIn?: boolean;
}

export const DEFAULT_USER_VAR = 'TEST_USER';
export const DEFAULT_PASSWORD_VAR = 'PASSWORD';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOGIN_LINK = /^(log ?in|sign ?in|התחבר\w*|כניסה)$/i;
const INPUT_USER = 'input:not([type=hidden]):not([type=password]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=search])';

/** What the login step learned, to write the `login` flow of the draft. */
interface LoginInfo {
  path: string;
  userField: string;
  passwordField: string;
  button: string;
  /** Where the app went after the login (the crawl starts there too: the start page may be the login form itself). */
  landed?: URL;
}

const SKIP_EXT = /\.(pdf|zip|gz|png|jpe?g|gif|svg|webp|ico|css|js|json|xml|mp[34]|woff2?|ttf|docx?|xlsx?|csv)$/i;
const RISKY_PATH = /(log-?out|sign-?out|signoff|delete|remove|unsubscribe|cancel-account|destroy)/i;

/** A GET link that does something (an "Add to cart" link that changes the cart on the server): following it would change the app during the crawl. */
const ACTION_NAME = /^(add|buy|remove|delete|clear|empty|purchase|subscribe|unsubscribe)\b/i;
const ACTION_QUERY = /[?&](add|add_to_cart|remove|delete|buy|clear|action)=/i;

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Same page for the crawler: origin + path (+ query), no fragment, no trailing slash except the root. */
export function normalizeUrl(raw: string, base: string): URL | undefined {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  u.hash = '';
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
  return u;
}

const pathOf = (u: URL) => u.pathname + u.search;

interface Extracted {
  title: string;
  heading?: string;
  links: Array<{ name: string; href: string }>;
  fieldLabels: string[];
  hasPasswordField: boolean;
}

async function extract(page: Page): Promise<Extracted> {
  return page.evaluate(() => {
    const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const body = document.body?.innerText ?? '';
    const links = Array.from(document.querySelectorAll('a[href]')).map((a) => ({ name: text(a) || (a.getAttribute('aria-label') ?? ''), href: (a as HTMLAnchorElement).href }));
    const labels = new Set<string>();
    for (const el of Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=password]):not([type=submit]):not([type=button]), textarea, select'))) {
      const input = el as HTMLInputElement;
      const fromLabel = input.labels && input.labels[0] ? text(input.labels[0]) : '';
      const name = fromLabel || input.getAttribute('aria-label') || '';
      if (name && body.includes(name)) labels.add(name);
    }
    return {
      title: document.title.trim(),
      heading: text(document.querySelector('h1')) || undefined,
      links,
      fieldLabels: [...labels].slice(0, 6),
      hasPasswordField: document.querySelector('input[type=password]') !== null,
    };
  });
}

/** The visible name of a form field: its label, aria-label, placeholder or name (what a step can say in "in the X field"). */
async function fieldName(loc: Locator): Promise<string> {
  return loc.evaluate((el) => {
    const i = el as HTMLInputElement;
    const label = i.labels && i.labels[0] ? (i.labels[0].textContent ?? '') : '';
    const raw = label || i.getAttribute('aria-label') || i.placeholder || i.name || i.type;
    return raw.replace(/\s+/g, ' ').trim();
  });
}

/**
 * Logs in with the credentials of the environment: opens the start page (or its "Log in" link), fills the first text/email field and
 * the password field of the form, presses the form's button and waits for the password field to go away. Returns undefined, with a
 * warning, when there is nothing to log in to or the login did not work; the crawl then simply goes on without it.
 */
async function performLogin(page: Page, start: URL, opts: DiscoverOptions, warnings: string[], log: (m: string) => void): Promise<LoginInfo | undefined> {
  const env = opts.login?.env ?? process.env;
  const userVar = opts.login?.userVar?.trim() || DEFAULT_USER_VAR;
  const passwordVar = opts.login?.passwordVar?.trim() || DEFAULT_PASSWORD_VAR;
  for (const v of [userVar, passwordVar]) if (!ENV_NAME.test(v)) throw new Error(`"${v}" is not a valid environment variable name.`);
  const user = env[userVar];
  const password = env[passwordVar];
  const missing = [user ? '' : userVar, password ? '' : passwordVar].filter(Boolean);
  if (missing.length > 0) throw new Error(`Log in needs ${missing.join(' and ')} in the project's .env (in the UI: Settings).`);
  log(`Logging in with $\{${userVar}} and $\{${passwordVar}}`);
  const pw = page.locator('input[type=password]:visible').first();
  try {
    await page.goto(start.href, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForLoadState('load', { timeout: 5000 }).catch(() => undefined);
    if ((await pw.count()) === 0) {
      const link = page.getByRole('link', { name: LOGIN_LINK }).first();
      if ((await link.count()) > 0) {
        await link.click({ timeout: 5000 });
        await page.waitForLoadState('load', { timeout: 5000 }).catch(() => undefined);
        await pw.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
      }
    }
    if ((await pw.count()) === 0) {
      warnings.push('Log in: no login form (password field) was found on the start page; the crawl went on without logging in.');
      return undefined;
    }
    const path = pathOf(normalizeUrl(page.url(), start.href) ?? start);
    const form = pw.locator('xpath=ancestor::form[1]');
    const scope = (await form.count()) > 0 ? form : page.locator('body');
    const userInput = scope.locator(INPUT_USER).first();
    if ((await userInput.count()) === 0) {
      warnings.push('Log in: the login form has no username or email field; the crawl went on without logging in.');
      return undefined;
    }
    const info: LoginInfo = { path, userField: await fieldName(userInput), passwordField: await fieldName(pw), button: '' };
    await userInput.fill(user!);
    await pw.fill(password!);
    const button = scope.locator('button[type=submit], input[type=submit], button:not([type])').first();
    if ((await button.count()) > 0) {
      info.button = clean(await button.evaluate((el) => (el as HTMLInputElement).value || el.textContent || el.getAttribute('aria-label') || ''));
      await button.click({ timeout: 5000 });
    } else {
      await pw.press('Enter');
    }
    await page.waitForLoadState('load', { timeout: 8000 }).catch(() => undefined);
    const stillThere = await pw.waitFor({ state: 'hidden', timeout: 8000 }).then(() => false, () => true);
    if (stillThere) {
      warnings.push('Log in: the login form is still shown after sending it (wrong username or password?); the crawl went on without being logged in.');
      return undefined;
    }
    const landed = normalizeUrl(page.url(), start.href);
    if (landed && landed.origin === start.origin) info.landed = landed;
    return info;
  } catch (e) {
    warnings.push(`Log in failed (${(e as Error).message.split('\n')[0]}); the crawl went on without logging in.`);
    return undefined;
  }
}

/** The `login` flow of the draft: placeholders only, never the values. */
function loginFlow(info: LoginInfo, userVar: string, passwordVar: string): string[] {
  const field = (n: string) => (n && !n.includes('"') ? n : 'text');
  return [
    `Navigate to ${info.path}`,
    `Enter "$\{${userVar}}" in the ${field(info.userField)} field`,
    `Enter "$\{${passwordVar}}" in the ${field(info.passwordField)} field`,
    info.button && !info.button.includes('"') ? `Click "${info.button}"` : 'Press Enter',
  ];
}

/** Crawls the app (breadth first, same origin, read-only) and returns what it found. */
export async function crawl(page: Page, opts: DiscoverOptions, warnings: string[], extraStarts: URL[] = []): Promise<DiscoveredPage[]> {
  const log = opts.log ?? (() => undefined);
  const start = normalizeUrl(opts.url, opts.url);
  if (!start) throw new Error(`"${opts.url}" is not a valid http(s) address`);
  const maxPages = opts.maxPages ?? 20;
  const maxDepth = opts.depth ?? 3;
  const seen = new Set<string>([start.href]);
  const queue: Array<{ url: URL; depth: number }> = [{ url: start, depth: 0 }];
  for (const u of extraStarts) if (!seen.has(u.href)) { seen.add(u.href); queue.push({ url: u, depth: 0 }); }
  const skippedActions = new Set<string>();
  const pages: DiscoveredPage[] = [];
  const budget = newMenuBudget();
  const risky = (u: string) => {
    const t = normalizeUrl(u, start.href);
    return !t || RISKY_PATH.test(t.pathname) || ACTION_QUERY.test(t.search);
  };
  const enqueue = (target: URL, depth: number) => {
    if (seen.has(target.href) || depth > maxDepth) return;
    seen.add(target.href);
    queue.push({ url: target, depth });
  };
  while (queue.length > 0 && pages.length < maxPages) {
    const { url, depth } = queue.shift()!;
    log(`  ${pathOf(url)}`);
    try {
      const res = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForLoadState('load', { timeout: 5000 }).catch(() => undefined);
      if (res && res.status() >= 400) {
        warnings.push(`${pathOf(url)}: the server answered ${res.status()}; page skipped.`);
        continue;
      }
      const landed = normalizeUrl(page.url(), url.href) ?? url;
      const info = await extract(page);
      const redirected = landed.origin === url.origin && pathOf(landed) !== pathOf(url);
      if (landed.origin !== url.origin) {
        warnings.push(`${pathOf(url)}: redirects to another site (${landed.origin}); page skipped.`);
        continue;
      }
      if (redirected && info.hasPasswordField) warnings.push(`${pathOf(url)}: redirects to a login page (${pathOf(landed)}). Pass --storage-state with a saved login to discover pages behind it.`);
      if (redirected && seen.has(landed.href) && pages.some((p) => p.path === pathOf(landed))) continue;
      seen.add(landed.href);
      const links: DiscoveredPage['links'] = [];
      for (const l of info.links) {
        const target = normalizeUrl(l.href, landed.href);
        if (!target || target.origin !== start.origin || SKIP_EXT.test(target.pathname)) continue;
        if (RISKY_PATH.test(target.pathname) || RISKY_PATH.test(l.name)) continue;
        if (ACTION_NAME.test(clean(l.name)) || ACTION_QUERY.test(target.search)) {
          skippedActions.add(clean(l.name) || pathOf(target));
          continue;
        }
        if (pathOf(target) === pathOf(landed)) continue;
        links.push({ name: clean(l.name), path: pathOf(target) });
        enqueue(target, depth + 1);
      }
      const found: DiscoveredPage = { path: pathOf(landed), title: info.title, ...(info.heading ? { heading: info.heading } : {}), links, fieldLabels: info.fieldLabels, hasPasswordField: info.hasPasswordField, ...(redirected ? { redirectedTo: pathOf(landed) } : {}), depth };
      pages.push(found);
      // A login form has no menus worth opening, and its buttons sign in.
      if (opts.menus && !info.hasPasswordField) {
        try {
          const menus = await exploreMenus(page, landed.href, budget, risky);
          const routes: NonNullable<DiscoveredPage['menus']> = [];
          for (const r of menus.routes) {
            const target = normalizeUrl(r.url, landed.href);
            if (!target || target.origin !== start.origin || SKIP_EXT.test(target.pathname) || risky(target.href) || pathOf(target) === found.path) continue;
            routes.push({ clicks: r.clicks, path: pathOf(target) });
            enqueue(target, depth + 1);
          }
          if (routes.length) found.menus = routes;
          // A link inside a closed menu cannot be clicked directly: its test goes through the menu.
          const hidden = new Set([...menus.hidden].map((h) => normalizeUrl(h, landed.href)).flatMap((u) => (u ? [pathOf(u)] : [])));
          found.links = links.filter((l) => !hidden.has(l.path));
        } catch (e) {
          warnings.push(`${found.path}: its menus could not be opened (${(e as Error).message.split('\n')[0]}).`);
        }
      }
    } catch (e) {
      warnings.push(`${pathOf(url)}: could not be opened (${(e as Error).message.split('\n')[0]}).`);
    }
  }
  if (budget.blocked.size > 0) warnings.push(`While opening menus, these requests were blocked because they could change the app: ${[...budget.blocked].slice(0, 8).join(', ')}.`);
  if (budget.clicks >= MAX_MENU_CLICKS) warnings.push(`Stopped opening menus after ${MAX_MENU_CLICKS} clicks.`);
  // With `explore` these actions are performed afterwards, so there is nothing to warn about.
  if (skippedActions.size > 0 && !opts.explore) warnings.push(`Not followed, because they look like actions that change the app (for example adding to a cart): ${[...skippedActions].slice(0, 8).join(', ')}${skippedActions.size > 8 ? ', ...' : ''}. The pages were seen in their initial state (for example an empty cart).`);
  if (queue.length > 0) warnings.push(`Stopped after ${pages.length} page(s) (--max-pages); ${queue.length} more were found.`);
  return pages;
}

interface DraftTest {
  /** Starts with `use: login` (set when the crawl logged in and the page is not the login form itself). */
  loginFirst?: boolean;
  id: string;
  title: string;
  tags: string[];
  priority: 'medium' | 'low';
  steps: Array<string | { step: string; expect: string | string[] }>;
}

const q = (s: string) => `"${s.replace(/"/g, "'")}"`;
const MAX_NAV = 10;

/** The deterministic part of the draft: one load test per page, form fields, and main navigation links. */
export function draftTests(pages: DiscoveredPage[], loggedIn = false): DraftTest[] {
  const tests: DraftTest[] = [];
  let n = 0;
  const id = () => `DISC-${String(++n).padStart(3, '0')}`;
  const known = new Set(pages.map((p) => p.path));
  const first = (p: DiscoveredPage) => (loggedIn && !p.hasPasswordField ? { loginFirst: true } : {});
  for (const p of pages) {
    const expects = [`URL contains ${p.path}`];
    if (p.heading && p.heading.length <= 80 && !p.heading.includes('"')) expects.push(`The text ${q(p.heading)} is displayed`);
    const label = p.heading || p.title || p.path;
    tests.push({ id: id(), title: `Page ${p.path} loads (${label})`, ...first(p), tags: ['discovered', 'smoke'], priority: 'medium', steps: [{ step: `Navigate to ${p.path}`, expect: expects.length === 1 ? expects[0]! : expects }] });
    const labels = p.fieldLabels.filter((l) => l.length <= 60 && !l.includes('"'));
    if (labels.length > 0 && !p.hasPasswordField) {
      tests.push({ id: id(), title: `Page ${p.path} shows its form fields`, ...first(p), tags: ['discovered', 'form'], priority: 'low', steps: [{ step: `Navigate to ${p.path}`, expect: labels.map((l) => `The text ${q(l)} is displayed`) }] });
    }
  }
  // Navigation: a link with a unique visible name that leads to a discovered page.
  let nav = 0;
  for (const p of pages) {
    const names = new Map<string, number>();
    for (const l of p.links) names.set(l.name, (names.get(l.name) ?? 0) + 1);
    for (const l of p.links) {
      if (nav >= MAX_NAV) break;
      if (!l.name || l.name.length > 40 || l.name.includes('"') || names.get(l.name) !== 1 || !known.has(l.path)) continue;
      names.set(l.name, 99); // once per name
      nav++;
      tests.push({ id: id(), title: `Open ${q(l.name)} from ${p.path}`, ...first(p), tags: ['discovered', 'navigation'], priority: 'low', steps: [`Navigate to ${p.path}`, { step: `Click ${q(l.name)}`, expect: `URL contains ${l.path.split('?')[0]}` }] });
    }
  }
  // Menus: one test for each place that is reached by opening them.
  const reached = new Set<string>();
  for (const p of pages) {
    for (const m of p.menus ?? []) {
      if (reached.size >= MAX_NAV) break;
      if (reached.has(m.path) || !known.has(m.path) || m.clicks.some((c) => c.length > 40 || c.includes('"'))) continue;
      reached.add(m.path);
      const steps: DraftTest['steps'] = [`Navigate to ${p.path}`, ...m.clicks.slice(0, -1).map((c) => `Click ${q(c)}`), { step: `Click ${q(m.clicks.at(-1)!)}`, expect: `URL contains ${m.path.split('?')[0]}` }];
      tests.push({ id: id(), title: `Open ${m.clicks.map(q).join(' > ')} from ${p.path}`, ...first(p), tags: ['discovered', 'navigation', 'menu'], priority: 'low', steps });
    }
  }
  return tests;
}

/** The caller's value made safe: a number is clamped to 1..30, anything else means `auto`. */
export const normalizeTestsPerPage =(v: TestsPerPage | undefined): TestsPerPage =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), 1), MAX_TESTS_PER_PAGE) : 'auto';

const llmSystem = (testsPerPage: TestsPerPage, techniques?: Technique[], instructions?: string) => `You write functional UI test cases for one web page, from its accessibility snapshot. Reply with JSON only: {"tests":[{"title":"...","steps":[{"step":"...","expect":["..."]}]}]}.
Rules: ${testsPerPage === 'auto' ? `decide how many tests this page deserves from its complexity (the number of interactive elements and distinct user flows), at most ${AUTO_TESTS_CEILING}` : `at most ${testsPerPage} test(s)`}. This is a limit, not a target: write fewer tests for simple pages and never pad with near-duplicates. Each test has 2 to 6 steps; steps are plain English instructions a person could follow ("Click \\"Sign in\\"", "Enter \\"x\\" in the \\"Email\\" field"); "expect" is optional and holds what should be visible afterwards. Only use elements that appear in the snapshot. Never invent credentials: use placeholders such as {{email}} or \${PASSWORD}. Never include delete, payment or other destructive actions. Every test runs alone in a fresh logged-in session: the page is shown in its initial state (nothing added, no earlier actions), so a test may only rely on what the snapshot shows and must create any state it needs itself, step by step, using only elements that exist on the page where that step happens (a step that navigates to another page changes which elements exist).${techniquePrompt(techniques, instructions)}`;

async function llmTests(page: Page, p: DiscoveredPage, provider: LLMProvider, secrets: Record<string, string>, base: URL, testsPerPage: TestsPerPage, loggedIn: boolean, techniques: Technique[] | undefined, instructions: string | undefined): Promise<DraftTest[]> {
  const cap = testsPerPage === 'auto' ? AUTO_TESTS_CEILING : testsPerPage;
  await page.goto(new URL(p.path, base).href, { waitUntil: 'domcontentloaded', timeout: 15000 });
  const snap = await takeSnapshot(page);
  const res = await provider.complete({ system: llmSystem(testsPerPage, techniques, instructions && redactSecrets(instructions, secrets)), user: `Page ${p.path}\n\n${redactSecrets(snap.text, secrets)}`, jsonMode: true, maxTokens: Math.max(1500, cap * 500) });
  const data = extractJson(res.text) as { tests?: Array<{ title?: unknown; technique?: unknown; steps?: Array<{ step?: unknown; expect?: unknown }> }> };
  const out: DraftTest[] = [];
  for (const t of data.tests ?? []) {
    const steps: DraftTest['steps'] = [`Navigate to ${p.path}`];
    for (const s of t.steps ?? []) {
      if (typeof s.step !== 'string' || !s.step.trim()) continue;
      const expect = (Array.isArray(s.expect) ? s.expect : s.expect ? [s.expect] : []).filter((x): x is string => typeof x === 'string' && x.trim() !== '');
      steps.push(expect.length ? { step: s.step.trim(), expect: expect.length === 1 ? expect[0]! : expect } : s.step.trim());
    }
    if (typeof t.title === 'string' && steps.length > 1) out.push({ id: '', ...(loggedIn ? { loginFirst: true } : {}), title: `${p.path}: ${t.title.trim()}`, tags: ['discovered', 'ai', ...[techniqueTag(t.technique, techniques, instructions) ?? []].flat()], priority: 'medium', steps });
  }
  return out.slice(0, cap); // enforced here too: a model may ignore the limit
}

/** Crawls and drafts a suite. Returns YAML that passes the suite schema; nothing is written to disk. */
export async function discover(opts: DiscoverOptions): Promise<DiscoverResult> {
  const warnings: string[] = [];
  const log = opts.log ?? (() => undefined);
  const start = normalizeUrl(opts.url, opts.url);
  if (!start) throw new Error(`"${opts.url}" is not a valid http(s) address`);
  const browser = opts.browser ?? (await openBrowser(opts.headed));
  let pages: DiscoveredPage[] = [];
  const extra: DraftTest[] = [];
  let login: LoginInfo | undefined;
  const userVar = opts.login?.userVar?.trim() || DEFAULT_USER_VAR;
  const passwordVar = opts.login?.passwordVar?.trim() || DEFAULT_PASSWORD_VAR;
  if (opts.explore && !opts.provider) throw new Error('Exploring flows needs an LLM (set an API key).');
  let explored = false;
  try {
    const context = await browser.newContext(opts.storageState ? { storageState: opts.storageState } : {});
    try {
      const page = await context.newPage();
      log(`Crawling ${start.origin} (max ${opts.maxPages ?? 20} pages, depth ${opts.depth ?? 3})`);
      if (opts.login) login = await performLogin(page, start, opts, warnings, log);
      pages = await crawl(page, opts, warnings, login?.landed ? [login.landed] : []);
      if (opts.provider) {
        const secrets = envSecrets();
        if (login) for (const v of [userVar, passwordVar]) { const value = (opts.login?.env ?? process.env)[v]; if (value) secrets[v] = value; }
        const testsPerPage = normalizeTestsPerPage(opts.testsPerPage);
        for (const p of opts.explore ? [] : pages) {
          if (p.hasPasswordField) continue; // a login form is never given to an LLM here
          try {
            extra.push(...(await llmTests(page, p, opts.provider, secrets, start, testsPerPage, Boolean(login), opts.techniques, opts.instructions)));
          } catch (e) {
            warnings.push(`${p.path}: the LLM suggestion failed (${(e as Error).message.split('\n')[0]}).`);
          }
        }
        if (opts.explore) {
          explored = true;
          // Every flow gets its own context, so one flow never sees what another one left in cookies or storage.
          const open = async (path: string) => {
            const fresh = await browser.newContext(opts.storageState ? { storageState: opts.storageState } : {});
            try {
              const flowPage = await fresh.newPage();
              if (login) {
                const problems: string[] = [];
                if (!(await performLogin(flowPage, start, opts, problems, () => undefined))) throw new Error(problems[0] ?? 'could not log in');
              }
              await flowPage.goto(new URL(path, start).href, { waitUntil: 'load', timeout: 15000 });
              return { page: flowPage, close: () => fresh.close() };
            } catch (e) {
              await fresh.close();
              throw e;
            }
          };
          // Flows start from every page found (the page after the login first), never from a login form.
          const home = pathOf(login?.landed ?? start);
          const found = pages.filter((p) => !p.hasPasswordField).map((p) => p.path);
          const startPaths = [...new Set(found.includes(home) || found.length === 0 ? [home, ...found] : found)];
          for (const f of await exploreFlows(open, startPaths, opts.provider, secrets, { ...opts.explore, techniques: opts.explore.techniques ?? opts.techniques, instructions: opts.explore.instructions ?? opts.instructions }, warnings, log)) {
            extra.push({ id: '', ...(login ? { loginFirst: true } : {}), title: f.title, tags: ['discovered', 'ai', 'flow', ...(f.technique ? [f.technique] : [])], priority: 'medium', steps: [`Navigate to ${f.start}`, ...f.steps] });
          }
        }
      }
    } finally {
      await context.close();
    }
  } finally {
    if (!opts.browser) await browser.close();
  }
  if (pages.length === 0) throw new Error(`No page could be opened at ${opts.url}.${warnings.length ? ' ' + warnings[0] : ''}`);

  const tests = draftTests(pages, Boolean(login));
  let n = tests.length;
  for (const t of extra) tests.push({ ...t, id: `DISC-${String(++n).padStart(3, '0')}` });
  const suiteName = opts.suiteName ?? `Discovered ${start.hostname}`;
  const doc = new Document({
    suite: suiteName,
    baseURL: opts.baseURL?.trim() || start.origin,
    tags: ['discovered', ...(opts.tags ?? []).filter((x) => x !== 'discovered')],
    ...(login ? { flows: { login: loginFlow(login, userVar, passwordVar) } } : {}),
    tests: tests.map((t) => ({ id: t.id, title: t.title, priority: t.priority, tags: t.tags.filter((x) => x !== 'discovered'), steps: t.loginFirst ? [{ use: 'login' }, ...t.steps] : t.steps })),
  });
  doc.commentBefore = ` Drafted by "q-ace discover" from ${start.origin}. ${explored ? 'The @flow tests were recorded by really performing them in the app.' : opts.menus ? 'Only menus and tabs were clicked; nothing was submitted.' : 'Nothing was clicked or submitted.'}\n Review every test, delete what you do not need, then run "q-ace compile".\n Pages behind a login need --login (or --storage-state with a saved Playwright login).`;
  const yaml = doc.toString({ lineWidth: 0 });
  try {
    parseSuite(yaml, 'discovered.yaml');
  } catch (e) {
    warnings.push(`The draft does not pass validation: ${e instanceof SuiteError ? e.issues.map((i) => i.message).join('; ') : (e as Error).message}`);
  }
  return { yaml, suiteName, pages, tests: tests.length, warnings, llmTests: extra.length, ...(login ? { loggedIn: true } : {}) };
}
