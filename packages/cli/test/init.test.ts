import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/commands/init.js';

// The default of playwright.config.ts before the "api" project was added.
const OLD = `import { defineConfig, devices } from '@playwright/test';

// Run a single browser with: q-ace run --project firefox (first: npx playwright install firefox webkit)
export default defineConfig({
  testDir: 'tests/generated',
  reporter: [['html', { open: 'never' }], ['list']],
  // Wait up to 5 seconds for an element, both when acting on it and in expect().
  expect: { timeout: 5000 },
  use: { actionTimeout: 5000, trace: 'on-first-retry', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
`;

describe('initProject and an existing playwright.config.ts', () => {
  let dir: string;
  const config = () => join(dir, 'playwright.config.ts');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'q-ace-init-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['LF', OLD],
    ['CRLF', OLD.replace(/\n/g, '\r\n')],
  ])('replaces an old default that was never edited (%s)', (_name, source) => {
    writeFileSync(config(), source);
    const { created } = initProject(dir);
    expect(created).toContain('playwright.config.ts (updated to the current default)');
    expect(declared()).toEqual(['api', 'chromium', 'firefox', 'webkit']);
  });

  it('keeps an edited config', () => {
    const edited = OLD.replace('5000', '9000');
    writeFileSync(config(), edited);
    const { existed } = initProject(dir);
    expect(existed).toContain('playwright.config.ts');
    expect(readFileSync(config(), 'utf8')).toBe(edited);
  });

  const declared = () => [...readFileSync(config(), 'utf8').split('projects:')[1]!.matchAll(/name: '(\w+)'/g)].map((m) => m[1]);

  it('declares only Chromium in a new project', () => {
    initProject(dir);
    expect(declared()).toEqual(['api', 'chromium']);
  });

  it('keeps the browsers of an existing project on a plain re-run', () => {
    initProject(dir, 'all');
    initProject(dir);
    expect(declared()).toEqual(['api', 'chromium', 'firefox', 'webkit']);
  });

  it('switches an unedited default when browsers are chosen', () => {
    initProject(dir);
    initProject(dir, 'all');
    expect(declared()).toEqual(['api', 'chromium', 'firefox', 'webkit']);
  });

  it('replaces the three-browser default of earlier versions with the chosen browsers', () => {
    initProject(dir, 'all');
    writeFileSync(config(), readFileSync(config(), 'utf8').replace('--project firefox', '--project firefox (first: npx playwright install firefox webkit)'));
    initProject(dir, 'chromium');
    expect(declared()).toEqual(['api', 'chromium']);
  });
});
