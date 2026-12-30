// The suite list must say which tests have no generated code, also when nothing is left to compile.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyLock, loadConfig, loadSuiteFile, writeLock } from '@q-ace-dev/core';
import { expandTest, writeSuiteFiles } from '@q-ace-dev/core/compile';
import { createApp } from '../src/server.js';

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-ungenerated', `run-${process.pid}`);

const test1 = (id: string) => `  - id: ${id}\n    title: Health answers\n    steps:\n      - api: { url: "data:text/plain,ok", expect: { status: 200 } }\n`;
const suite = (...ids: string[]) => `suite: Demo\ntests:\n${ids.map(test1).join('')}`;

let app: ReturnType<typeof createApp>['app'];
type Listed = { file: string; pendingSteps: number; generated: boolean; ungenerated: string[] };
const listed = async (file: string) => {
  const res = await app.request('/api/suites', { headers: { host: '127.0.0.1:4173', cookie: 'qace_token=t' } });
  return ((await res.json()) as { suites: Listed[] }).suites.find((s) => s.file === file)!;
};

beforeAll(async () => {
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(join(work, 'suites', 'demo.yaml'), suite('D-001'));
  const loaded = loadSuiteFile(join(work, 'suites', 'demo.yaml'));
  const lock = emptyLock();
  for (const s of expandTest(loaded, loaded.tests[0]!.steps)) lock.steps[s.hash] = { actions: [{ type: 'goto', url: 'about:blank' }], compiledAt: '' };
  writeLock(join(work, 'q-ace.lock.json'), lock);
  await writeSuiteFiles(work, loadConfig(work), join(work, 'suites', 'demo.yaml'), loaded, lock);
  app = createApp({ cwd: work, token: 't' }).app;
});

afterAll(() => rmSync(join(work, '..'), { recursive: true, force: true }));

describe('suite status and tests without generated code', () => {
  it('has none after the code was written', async () => {
    expect(await listed('demo.yaml')).toMatchObject({ generated: true, ungenerated: [] });
  });

  it('lists a test added later whose steps are all cached', async () => {
    writeFileSync(join(work, 'suites', 'demo.yaml'), suite('D-001', 'D-002'));
    const s = await listed('demo.yaml');
    expect(s.pendingSteps).toBe(0);
    expect(s.ungenerated).toContain('D-002');
    expect(s.generated).toBe(false);
  });

  it('lists a suite that has no spec at all', async () => {
    writeFileSync(join(work, 'suites', 'copy.yaml'), suite('D-009'));
    expect(await listed('copy.yaml')).toMatchObject({ pendingSteps: 0, generated: false, ungenerated: ['D-009'] });
  });
});
