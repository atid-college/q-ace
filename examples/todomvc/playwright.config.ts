import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/generated',
  expect: { timeout: 5000 },
  reporter: [['html', { open: 'never' }], ['list']],
  use: { actionTimeout: 5000, trace: 'on-first-retry', screenshot: 'only-on-failure' },
});
