import { describe, expect, it } from 'vitest';
import { extractJson } from '../src/llm/providers.js';
import { matchByName, parseExpect, parseStep } from '../src/compile/parser.js';
import { parseSnapshot, redactSecrets } from '../src/compile/snapshot.js';
import { costOf, approxTokens } from '../src/usage.js';
import { valueExpr, resolveValue } from '../src/compile/actions.js';

describe('parseStep (deterministic, English and Hebrew)', () => {
  it('recognizes navigation', () => {
    expect(parseStep('Navigate to /login')).toEqual({ kind: 'goto', url: '/login' });
    expect(parseStep('Go to "https://example.com/a?b=1".')).toEqual({ kind: 'goto', url: 'https://example.com/a?b=1' });
    expect(parseStep('נווט אל /login')).toEqual({ kind: 'goto', url: '/login' });
    expect(parseStep('Navigate to the login page')).toBeUndefined(); // no URL: needs the LLM
  });
  it('recognizes clicks', () => {
    expect(parseStep('Click "Login"')).toEqual({ kind: 'click', name: 'Login' });
    expect(parseStep('Click on the "Save" button')).toEqual({ kind: 'click', name: 'Save' });
    expect(parseStep('לחץ על "כניסה"')).toEqual({ kind: 'click', name: 'כניסה' });
    expect(parseStep('Click the thing that looks like a gear')).toBeUndefined();
  });
  it('recognizes filling fields', () => {
    expect(parseStep('Enter "{{email}}" in the email field')).toEqual({ kind: 'fill', name: 'email', value: '{{email}}' });
    expect(parseStep('Type "abc" into "Search"')).toEqual({ kind: 'fill', name: 'Search', value: 'abc' });
    expect(parseStep('הזן "abc" בשדה "דוא״ל"')).toEqual({ kind: 'fill', name: 'דוא״ל', value: 'abc' });
  });
  it('recognizes simple expected results', () => {
    expect(parseExpect('The user name "Dana" is displayed')).toEqual({ kind: 'text-visible', text: 'Dana' });
    expect(parseExpect('"שלום" מוצג')).toEqual({ kind: 'text-visible', text: 'שלום' });
    expect(parseExpect('The page URL contains "home"')).toEqual({ kind: 'url-contains', value: 'home' });
    expect(parseExpect('The todo "Walk the dog" is not visible in the list')).toEqual({ kind: 'text-hidden', text: 'Walk the dog' });
    expect(parseExpect('"Draft" is no longer displayed')).toEqual({ kind: 'text-hidden', text: 'Draft' });
    expect(parseExpect('"שלום" לא מוצג')).toEqual({ kind: 'text-hidden', text: 'שלום' });
    expect(parseExpect('The greeting welcomes the user')).toBeUndefined();
  });
});

describe('snapshot helpers', () => {
  const raw = `- generic [active] [ref=e1]:
  - heading "Sign in" [level=1] [ref=e2]
  - textbox "Email" [ref=e4]: dana
  - button "Login" [ref=e5] [cursor=pointer]
  - button "Login" [ref=e6]
  - link "Help" [ref=e7] [cursor=pointer]:
    - /url: "#x"`;
  const snap = parseSnapshot(raw);
  it('indexes refs, roles and names, and trims noise', () => {
    expect(snap.entries.get('e4')).toEqual({ ref: 'e4', role: 'textbox', name: 'Email' });
    expect(snap.text).not.toContain('cursor=pointer');
    expect(snap.text).not.toContain('[active]');
  });
  it('matches by name only when unambiguous', () => {
    expect(matchByName(snap.entries.values(), 'field', 'email')?.ref).toBe('e4');
    expect(matchByName(snap.entries.values(), 'clickable', 'Help')?.ref).toBe('e7');
    expect(matchByName(snap.entries.values(), 'clickable', 'Login')).toBeUndefined(); // two buttons
  });
  it('redacts secrets before text goes to the LLM', () => {
    expect(redactSecrets('value: hunter2-secret', { PASSWORD: 'hunter2-secret' })).toBe('value: ${PASSWORD}');
  });
});

describe('values', () => {
  it('builds code that rebuilds values at test time', () => {
    expect(valueExpr('plain')).toBe("'plain'");
    expect(valueExpr('{{email}}')).toBe("interpolate('{{email}}', data)");
    expect(valueExpr('${PASSWORD}')).toBe("env('PASSWORD')");
    expect(valueExpr("Hi {{name}}!")).toBe("'Hi ' + interpolate('{{name}}', data) + '!'");
    expect(valueExpr("it's")).toBe("'it\\'s'");
  });
  it('resolves placeholders only for the local browser run', () => {
    expect(resolveValue('{{a.b}}-${X}', { data: { a: { b: 1 } }, env: { X: 'y' } })).toBe('1-y');
    expect(() => resolveValue('${MISSING}', { data: {}, env: {} })).toThrow(/MISSING/);
  });
});

describe('llm helpers', () => {
  it('extracts JSON from fenced or chatty replies', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! {"a":{"b":2}} hope it helps')).toEqual({ a: { b: 2 } });
    expect(() => extractJson('no json here')).toThrow();
  });
  it('computes cost with cached input priced separately', () => {
    const price = { input: 3, output: 15, cachedInput: 0.3 };
    expect(costOf(price, { inputTokens: 1_000_000, cachedTokens: 500_000, outputTokens: 100_000 })).toBeCloseTo(1.5 + 0.15 + 1.5);
    expect(costOf(undefined, { inputTokens: 1, cachedTokens: 0, outputTokens: 1 })).toBeUndefined();
    expect(approxTokens('abcdefgh')).toBe(2);
  });
});
