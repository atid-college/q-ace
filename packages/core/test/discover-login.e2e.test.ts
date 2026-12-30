import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discover, openBrowser } from '../src/compile/index.js';
import { parseSuite } from '../src/load.js';

// A tiny app: "/" shows only a login form; after a valid login (cookie) it links to two more pages.
let server: Server;
let base = '';
const hits: string[] = [];
const html = (body: string) => `<!doctype html><title>t</title>${body}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    const authed = (req.headers.cookie ?? '').includes('s=1');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.method === 'POST' && req.url === '/login') {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        const ok = new URLSearchParams(data).get('password') === 'secret-pw-123';
        res.statusCode = 302;
        if (ok) res.setHeader('set-cookie', 's=1; Path=/');
        res.setHeader('location', ok ? '/' : '/');
        res.end();
      });
      return;
    }
    if (req.url === '/' && !authed) return res.end(html('<h1>Sign in</h1><form method="post" action="/login"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button type="submit">Log in</button></form>'));
    if (req.url === '/') return res.end(html('<h1>Home</h1><a href="/orders">Orders</a> <a href="/profile">Profile</a> <a href="/cart?item=Tea">Add Tea</a>'));
    if (!authed) return res.end(html('<h1>Sign in</h1><form method="post" action="/login"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label></form>'));
    res.end(html(`<h1>${req.url === '/orders' ? 'Orders' : 'Profile'}</h1>`));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe('discover --login', () => {
  it('logs in once with env credentials, crawls behind the login and never writes the values', async () => {
    const browser = await openBrowser();
    try {
      const env = { TEST_USER: 'dana@example.com', PASSWORD: 'secret-pw-123' };
      const r = await discover({ url: base, browser, login: { env } });
      expect(r.loggedIn).toBe(true);
      expect(r.pages.map((p) => p.path).sort()).toEqual(['/', '/orders', '/profile']);
      expect(r.yaml).not.toContain('secret-pw-123');
      expect(r.yaml).not.toContain('dana@example.com');
      expect(r.yaml).toContain('${TEST_USER}');
      expect(r.yaml).toContain('${PASSWORD}');
      const suite = parseSuite(r.yaml, 'd.yaml');
      expect(Object.keys(suite.flows)).toEqual(['login']);
      expect(suite.flows.login).toEqual(['Navigate to /', 'Enter "${TEST_USER}" in the Email field', 'Enter "${PASSWORD}" in the Password field', 'Click "Log in"']);
      expect(suite.tests.every((t) => typeof t.steps[0] === 'object' && 'use' in t.steps[0]!)).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60000);

  it('warns and goes on when the password is wrong', async () => {
    const browser = await openBrowser();
    try {
      const r = await discover({ url: base, browser, login: { env: { TEST_USER: 'a@b.c', PASSWORD: 'nope' } } });
      expect(r.loggedIn).toBeUndefined();
      expect(r.warnings.join('\n')).toContain('still shown');
      expect(r.yaml).not.toContain('nope');
    } finally {
      await browser.close();
    }
  }, 60000);

  it('refuses to start when a variable is missing', async () => {
    const browser = await openBrowser();
    try {
      await expect(discover({ url: base, browser, login: { env: { PASSWORD: 'x' } } })).rejects.toThrow('TEST_USER');
    } finally {
      await browser.close();
    }
  }, 60000);

  it('never follows a link that looks like an action (it would change the app) and says so', async () => {
    const browser = await openBrowser();
    try {
      hits.length = 0;
      const r = await discover({ url: base, browser, login: { env: { TEST_USER: 'a@b.c', PASSWORD: 'secret-pw-123' } } });
      expect(hits.some((h) => h.startsWith('/cart'))).toBe(false);
      expect(r.pages.map((p) => p.path)).not.toContain('/cart?item=Tea');
      expect(r.warnings.join(' ')).toContain('Add Tea');
    } finally {
      await browser.close();
    }
  }, 60000);
});
