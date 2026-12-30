import { describe, expect, it } from 'vitest';
import { matchByFieldTexts, type FieldTexts } from '../src/compile/parser.js';
import { specToCode, type LocatorSpec } from '../src/compile/locator.js';

const field = (ref: string, name: string, ...texts: string[]): FieldTexts => ({ entry: { ref, role: 'textbox', name }, texts });

describe('matchByFieldTexts (placeholder / aria-label / label)', () => {
  const fields = [
    field('e1', 'New Todo Input', 'What needs to be done?', 'New Todo Input'),
    field('e2', 'Search box', 'Search todos', 'Search box'),
  ];
  it('matches a placeholder exactly, ignoring case and spacing', () => {
    expect(matchByFieldTexts(fields, 'what  needs to be DONE?')?.ref).toBe('e1');
  });
  it('falls back to a unique substring match', () => {
    expect(matchByFieldTexts(fields, 'needs to be')?.ref).toBe('e1');
  });
  it('returns undefined when nothing or more than one field qualifies', () => {
    expect(matchByFieldTexts(fields, 'Nothing like this')).toBeUndefined();
    expect(matchByFieldTexts(fields, 'todo')).toBeUndefined(); // both fields contain "todo"
    expect(matchByFieldTexts([field('a', 'x', 'Email'), field('b', 'y', 'Email')], 'Email')).toBeUndefined();
  });
  it('prefers a unique exact match over several loose ones', () => {
    const f = [field('a', 'x', 'Search'), field('b', 'y', 'Search todos')];
    expect(matchByFieldTexts(f, 'Search')?.ref).toBe('a');
  });
  it('ignores empty names', () => {
    expect(matchByFieldTexts(fields, '  ')).toBeUndefined();
  });
});

describe('specToCode for scoped locators', () => {
  it('chains container, text filter and inner locator', () => {
    const spec: LocatorSpec = {
      by: 'within',
      container: { by: 'role', role: 'listitem' },
      hasText: "Walk the dog's",
      target: { by: 'role', role: 'checkbox' },
    };
    expect(specToCode(spec)).toBe("page.getByRole('listitem').filter({ hasText: 'Walk the dog\\'s' }).getByRole('checkbox')");
  });
  it('keeps nth on the inner locator and on the whole spec', () => {
    const inner: LocatorSpec = { by: 'within', container: { by: 'testid', id: 'row' }, hasText: 'A', target: { by: 'testid', id: 't', nth: 1 } };
    expect(specToCode(inner)).toBe("page.getByTestId('row').filter({ hasText: 'A' }).getByTestId('t').nth(1)");
    expect(specToCode({ ...inner, nth: 0 })).toBe("page.getByTestId('row').filter({ hasText: 'A' }).getByTestId('t').nth(1).nth(0)");
  });
  it('plain specs are unchanged', () => {
    expect(specToCode({ by: 'role', role: 'button', name: 'Save' })).toBe("page.getByRole('button', { name: 'Save' })");
    expect(specToCode({ by: 'testid', id: 'x', nth: 2 })).toBe("page.getByTestId('x').nth(2)");
  });
});
