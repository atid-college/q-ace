import type { Locator, Page } from '@playwright/test';

/** A way to find one element, expressed with Playwright's recommended locator kinds. */
export type BaseLocatorSpec =
  | { by: 'role'; role: string; name?: string; exact?: boolean; nth?: number }
  | { by: 'label'; text: string; exact?: boolean; nth?: number }
  | { by: 'placeholder'; text: string; nth?: number }
  | { by: 'testid'; id: string; nth?: number }
  | { by: 'text'; text: string; exact?: boolean; nth?: number };

/**
 * `within` scopes an element by a stable container that carries the item's text instead of by position:
 * `page.getByRole('listitem').filter({ hasText: 'Walk the dog' }).getByRole('checkbox')`.
 */
export type LocatorSpec =
  | BaseLocatorSpec
  | { by: 'within'; container: BaseLocatorSpec; hasText: string; target: BaseLocatorSpec; nth?: number };

/** The primary locator for an element plus alternatives that `q-ace heal` tries before any LLM call. */
export interface ElementTarget {
  primary: LocatorSpec;
  fallbacks: LocatorSpec[];
  /** URL path of the page the element was found on; groups locators into classes with `codeStyle: pom`. */
  page?: string;
}

/** Single-quoted JS string literal. */
export function q(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;
}

export function specToCode(spec: LocatorSpec, page = 'page'): string {
  let code: string;
  switch (spec.by) {
    case 'role': {
      const opts: string[] = [];
      if (spec.name !== undefined) opts.push(`name: ${q(spec.name)}`);
      if (spec.exact) opts.push('exact: true');
      code = `${page}.getByRole(${q(spec.role)}${opts.length ? `, { ${opts.join(', ')} }` : ''})`;
      break;
    }
    case 'label':
      code = `${page}.getByLabel(${q(spec.text)}${spec.exact ? ', { exact: true }' : ''})`;
      break;
    case 'placeholder':
      code = `${page}.getByPlaceholder(${q(spec.text)})`;
      break;
    case 'testid':
      code = `${page}.getByTestId(${q(spec.id)})`;
      break;
    case 'text':
      code = `${page}.getByText(${q(spec.text)}${spec.exact ? ', { exact: true }' : ''})`;
      break;
    case 'within': {
      const scope = `${specToCode(spec.container, page)}.filter({ hasText: ${q(spec.hasText)} })`;
      code = specToCode(spec.target, scope);
      break;
    }
  }
  return spec.nth !== undefined ? `${code}.nth(${spec.nth})` : code;
}

/** `root` is the page, or a container locator when resolving the inner part of a `within` spec. */
export function specToLocator(root: Page | Locator, spec: LocatorSpec): Locator {
  const page = root as Page;
  let loc: Locator;
  switch (spec.by) {
    case 'role':
      loc = page.getByRole(spec.role as Parameters<Page['getByRole']>[0], {
        ...(spec.name !== undefined ? { name: spec.name } : {}),
        ...(spec.exact ? { exact: true } : {}),
      });
      break;
    case 'label':
      loc = page.getByLabel(spec.text, spec.exact ? { exact: true } : {});
      break;
    case 'placeholder':
      loc = page.getByPlaceholder(spec.text);
      break;
    case 'testid':
      loc = page.getByTestId(spec.id);
      break;
    case 'text':
      loc = page.getByText(spec.text, spec.exact ? { exact: true } : {});
      break;
    case 'within': {
      const scope = specToLocator(root, spec.container).filter({ hasText: spec.hasText });
      loc = specToLocator(scope, spec.target);
      break;
    }
  }
  return spec.nth !== undefined ? loc.nth(spec.nth) : loc;
}

/** Roles whose accessible name is a stable, human-meaningful handle. */
const NAMED_ROLES_OK = (role: string, name: string | undefined) => role !== 'generic' && !!name;

interface ElementInfo {
  testId: string | null;
  labelText: string | null;
  placeholder: string | null;
  text: string | null;
  tag: string;
}

/**
 * Turns an element found through an `aria-ref` into stable locators.
 * Order of preference: role+name, test id, label, placeholder, visible text.
 * The first candidate that matches exactly this element becomes primary; others that also do are fallbacks.
 */
