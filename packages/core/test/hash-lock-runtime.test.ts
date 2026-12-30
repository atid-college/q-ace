import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatMarker, parseMarker, stepHash } from '../src/hash.js';
import { emptyLock, readLock, writeLock } from '../src/lock.js';
import { interpolate } from '../src/runtime/index.js';

describe('stepHash', () => {
  it('ignores whitespace-only differences', () => {
    expect(stepHash('Click   "Login"')).toBe(stepHash('  Click "Login" '));
  });
  it('changes when the text or expectation changes', () => {
    const base = stepHash({ step: 'Open menu', expect: 'Menu visible' });
    expect(stepHash({ step: 'Open menu', expect: 'Menu hidden' })).not.toBe(base);
    expect(stepHash('Open menu')).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{12}$/);
  });
  it('treats a single expectation and a one-item list the same', () => {
    expect(stepHash({ step: 'A', expect: 'B' })).toBe(stepHash({ step: 'A', expect: ['B'] }));
  });
});

describe('markers', () => {
  it('round-trips', () => {
    const line = formatMarker('TC-001', 3, 'ab12f0ab12f0');
    expect(line).toBe('// @q-ace TC-001#3 h:ab12f0ab12f0');
    expect(parseMarker(line)).toEqual({ testId: 'TC-001', stepIndex: 3, hash: 'ab12f0ab12f0' });
    expect(parseMarker('// something else')).toBeUndefined();
  });
});

describe('lock file', () => {
  it('writes sorted keys and reads back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'q-ace-'));
    try {
      const path = join(dir, 'q-ace.lock.json');
      expect(readLock(path)).toEqual(emptyLock());
      const lock = emptyLock();
      lock.steps['bbb'] = { actions: [{ type: 'goto', url: '/b' }], compiledAt: 't' };
      lock.steps['aaa'] = { actions: [{ type: 'goto', url: '/a' }], compiledAt: 't' };
      writeLock(path, lock);
      expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).steps)).toEqual(['aaa', 'bbb']);
      expect(readLock(path).steps['aaa']?.actions[0]).toEqual({ type: 'goto', url: '/a' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('interpolate', () => {
  it('fills simple and dotted placeholders', () => {
    expect(interpolate('Hi {{name}} {{user.last}}', { name: 'A', user: { last: 'B' } })).toBe('Hi A B');
  });
  it('throws on a missing value', () => {
    expect(() => interpolate('{{nope}}', {})).toThrow(/no data value/);
  });
});
