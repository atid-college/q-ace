import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileProject } from '../src/compile/index.js';
import { loadConfig } from '../src/config.js';
import { readLock, type LockFile } from '../src/lock.js';

const work = mkdtempSync(join(tmpdir(), 'q-ace-relocate-'));
let server: Server;
/** What the page offers; changed between compiles, like an application that is being developed. */
let add = '<a href="#" onclick="document.body.append(\'Added\')">Add Coffee</a>';

const suite = (tests: number) => `suite: Shop
baseURL: \${RELOCATE_URL}
tests:
${Array.from(
  { length: tests },
  (_, i) => `  - id: TC-00${i + 1}
    title: Add ${i + 1}
    steps:
      - Navigate to /
      - step: Click "Add Coffee"
        expect: The text "Added" is displayed
      - Click "Shop"${i ? `\n      - Navigate to /?run=${i}` : ''}
`,
).join('')}`;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>Shop</title><a href="#">Shop</a> ${add}`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.RELOCATE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(work, 'suites'), { recursive: true });
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(work, { recursive: true, force: true });
});

const compile = async (tests: number) => {
  writeFileSync(join(work, 'suites', 'shop.yaml'), suite(tests));
  const log: string[] = [];
  const report = await compileProject({ cwd: work, config: loadConfig(work), provider: undefined, log: (m: string) => log.push(m) });
  return { report, log: log.join('\n') };
};
const targets = (lock: LockFile) => Object.values(lock.steps).flatMap((s) => s.actions.flatMap((a) => (a.type === 'click' ? [a.target.primary] : [])));
const lock = () => readLock(join(work, 'q-ace.lock.json'));

describe('compiling against a page that changed (real browser, no LLM)', () => {
  it('saves the exact name, so a longer name with the same letters does not match later', async () => {
    expect((await compile(1)).report.failed).toBe(0);
    expect(targets(lock())).toContainEqual({ by: 'role', role: 'link', name: 'Shop', exact: true });
  }, 60_000);

  it('finds a saved element again when it no longer matches, and keeps the checks', async () => {
    add = '<a href="#" role="button" onclick="document.body.append(\'Added\')">Add Coffee</a> <a href="#">Continue shopping</a>';
    const { report, log } = await compile(2);
    expect(report.failed).toBe(0);
    expect(log).toContain('compiled again');
    expect(targets(lock())).toContainEqual({ by: 'role', role: 'button', name: 'Add Coffee', exact: true });
    const step = Object.values(lock().steps).find((s) => s.actions.some((a) => a.type === 'click' && a.target.primary.by === 'role' && a.target.primary.role === 'button'));
    expect(step?.actions.at(-1)).toEqual({ type: 'expect', kind: 'textVisible', value: 'Added' });
  }, 60_000);

  it('keeps the saved step and fails when the element is really gone', async () => {
    add = '';
    const before = targets(lock());
    const { report } = await compile(3);
    expect(report.failed).toBe(1);
    expect(targets(lock())).toEqual(before);
  }, 60_000);
});
