import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject, discover } from '../src/compile/index.js';
import { isUnsafeMenuName } from '../src/compile/menus.js';
import { loadConfig } from '../src/config.js';
import { runAndCollectFailures } from '../src/heal-report.js';
import { parseSuite } from '../src/load.js';

// Every page below the home page can only be reached by clicking something that is not a plain link.
const home = `<h1>Home</h1>
<header>
  <button aria-haspopup="true" aria-expanded="false" id="products">Products</button>
  <div id="drop"></div>
  <nav>
    <button id="reports">Reports</button>
    <button aria-expanded="false" id="more">More</button>
    <ul id="hidden" style="display:none"><li><a href="/help">Help center</a></li></ul>
    <button id="stats">Statistics</button>
    <button onclick="fetch('/api/danger',{method:'POST'})">Log out</button>
    <button onclick="fetch('/api/danger',{method:'POST'})">Delete everything</button>
    <form action="/form-sent"><button>Search</button></form>
  </nav>
</header>
<script>
  const el = (id) => document.getElementById(id);
  // links created only when the menu opens, with a submenu inside
  el('products').onclick = () => {
    el('drop').innerHTML = '<a href="/laptops">Laptops</a> <button role="menuitem" id="acc" aria-haspopup="true">Accessories</button><span id="sub"></span>';
    el('acc').onclick = () => { el('sub').innerHTML = '<a href="/cables">Cables</a>'; };
  };
  // navigation without any link (single page app)
  el('reports').onclick = () => { history.pushState({}, '', '/reports'); document.querySelector('h1').textContent = 'Reports'; };
  // a link that is in the page but hidden until the menu opens
  el('more').onclick = () => { el('hidden').style.display = 'block'; };
  // an innocent name that writes to the server: the request must be stopped
  el('stats').onclick = () => { fetch('/api/track', { method: 'POST' }).catch(() => {}); };
</script>`;

const simple = (title: string) => `<h1>${title}</h1>`;
const pages: Record<string, string> = { '/': home, '/laptops': simple('Laptops'), '/cables': simple('Cables'), '/help': simple('Help center'), '/reports': simple('Reports') };

const hits: string[] = [];
let server: Server;
const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-menus', `run-${process.pid}`);
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const body = pages[req.url ?? ''];
    res.statusCode = body ? 200 : 404;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(body ? `<!doctype html><title>T ${req.url}</title>${body}` : 'not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'playwright.config.ts'), "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'tests/generated', use: { actionTimeout: 3000 } });\n");
});
afterAll(() => {
  server.close();
  rmSync(join(work, '..'), { recursive: true, force: true });
});

describe('discover --menus', () => {
  it('knows which names must not be clicked', () => {
    for (const name of ['Log out', 'Sign Out', 'Delete everything', 'Add to cart', 'Save', 'התנתק', 'מחק חשבון']) expect(isUnsafeMenuName(name), name).toBe(true);
    for (const name of ['Products', 'Reports', 'Settings', 'More', 'Address book', 'מוצרים', 'הגדרות']) expect(isUnsafeMenuName(name), name).toBe(false);
  });

  it('finds nothing behind the menus without the option', async () => {
    const r = await discover({ url: base });
    expect(r.pages.map((p) => p.path).sort()).toEqual(['/', '/help']);
    expect(r.yaml).toContain('Nothing was clicked or submitted');
  }, 120_000);

  it('opens menus, submenus and buttons, changes nothing, and drafts tests that pass', async () => {
    hits.length = 0;
    const r = await discover({ url: base, menus: true });
    expect(r.pages.map((p) => p.path).sort()).toEqual(['/', '/cables', '/help', '/laptops', '/reports']);
    expect(hits.filter((h) => !h.startsWith('GET '))).toEqual([]);
    expect(hits.some((h) => h.includes('form-sent'))).toBe(false);
    expect(r.warnings.join('\n')).toContain('POST /api/track');

    const suite = parseSuite(r.yaml, 'discovered.yaml');
    const menuTests = suite.tests.filter((t) => t.tags.includes('menu'));
    expect(menuTests.map((t) => t.title).sort()).toEqual([
      'Open "More" > "Help center" from /',
      'Open "Products" > "Accessories" > "Cables" from /',
      'Open "Products" > "Laptops" from /',
      'Open "Reports" from /',
    ]);
    // the hidden link gets no test that clicks it directly
    expect(suite.tests.map((t) => t.title)).not.toContain('Open "Help center" from /');

    writeFileSync(join(work, 'suites', 'discovered.yaml'), r.yaml);
    expect((await compileProject({ cwd: work, config: loadConfig(work) })).failed).toBe(0);
    expect((await runAndCollectFailures(work, [])).passed).toBe(true);
  }, 240_000);
});
