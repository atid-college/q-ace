import { describe, expect, it } from 'vitest';
import { classifyFailure, markerAtLine, parsePlaywrightReport } from '../src/failures.js';

describe('classifyFailure', () => {
  it.each([
    ['Error: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole(\'button\')', 'locator'],
    ['Error: expect(locator).toBeVisible() failed\n\nLocator: getByText', 'assertion'],
    ['Error: expect(page).toHaveURL(expected) failed', 'assertion'],
    ['Test timeout of 30000ms exceeded.', 'timeout'],
    ['Test timeout of 30000ms exceeded.\n\nError: locator.click: Test timeout of 30000ms exceeded.\n  - waiting for getByRole(\'button\')', 'locator'],
    ['Error: page.goto: net::ERR_CONNECTION_REFUSED at http://x', 'environment'],
    ['Error: Q-Ace could not compile this step: locator.click: Timeout 5000ms exceeded. Fix the step', 'not-compiled'],
    ['Error: Q-Ace has no compiled code for this step (it is new or was changed).', 'not-compiled'],
    ['something odd', 'unknown'],
  ])('%s -> %s', (msg, kind) => {
    expect(classifyFailure(msg)).toBe(kind);
  });
});

describe('parsePlaywrightReport', () => {
  const report = (errors: Array<{ message: string; location?: { file: string; line: number } }>) => ({
    suites: [{ specs: [{ title: 'TC-1 x', tests: [{ results: [{ status: 'timedOut', error: { message: errors[0]!.message }, errors }] }] }] }],
  });
  const timeout = { message: 'Test timeout of 30000ms exceeded.' };

  it('reads the action behind a test timeout: a missing element is a locator problem', () => {
    const action = { message: "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('link')", location: { file: 'a.spec.ts', line: 7 } };
    const [f] = parsePlaywrightReport('.', report([timeout, action]));
    expect(f).toMatchObject({ kind: 'locator', line: 7 });
  });

  it('keeps a test timeout during an assertion an assertion, and a bare one a timeout', () => {
    const assertion = { message: 'Error: expect(locator).toBeVisible() failed' };
    expect(parsePlaywrightReport('.', report([timeout, assertion]))[0]!.kind).toBe('assertion');
    expect(parsePlaywrightReport('.', report([timeout]))[0]!.kind).toBe('timeout');
  });
});

describe('classifyFailure with a code frame', () => {
  const log = "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('link')\n\n";

  it('ignores an expect on a neighbouring line', () => {
    const frame = "  17 |   await test.step('x', async () => {\n> 18 |     await page.getByRole('link').click();\n     |                  ^\n  19 |     await expect(page.getByText('Tea')).toBeVisible();";
    expect(classifyFailure(log + frame)).toBe('locator');
  });

  it('never heals when the failing line is an expect', () => {
    const frame = "> 19 |     await expect(page.getByText('Tea')).toBeVisible();\n     |           ^";
    expect(classifyFailure("Test timeout of 30000ms exceeded.\n  - waiting for getByText('Tea')\n\n" + frame)).toBe('assertion');
  });
});

describe('markerAtLine', () => {
  it('finds the marker above the failing line', () => {
    const src = ['a', '// @q-ace TC-1#2 h:abc123', "await test.step('x', async () => {", '  await page.click();', '});'].join('\n');
    expect(markerAtLine(src, 4)).toEqual({ testId: 'TC-1', stepIndex: 2, hash: 'abc123' });
    expect(markerAtLine(src, 1)).toBeUndefined();
  });
});
