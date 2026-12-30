import { describe, expect, it } from 'vitest';
import { parseSuite, SuiteError } from '../src/load.js';

const valid = `
suite: Demo
flows:
  login:
    - Click "Login"
tests:
  - id: TC-1
    title: Works
    steps:
      - Navigate to home
      - use: login
      - step: Open menu
        expect: Menu is visible
`;

describe('parseSuite', () => {
  it('accepts a valid suite and applies defaults', () => {
    const s = parseSuite(valid);
    expect(s.schemaVersion).toBe(1);
    expect(s.tags).toEqual([]);
    expect(s.tests[0]?.steps).toHaveLength(3);
  });

  it('accepts Hebrew steps', () => {
    const s = parseSuite('suite: בדיקה\ntests:\n  - id: TC-1\n    title: כניסה\n    steps:\n      - לחץ על "כניסה"\n');
    expect(s.tests[0]?.steps[0]).toBe('לחץ על "כניסה"');
  });

  it('rejects an unknown flow with a line number', () => {
    const bad = valid.replace('use: login', 'use: nope');
    try {
      parseSuite(bad, 'x.yaml');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SuiteError);
      const issue = (e as SuiteError).issues[0]!;
      expect(issue.message).toContain('unknown flow "nope"');
      expect(issue.line).toBeGreaterThan(0);
    }
  });

  it('rejects duplicate test ids', () => {
    const dup = valid + '  - id: TC-1\n    title: Again\n    steps: [Go]\n';
    expect(() => parseSuite(dup)).toThrow(/duplicate test id/);
  });

  it('rejects unknown keys and more than one data source', () => {
    expect(() => parseSuite(valid + 'colour: red\n')).toThrow(SuiteError);
    const two = 'suite: S\ntests:\n  - id: A\n    title: t\n    data: { from: a.csv, rows: [{a: 1}] }\n    steps: [Go]\n';
    expect(() => parseSuite(two)).toThrow(/only one of/);
  });

  it('reports YAML syntax errors', () => {
    expect(() => parseSuite('suite: [unclosed')).toThrow(SuiteError);
  });

  it('forbids a flow calling another flow', () => {
    const nested = 'suite: S\nflows:\n  a:\n    - use: b\ntests:\n  - id: A\n    title: t\n    steps: [Go]\n';
    expect(() => parseSuite(nested)).toThrow(SuiteError);
  });
});
