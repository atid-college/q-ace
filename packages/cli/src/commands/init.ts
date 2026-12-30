import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The browsers the generated playwright.config.ts declares: only what is installed, or "Run all" fails on the rest. */
export const BROWSER_CHOICES = ['chromium', 'all'] as const;
export type Browsers = (typeof BROWSER_CHOICES)[number];

const PROJECT = {
  chromium: "    { name: 'chromium', grepInvert: /@api-only/, use: { ...devices['Desktop Chrome'] } },",
  firefox: "    { name: 'firefox', grepInvert: /@api-only/, use: { ...devices['Desktop Firefox'] } },",
  webkit: "    { name: 'webkit', grepInvert: /@api-only/, use: { ...devices['Desktop Safari'] } },",
};

// Nothing above the project list may contain "projects" followed by a colon: the UI reads browser names from there on.
function playwrightConfig(browsers: Browsers): string {
  const hint =
    browsers === 'all'
      ? '// Run a single browser with: q-ace run --project firefox'
      : `// Only Chromium is declared, so that a run needs no other browser. To add Firefox and WebKit, run
// "npx playwright install firefox webkit" and add these lines to the project list below:
${[PROJECT.firefox, PROJECT.webkit].map((l) => '//' + l.slice(2)).join('\n')}`;
  const list = browsers === 'all' ? [PROJECT.chromium, PROJECT.firefox, PROJECT.webkit] : [PROJECT.chromium];
  return `import { defineConfig, devices } from '@playwright/test';

${hint}
export default defineConfig({
  testDir: 'tests/generated',
  // Tests that run at the same time (the UI Runs page can override this per run).
  workers: 4,
  reporter: [['html', { open: 'never' }], ['list']],
  // Wait up to 5 seconds for an element, both when acting on it and in expect().
  expect: { timeout: 5000 },
  use: { actionTimeout: 5000, trace: 'on-first-retry', screenshot: 'only-on-failure' },
  projects: [
    // Tests made only of API calls are tagged @api-only: they run once, not once per browser.
    { name: 'api', grep: /@api-only/ },
${list.join('\n')}
  ],
});
`;
}

/** The default before the choice of browsers: all three, with a comment that differs from today's. */
const ALL_BROWSERS_BEFORE_CHOICE = playwrightConfig('all').replace(
  '// Run a single browser with: q-ace run --project firefox',
  '// Run a single browser with: q-ace run --project firefox (first: npx playwright install firefox webkit)',
);

const FILES: Record<string, string> = {
  'q-ace.config.json':
    JSON.stringify(
      {
        suitesDir: 'suites',
        outDir: 'tests/generated',
        lockFile: 'q-ace.lock.json',
        codeStyle: 'standard',
        inRunHeal: false,
        llmHeal: { enabled: false, onHeal: 'pass', inCI: false, maxPerRun: 5 },
      },
      null,
      2,
    ) + '\n',
  '.env.example': `# Copy to .env (never commit .env). The LLM is only needed for "q-ace compile"; running tests needs no key.

# LLM with an API key: gemini, anthropic, openai, openrouter, openai-compatible
# LLM with your subscription, through its installed command line tool: claude-code, codex, copilot, kiro
Q_ACE_PROVIDER=gemini
# Empty = the provider's default model
# Q_ACE_MODEL=
# The key of the provider you chose
GEMINI_API_KEY=
# ANTHROPIC_API_KEY=
# OPENAI_API_KEY=
# OPENROUTER_API_KEY=
# Optional for codex, copilot and kiro (without them the tool's own login is used):
# CODEX_API_KEY=
# COPILOT_GITHUB_TOKEN=
# KIRO_API_KEY=
# openai-compatible only:
# Q_ACE_BASE_URL=
# Q_ACE_API_KEY=

# Used by suites through \${BASE_URL} and \${PASSWORD}
BASE_URL=
PASSWORD=
`,
  'suites/example.yaml': `# Edit me, then run: q-ace compile && q-ace run
suite: Example
tags: [smoke]

tests:
  - id: TC-001
    title: Home page opens
    steps:
      - Navigate to https://example.com
      - expect: The text "documentation examples" is displayed
`,
};

/**
 * Earlier defaults of playwright.config.ts. A project file that is still exactly one of them was never edited, so
 * init replaces it with the current default. Anything else is the user's own and stays.
 */
const OLD_PLAYWRIGHT_CONFIGS = [
  `import { defineConfig, devices } from '@playwright/test';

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
`,
];

/**
 * Whether the project's playwright.config.ts should be rewritten: it is still exactly a default of ours, and either an
 * old one or browsers were chosen. A plain `init` never changes the browsers of an up-to-date default.
 */
function outdated(path: string, browsers: Browsers | undefined): boolean {
  const current = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  if (OLD_PLAYWRIGHT_CONFIGS.includes(current) || current === ALL_BROWSERS_BEFORE_CHOICE) return true;
  if (!browsers || current === playwrightConfig(browsers)) return false;
  return BROWSER_CHOICES.some((b) => current === playwrightConfig(b));
}

const GITIGNORE = ['node_modules/', 'playwright-report/', 'test-results/', '.q-ace/', '.env'];

export function initProject(cwd: string, browsers?: Browsers): { created: string[]; existed: string[] } {
  const created: string[] = [];
  const existed: string[] = [];
  // A new project gets Chromium only. Every default we replace without being asked declared all three, so those stay.
  const config = playwrightConfig(browsers ?? (existsSync(join(cwd, 'playwright.config.ts')) ? 'all' : 'chromium'));
  for (const [name, content] of Object.entries({ ...FILES, 'playwright.config.ts': config })) {
    const path = join(cwd, name);
    const update = name === 'playwright.config.ts' && existsSync(path) && outdated(path, browsers);
    if (existsSync(path) && !update) {
      existed.push(name);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
    created.push(update ? `${name} (updated to the current default)` : name);
  }
  // Generated specs import Q-Ace's ESM packages; without "type": "module" Playwright loads them as CommonJS and fails.
  const pkgPath = join(cwd, 'package.json');
  if (!existsSync(pkgPath)) {
    writeFileSync(pkgPath, JSON.stringify({ private: true, type: 'module' }, null, 2) + '\n', 'utf8');
    created.push('package.json');
  } else {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      if (pkg.type === undefined) {
        pkg.type = 'module';
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
        created.push('package.json (updated: "type": "module")');
      } else if (pkg.type !== 'module') {
        console.warn('q-ace: package.json has "type": "' + String(pkg.type) + '"; generated tests need "type": "module".');
      }
    } catch {
      console.warn('q-ace: could not read package.json; make sure it has "type": "module".');
    }
  }
  const gi = join(cwd, '.gitignore');
  const current = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  const lines = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE.filter((l) => !lines.has(l));
  if (missing.length > 0) {
    appendFileSync(gi, (current && !current.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n', 'utf8');
    created.push('.gitignore (updated)');
  }
  return { created, existed };
}
