import { describe, expect, it } from 'vitest';
import { actionToCode, type CompiledAction } from '../src/compile/actions.js';
import { healEventsOf, inRunEventsFromReport, healedCountsFromReport } from '../src/inrun.js';
import { withFallbacks } from '../src/runtime/index.js';

const click: CompiledAction = {
  type: 'click',
  target: { primary: { by: 'role', role: 'button', name: 'Save' }, fallbacks: [{ by: 'testid', id: 'save' }, { by: 'text', text: 'Save' }] },
};

describe('in-run healing: code generation', () => {
  it('keeps the plain code unless a heal ref is given', () => {
    expect(actionToCode(click)).toBe("await page.getByRole('button', { name: 'Save' }).click();");
  });
  it('wraps actions that have fallbacks', () => {
    expect(actionToCode(click, 'abc:0')).toBe("await withFallbacks(page.getByRole('button', { name: 'Save' }), [page.getByTestId('save'), page.getByText('Save')], 'abc:0').click();");
    const fill: CompiledAction = { type: 'fill', target: click.type === 'click' ? click.target : { primary: { by: 'label', text: 'x' }, fallbacks: [] }, value: '${PASSWORD}' };
    expect(actionToCode(fill, 'abc:1')).toContain(".fill(env('PASSWORD'))");
  });
  it('wraps an action without fallbacks (an LLM may heal it), but never an assertion', () => {
    const plain: CompiledAction = { type: 'click', target: { primary: { by: 'label', text: 'x' }, fallbacks: [] } };
    expect(actionToCode(plain, 'abc:0')).toBe("await withFallbacks(page.getByLabel('x'), [], 'abc:0').click();");
    const expectAction: CompiledAction = { type: 'expect', kind: 'visible', target: click.type === 'click' ? click.target : plain.target };
    expect(actionToCode(expectAction, 'abc:2')).toBe("await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();");
  });
});

describe('in-run healing: events', () => {
  const ann = [{ type: 'q-ace-healed', description: JSON.stringify({ ref: 'abc:0', used: 1 }) }, { type: 'priority', description: 'high' }, { type: 'q-ace-healed', description: 'not json' }];
  it('reads only the q-ace annotations', () => {
    expect(healEventsOf('T-1 Title', 'a.spec.ts', ann)).toEqual([{ title: 'T-1 Title', file: 'a.spec.ts', ref: 'abc:0', used: 1 }]);
  });
  it('takes events of passed tests only, but counts every use for the history', () => {
    const report = {
      suites: [{ specs: [
        { title: 'T-1 ok', file: 'a.spec.ts', tests: [{ status: 'expected', annotations: ann }] },
        { title: 'T-2 broke', file: 'a.spec.ts', tests: [{ status: 'unexpected', annotations: ann }] },
      ] }],
    };
    expect(inRunEventsFromReport(report).map((e) => e.title)).toEqual(['T-1 ok']);
    expect([...healedCountsFromReport(report)]).toEqual([['T-1 ok', 1], ['T-2 broke', 1]]);
  });
});

describe('in-run healing: runtime helper', () => {
  const fake = (works: boolean, calls: string[], name: string) => {
    const act = async (o?: { timeout: number }) => {
      calls.push(`${name}:${o?.timeout}`);
      if (!works) throw new Error(`locator.click: Timeout ${o?.timeout}ms exceeded.\nCall log:\n  - waiting for getByRole('x')`);
    };
    return { click: act, dblclick: act, hover: act, check: act, uncheck: act, fill: act, selectOption: act, press: act };
  };
  it('does not touch the fallbacks while the primary works', async () => {
    const calls: string[] = [];
    await withFallbacks(fake(true, calls, 'p'), [fake(true, calls, 'f')], 'abc:0').click();
    expect(calls).toEqual(['p:5000']);
  });
  it('throws the primary error when no fallback works', async () => {
    const calls: string[] = [];
    await expect(withFallbacks(fake(false, calls, 'p'), [fake(false, calls, 'f1'), fake(false, calls, 'f2')], 'abc:0').click()).rejects.toThrow(/Timeout 5000ms/);
    expect(calls).toEqual(['p:5000', 'f1:3000', 'f2:3000']);
  });
  it('does not heal an error that is not a locator problem', async () => {
    const calls: string[] = [];
    const bad = { ...fake(true, calls, 'p'), click: async () => { throw new Error('Target page, context or browser has been closed'); } };
    await expect(withFallbacks(bad, [fake(true, calls, 'f')], 'abc:0').click()).rejects.toThrow(/closed/);
    expect(calls).toEqual([]);
  });
});
