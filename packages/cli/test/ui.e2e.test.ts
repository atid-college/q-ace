import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..', '..');
const cli = join(root, 'packages', 'cli', 'dist', 'index.js');

describe('q-ace ui', () => {
  it('starts on 127.0.0.1, serves the built client with the token and rejects requests without it', async () => {
    const child = spawn(process.execPath, [cli, 'ui', '--no-open', '--port', '0'], { cwd: join(root, 'examples', 'todomvc'), stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const url = await new Promise<string>((resolveUrl, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('no URL printed: ' + out)), 15000);
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          const m = /(http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolveUrl(m[1]!);
          }
        });
        child.on('exit', (code) => reject(new Error('exited ' + code + ': ' + out)));
      });
      const origin = new URL(url).origin;
      expect((await fetch(origin + '/api/info')).status).toBe(401);
      const login = await fetch(url, { redirect: 'manual' });
      expect(login.status).toBe(302);
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      const page = await fetch(origin + '/', { headers: { cookie } });
      expect(await page.text()).toContain('/app.js');
      const js = await fetch(origin + '/app.js', { headers: { cookie } });
      expect(js.status).toBe(200);
      const suites = (await (await fetch(origin + '/api/suites', { headers: { cookie } })).json()) as { suites: Array<{ name: string }> };
      expect(suites.suites[0]!.name).toBe('TodoMVC');
    } finally {
      child.kill();
    }
  }, 40_000);
});
