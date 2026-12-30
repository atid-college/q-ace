import { describe, expect, it } from 'vitest';
import { editEnv, formatValue, isValidKey, looksSecret, parseEnv } from '../src/env-file.js';

describe('env file editing', () => {
  it('updates, appends and removes variables and keeps comments and order', () => {
    const src = '# keys\nANTHROPIC_API_KEY=old\n\nBASE_URL=http://a # inline\nGONE=1\n';
    const out = editEnv(src, { ANTHROPIC_API_KEY: 'new-key', PASSWORD: 'p w' }, ['GONE']);
    expect(out).toBe("# keys\nANTHROPIC_API_KEY=new-key\n\nBASE_URL=http://a # inline\nPASSWORD='p w'\n");
  });

  it('keeps CRLF files CRLF and drops duplicate assignments', () => {
    const out = editEnv('A=1\r\nA=2\r\nB=3\r\n', { A: 'x' }, []);
    expect(out).toBe('A=x\r\nB=3\r\n');
  });

  it('writes values that parseEnv reads back unchanged', () => {
    for (const v of ['simple', 'with space', 'has#hash', "it's", 'say "hi"', 'a=b', 'C:\\dir\\file', '']) {
      expect(parseEnv(editEnv('', { K: v }, [])).get('K')).toBe(v);
    }
  });

  it('refuses values it cannot store and dangerous names', () => {
    expect(() => formatValue('two\nlines')).toThrow();
    expect(() => formatValue('\'"`')).toThrow();
    expect(isValidKey('BASE_URL')).toBe(true);
    expect(isValidKey('NODE_OPTIONS')).toBe(false);
    expect(isValidKey('1BAD')).toBe(false);
    expect(isValidKey('has space')).toBe(false);
  });

  it('hides secret-looking names', () => {
    expect(looksSecret('ANTHROPIC_API_KEY')).toBe(true);
    expect(looksSecret('MY_DB_PASSWORD')).toBe(true);
    expect(looksSecret('BASE_URL')).toBe(false);
  });
});
