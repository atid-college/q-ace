import type { Page, Route } from '@playwright/test';

/**
 * `q-ace discover --menus`: opens menus, tabs and navigation buttons to find pages that no plain link leads to. Opt-in, and still
 * meant not to change the app: only elements that look like navigation are clicked, never anything inside a form or with a name
 * such as "Delete" or "Log out", and while clicking every request other than GET, HEAD and OPTIONS is blocked.
 */

/** Most clicks in one crawl: a safety net for pages that keep producing new buttons. */
export const MAX_MENU_CLICKS = 60;
/** A menu inside a menu inside a menu. */
const MAX_CHAIN = 3;

/** Names that do something rather than lead somewhere (English and Hebrew). */
const UNSAFE_NAME =
  /\b(log ?out|sign ?out|log ?off|delete|remove|clear|empty|reset|cancel|unsubscribe|subscribe|add|buy|purchase|pay|order now|place order|checkout now|submit|send|save|confirm|apply|publish|archive|deactivate|disable|enable|download|upload|import|export|print)\b|התנתק|התנתקות|יציאה|מחק|מחיקה|הסר|הסרה|נקה|איפוס|בטל|ביטול|הוסף|הוספה|קנה|רכוש|שלם|תשלום|שלח|שליחה|שמור|שמירה|אשר|אישור|פרסם|הורד|העלה/i;

export const isUnsafeMenuName = (name: string) => UNSAFE_NAME.test(name);

export interface MenuRoute {
  /** The names to click, in order, starting on the page. */
  clicks: string[];
  /** Where the last click led. */
  url: string;
}

export interface MenuFindings {
  routes: MenuRoute[];
  /** Links that are in the page but cannot be seen until a menu is opened: a test must not click them directly. */
  hidden: Set<string>;
}

export interface MenuBudget {
  /** Elements already clicked, so a header menu repeated on every page is opened once. */
  tried: Set<string>;
  clicks: number;
  /** Requests that were stopped, for the warnings. */
  blocked: Set<string>;
}

export const newMenuBudget = (): MenuBudget => ({ tried: new Set(), clicks: 0, blocked: new Set() });

interface Candidate {
  key: string;
  name: string;
  /** Value of the element's `data-q-ace-menu` mark. */
  mark: number;
}

/** Marks the menu-like elements that can be seen now with `data-q-ace-menu` and returns them. */
async function candidates(page: Page): Promise<Candidate[]> {
  const found = await page.evaluate(() => {
    const selector = [
      '[aria-haspopup]:not([aria-haspopup="false"])',
      '[aria-expanded="false"]',
      'summary',
      '[role="tab"]',
      '[role="menuitem"]',
      ...['nav', 'header', 'aside', '[role="navigation"]', '[role="menubar"]', '[role="menu"]'].flatMap((area) => [`${area} button`, `${area} [role="button"]`]),
    ].join(',');
    const out: Array<{ key: string; name: string; mark: number }> = [];
    document.querySelectorAll('[data-q-ace-menu]').forEach((el) => el.removeAttribute('data-q-ace-menu'));
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      if (!el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue;
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('form')) continue;
      // A real link is followed by the crawler without clicking it.
      const href = el.closest('a')?.getAttribute('href');
      if (href && !href.startsWith('#') && !href.startsWith('javascript:')) continue;
      const name = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      if (!name || name.length > 60) continue;
      const key = `${el.tagName}|${el.getAttribute('role') ?? ''}|${name}`;
      if (out.some((c) => c.key === key)) continue;
      el.setAttribute('data-q-ace-menu', String(out.length));
      out.push({ key, name, mark: out.length });
    }
    return out;
  });
  return found.filter((c) => !isUnsafeMenuName(c.name));
}

/** The links that can be seen now. */
async function visibleLinks(page: Page): Promise<Map<string, string>> {
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
      .filter((a) => a.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }))
      .map((a) => [a.href, (a.getAttribute('aria-label') || a.innerText || '').replace(/\s+/g, ' ').trim()] as [string, string]),
  );
  return new Map(links);
}

async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(300);
  await page.waitForLoadState('load', { timeout: 5000 }).catch(() => undefined);
}

async function open(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await settle(page);
}

async function click(page: Page, key: string): Promise<boolean> {
  const found = (await candidates(page)).find((c) => c.key === key);
  if (!found) return false;
  try {
    await page.locator(`[data-q-ace-menu="${found.mark}"]`).click({ timeout: 3000 });
  } catch {
    return false; // covered or moving: not worth waiting for
  }
  await settle(page);
  return true;
}

const withoutHash = (url: string) => url.split('#')[0]!;

/**
 * Opens the menus of the page at `url`, one at a time from a fresh load, and returns the ways they lead to other places.
 * `blockUrl` says which addresses must not be requested at all (log out and the like).
 */
export async function exploreMenus(page: Page, url: string, budget: MenuBudget, blockUrl: (u: string) => boolean): Promise<MenuFindings> {
  const routes: MenuRoute[] = [];
  const hidden = new Set<string>();
  const guard = async (route: Route) => {
    const request = route.request();
    const method = request.method();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) || blockUrl(request.url())) {
      budget.blocked.add(`${method} ${new URL(request.url()).pathname}`);
      return route.abort();
    }
    return route.fallback();
  };
  await page.route('**/*', guard);
  try {
    await open(page, url);
    const queue: Candidate[][] = (await candidates(page)).filter((c) => !budget.tried.has(c.key)).map((c) => [c]);
    for (const chain of queue) budget.tried.add(chain[0]!.key);
    while (queue.length > 0 && budget.clicks < MAX_MENU_CLICKS) {
      const chain = queue.shift()!;
      await open(page, url);
      let reached = true;
      for (const step of chain.slice(0, -1)) reached &&= await click(page, step.key);
      if (!reached) continue;
      const here = withoutHash(page.url());
      const linksBefore = await visibleLinks(page);
      const before = new Set((await candidates(page)).map((c) => c.key));
      budget.clicks++;
      if (!(await click(page, chain.at(-1)!.key))) continue;
      const clicks = chain.map((c) => c.name);
      if (withoutHash(page.url()) !== here) {
        routes.push({ clicks, url: page.url() });
        continue;
      }
      for (const [href, name] of await visibleLinks(page)) {
        if (linksBefore.has(href) || !name || isUnsafeMenuName(name)) continue;
        hidden.add(href);
        routes.push({ clicks: [...clicks, name], url: href });
      }
      if (chain.length >= MAX_CHAIN) continue;
      for (const next of await candidates(page)) {
        if (before.has(next.key) || budget.tried.has(next.key)) continue;
        budget.tried.add(next.key);
        queue.push([...chain, next]);
      }
    }
  } finally {
    await page.unroute('**/*', guard);
  }
  return { routes, hidden };
}
