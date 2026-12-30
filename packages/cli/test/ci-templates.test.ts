import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CI_TARGETS, installCi } from '../src/commands/ci-templates.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('installCi', () => {
  it('writes files for every target and keeps existing ones', () => {
    for (const t of CI_TARGETS) {
      const cwd = mkdtempSync(join(tmpdir(), 'q-ace-ci-'));
      dirs.push(cwd);
      const first = installCi(cwd, t);
      expect(first.created.length).toBeGreaterThan(0);
      for (const f of first.created) expect(readFileSync(join(cwd, f), 'utf8')).toMatch(/q-ace/);
      const again = installCi(cwd, t);
      expect(again.created).toEqual([]);
      expect(again.kept).toEqual(first.created);
    }
  });

  it('uses the image of the installed @playwright/test', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'q-ace-ci-'));
    dirs.push(cwd);
    const pkg = join(cwd, 'node_modules', '@playwright', 'test');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', version: '9.8.7' }));
    for (const t of CI_TARGETS) {
      for (const f of installCi(cwd, t).created.filter((x) => x !== '.dockerignore')) {
        const text = readFileSync(join(cwd, f), 'utf8');
        expect(text).toContain('mcr.microsoft.com/playwright:v9.8.7-noble');
        expect(text).not.toContain('__PLAYWRIGHT_TAG__');
      }
    }
  });
});
