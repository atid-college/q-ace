import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/data.js';
import { importTable } from '../src/import.js';
import { parseSuite } from '../src/load.js';

const csv = (s: string) => parseCsv(s.trim() + '\n');

describe('import of test-case tables', () => {
  it('converts one-row-per-step tables, merged cells and expected results', () => {
    const rows = csv(`
Test ID,Title,Step,Expected Result,Priority,Tags
TC-1,Login works,1. Navigate to /login,,High,smoke; auth
,,"Enter ""a@b.com"" in the Email field",,,
,,"Click ""Sign in""","The text ""Welcome"" is displayed",,
TC-2,Logout,"Click ""Logout""",URL contains /login,Medium,
`);
    const r = importTable(rows, 'cases.csv');
    expect(r.tests).toBe(2);
    expect(r.steps).toBe(4);
    expect(r.warnings).toEqual([]);
    const suite = parseSuite(r.yaml);
    expect(suite.suite).toBe('cases');
    expect(suite.tests[0]).toMatchObject({ id: 'TC-1', title: 'Login works', priority: 'high', tags: ['smoke', 'auth'] });
    expect(suite.tests[0]!.steps).toEqual(['Navigate to /login', 'Enter "a@b.com" in the Email field', { step: 'Click "Sign in"', expect: 'The text "Welcome" is displayed' }]);
    expect(suite.tests[1]!.steps).toEqual([{ step: 'Click "Logout"', expect: 'URL contains /login' }]);
  });

  it('recognizes Hebrew headers and priorities', () => {
    const r = importTable(csv(`
מזהה,שם,צעד,תוצאה צפויה,עדיפות,תגיות
T-1,כניסה,"לחץ על ""כניסה""","הטקסט ""ברוך הבא"" מוצג",גבוהה,בדיקת עשן
`), 'x.csv');
    expect(r.columns).toMatchObject({ id: 'מזהה', title: 'שם', step: 'צעד', expected: 'תוצאה צפויה', priority: 'עדיפות', tags: 'תגיות' });
    const t = parseSuite(r.yaml).tests[0]!;
    expect(t.priority).toBe('high');
    expect(t.tags).toEqual(['בדיקת-עשן']);
  });

  it('makes an expected result on a row without a step a verification step, or adds it to the previous step', () => {
    const r = importTable(csv(`
ID,Title,Step,Expected
A-1,One,Click Go,
,,,Page shows "Done"
A-2,Two,,Nothing broke
`), 'x.csv');
    const s = parseSuite(r.yaml);
    expect(s.tests[0]!.steps).toEqual([{ step: 'Click Go', expect: 'Page shows "Done"' }]);
    expect(s.tests[1]!.steps).toEqual([{ expect: 'Nothing broke' }]);
  });

  it('uses a mapping for unknown headers and fails clearly without a step column', () => {
    const rows = csv('Ref,Title,Do this\nR-1,Home,Open the site\n');
    expect(() => importTable(rows, 'x.csv')).toThrow(/No step column/);
    const r = importTable(rows, 'x.csv', { map: { id: 'Ref', step: 'Do this' } });
    expect(r.columns).toMatchObject({ id: 'Ref', title: 'Title', step: 'Do this' });
    expect(parseSuite(r.yaml).tests[0]!.id).toBe('R-1');
  });

  it('cleans ids, warns about problems and keeps going', () => {
    const r = importTable(csv(`
ID,Title,Step,Priority
Login 1,First,Click A,urgent-ish
Login 1,First,Click B,
Other,Second,Click C,
Login 1,First,Click D,
EMPTY,Third,,
`), 'x.csv');
    expect(parseSuite(r.yaml).tests.map((t) => t.id)).toEqual(['Login-1', 'Other']);
    expect(parseSuite(r.yaml).tests[0]!.steps).toHaveLength(3);
    const all = r.warnings.join('\n');
    expect(all).toContain('"Login 1" was changed to "Login-1"');
    expect(all).toContain('priority "urgent-ish"');
    expect(all).toContain('not next to each other');
    expect(all).toContain('EMPTY: no steps');
  });

  it('works without an ID column by starting a test at every new title', () => {
    const r = importTable(csv('Title,Step\nFirst,Click A\n,Click B\nSecond,Click C\n'), 'x.csv');
    expect(parseSuite(r.yaml).tests.map((t) => [t.id, t.title])).toEqual([['TC-001', 'First'], ['TC-002', 'Second']]);
  });

  it('keeps double quotes inside an unquoted CSV cell', () => {
    expect(parseCsv('a,b\n1,Click "Save" now\n')).toEqual([{ a: '1', b: 'Click "Save" now' }]);
  });
});
