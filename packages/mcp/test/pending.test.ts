import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyLock, loadSuiteFile, writeLock } from '@q-ace-dev/core';
import { expandTest } from '@q-ace-dev/core/compile';
import { Workspace } from '../src/index.js';

// No browser and no app: every step is already in the lock file, as when another test has the same steps.
const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-mcp-pending', `run-${process.pid}`);
const suiteFile = join(work, 'suites', 'agent.yaml');
const spec = join(work, 'tests', 'generated', 'agent.spec.ts');

const test1 = `  - id: AG-001
    title: Fill the login form
    steps:
      - Navigate to /login
      - Enter "dana@example.com" in the email field
      - Enter "secret" in the password field
`;
const suiteYaml = (tests: string) => `suite: Agent\nbaseURL: http://127.0.0.1:9\ntests:\n${tests}`;

let ws: Workspace;
const listing = async () => (await ws.callTool('get_pending_steps', {})).text;

beforeAll(() => {
  mkdirSync(join(work, 'suites'), { recursive: true });
  writeFileSync(suiteFile, suiteYaml(test1));
  const suite = loadSuiteFile(suiteFile);
  const lock = emptyLock();
  for (const s of expandTest(suite, suite.tests[0]!.steps)) lock.steps[s.hash] = { actions: [{ type: 'goto', url: '/login' }], compiledAt: new Date().toISOString() };
  writeLock(join(work, 'q-ace.lock.json'), lock);
  ws = new Workspace({ cwd: work });
});

afterAll(async () => {
  await ws.close();
  rmSync(join(work, '..'), { recursive: true, force: true });
});

describe('get_pending_steps and tests without generated code', () => {
  it('does not call a test compiled when its code was never written', async () => {
    const text = await listing();
    expect(text).toContain('AG-001  Fill the login form: not generated yet');
    expect(text).not.toContain('Nothing needs the agent.');
    expect(text).toContain('Next: start_test');

    const started = await ws.callTool('start_test', { file: 'suites/agent.yaml', test: 'AG-001' });
    expect(started.isError).toBeUndefined();
    expect(existsSync(spec)).toBe(true);
    expect(await listing()).toContain('AG-001  Fill the login form: compiled');
    expect(await listing()).toContain('Nothing needs the agent.');
  });

  it('notices a test added after the spec was written', async () => {
    writeFileSync(suiteFile, suiteYaml(test1 + test1.replace('AG-001', 'AG-002')));
    expect(await listing()).toContain('AG-002  Fill the login form: not generated yet');
    await ws.callTool('start_test', { file: 'suites/agent.yaml', test: 'AG-002' });
    expect(await listing()).toContain('AG-002  Fill the login form: compiled');
  });

  it('leaves a hand-edited spec that has the test alone', async () => {
    writeFileSync(spec, readFileSync(spec, 'utf8') + '// my edit\n');
    expect(await listing()).toContain('AG-001  Fill the login form: compiled');
  });

  it('warns that generating a missing test overwrites hand edits', async () => {
    writeFileSync(suiteFile, suiteYaml(test1 + test1.replace('AG-001', 'AG-002') + test1.replace('AG-001', 'AG-003')));
    expect(await listing()).toMatch(/AG-003 .*not generated yet.*overwrites the hand edits in tests\/generated\/agent\.spec\.ts/);
  });

  it('gives a next step for uncompiled tests that need no answers', async () => {
    writeFileSync(suiteFile, suiteYaml(test1 + test1.replace('AG-001', 'AG-004').replace('/login', '/other')));
    const text = await listing();
    expect(text).toContain('AG-004  Fill the login form: 1 of 3 steps to compile, about 0 need you');
    expect(text).not.toContain('Nothing needs the agent.');
  });
});