export async function buildTarget(
  page: Page,
  ref: string,
  entry: { role: string; name?: string | undefined } | undefined,
  testIdAttribute = 'data-testid',
): Promise<ElementTarget> {
  const handle = await page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 3000 }).catch(() => null);
  if (!handle) throw new Error(`element ref "${ref}" is not on the page`);
  try {
    const info = (await handle.evaluate((el, attr) => {
      const e = el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> };
      const labels = e.labels ? Array.from(e.labels).map((l) => (l.textContent ?? '').trim()).filter(Boolean) : [];
      const text = (e.innerText ?? '').trim();
      return {
        testId: e.getAttribute(attr),
        labelText: e.getAttribute('aria-label') ?? labels[0] ?? null,
        placeholder: e.getAttribute('placeholder'),
        text: text && text.length <= 80 && !text.includes('\n') ? text : null,
        tag: e.tagName.toLowerCase(),
      };
    }, testIdAttribute)) as ElementInfo;

    const candidates: BaseLocatorSpec[] = [];
    if (entry && NAMED_ROLES_OK(entry.role, entry.name)) {
      candidates.push({ by: 'role', role: entry.role, name: entry.name! });
      candidates.push({ by: 'role', role: entry.role, name: entry.name!, exact: true });
    }
    if (info.testId) candidates.push({ by: 'testid', id: info.testId });
    if (info.labelText) candidates.push({ by: 'label', text: info.labelText, exact: true });
    if (info.placeholder) candidates.push({ by: 'placeholder', text: info.placeholder });
    if (info.text) candidates.push({ by: 'text', text: info.text, exact: true });

    const unique: LocatorSpec[] = [];
    for (const spec of candidates) {
      if (await isExactly(page, spec, handle)) unique.push(spec);
    }
    // When both role locators are unique, keep the exact one: the loose one matches parts of names, so "Shop"
    // also finds "Continue shopping" on the next page that has both.
    if (unique.some((s) => s.by === 'role' && s.exact)) {
      const looseRoleIdx = unique.findIndex((s) => s.by === 'role' && !s.exact);
      if (looseRoleIdx >= 0) unique.splice(looseRoleIdx, 1);
    }

    if (unique.length > 0) {
      return { primary: unique[0]!, fallbacks: unique.slice(1, 4) };
    }
    // Nothing unique: prefer scoping by a stable container that carries the item's text (position-independent).
    const scoped = await scopeByContainer(page, handle, candidates, entry);
    if (scoped) {
      // Keep the positional form as a fallback for `q-ace heal`.
      const positional = await positionalSpec(page, candidates, handle);
      return { primary: scoped, fallbacks: positional ? [positional] : [] };
    }
    // Last resort: disambiguate by position.
    const positional = await positionalSpec(page, candidates, handle);
    if (positional) return { primary: positional, fallbacks: [] };
    throw new Error(`could not build a stable locator for ref "${ref}"`);
  } finally {
    await handle.dispose();
  }
}

interface ContainerInfo {
  role: string | null;
  testId: string | null;
  text: string;
}

const IMPLICIT_CONTAINER_ROLES: Record<string, string> = { li: 'listitem', tr: 'row', article: 'article' };

async function scopeByContainer(
  page: Page,
  handle: import('@playwright/test').ElementHandle,
  candidates: BaseLocatorSpec[],
  entry: { role: string; name?: string | undefined } | undefined,
): Promise<LocatorSpec | undefined> {
  const containers = (await handle.evaluate((el, implicit) => {
    const out: Array<{ role: string | null; testId: string | null; text: string }> = [];
    let cur = el.parentElement;
    for (let depth = 0; cur && cur !== document.body && depth < 8; depth++, cur = cur.parentElement) {
      const role = cur.getAttribute('role') ?? implicit[cur.tagName.toLowerCase()] ?? null;
      const testId = cur.getAttribute('data-testid');
      if (!role && !testId) continue;
      const line = ((cur as HTMLElement).innerText ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
      if (line && line.length <= 80) out.push({ role, testId, text: line });
    }
    return out;
  }, IMPLICIT_CONTAINER_ROLES)) as ContainerInfo[];

  // The inner part may be role-only (nameless), since the container already narrows it down.
  const inner: BaseLocatorSpec[] = [...candidates];
  if (entry && entry.role !== 'generic') inner.push({ by: 'role', role: entry.role });

  for (const c of containers) {
    const containerSpecs: BaseLocatorSpec[] = [];
    if (c.role) containerSpecs.push({ by: 'role', role: c.role });
    if (c.testId) containerSpecs.push({ by: 'testid', id: c.testId });
    for (const container of containerSpecs) {
      for (const target of inner) {
        const spec: LocatorSpec = { by: 'within', container, hasText: c.text, target };
        if (await isExactly(page, spec, handle)) return spec;
      }
    }
  }
  return undefined;
}

async function positionalSpec(
  page: Page,
  candidates: BaseLocatorSpec[],
  handle: import('@playwright/test').ElementHandle,
): Promise<LocatorSpec | undefined> {
  {
    for (const spec of candidates) {
      const all = specToLocator(page, spec);
      const count = await all.count();
      for (let i = 0; i < count; i++) {
        const same = await all.nth(i).evaluate((el, h) => el === h, handle).catch(() => false);
        if (same) return { ...spec, nth: i } as LocatorSpec;
      }
    }
  }
  return undefined;
}

async function isExactly(page: Page, spec: LocatorSpec, handle: import('@playwright/test').ElementHandle): Promise<boolean> {
  const loc = specToLocator(page, spec);
  if ((await loc.count()) !== 1) return false;
  return loc.first().evaluate((el, h) => el === h, handle).catch(() => false);
}
