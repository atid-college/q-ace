import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { startUi } from '@q-ace-dev/ui';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..', '..');
const work = join(root, '.tmp-e2e-ui-openapi', `run-${process.pid}`);
const en = JSON.parse(readFileSync(join(root, 'packages', 'ui', 'client', 'locales', 'en.json'), 'utf8')) as Record<string, string>;

const DOC = `openapi: 3.0.3
info: { title: Pet shop }
servers: [{ url: 'https://api.example.com/v2' }]
paths:
  /pets:
    get: { tags: [pets], summary: List pets, responses: { '200': { description: ok } } }
    post: { tags: [pets], summary: Add a pet, responses: { '201': { description: ok } } }
  /pets/{petId}:
    get: { tags: [pets], parameters: [{ name: petId, in: path, required: true, schema: { type: integer } }], responses: { '200': { description: ok } } }
  /orders:
    get: { tags: [orders], summary: List orders, responses: { '200': { description: ok } } }
`;

describe('q-ace ui: new suite from an API description', () => {
  it('previews the operations, keeps writes out until the opt-in and creates the suite', async () => {
    mkdirSync(join(work, 'suites'), { recursive: true });
    writeFileSync(join(work, 'shop.yaml'), DOC);
    const ui = await startUi({ cwd: work, port: 0 });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ locale: 'en-US' });
      await page.goto(ui.url);
      await page.getByRole('button', { name: en['suites.new']! }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('tab', { name: en['suites.tabOpenapi']! }).click();
      const create = dialog.getByRole('button', { name: en['common.create']!, exact: true });
      expect(await create.isDisabled()).toBe(true);
      await dialog.getByLabel(en['openapi.file']!).setInputFiles(join(work, 'shop.yaml'));
      const draft = dialog.locator('pre').last();
      await draft.waitFor();
      expect(await dialog.getByLabel(en['suites.nameLabel']!).inputValue()).toBe('Pet shop');
      const box = (key: string) => dialog.locator('li', { has: page.getByText(key, { exact: true }) }).getByRole('checkbox');
      expect(await box('GET /pets').isChecked()).toBe(true);
      expect(await box('POST /pets').isDisabled()).toBe(true);
      expect(await box('GET /pets/{petId}').isDisabled()).toBe(true);
      expect(await draft.textContent()).not.toContain('method: POST');

      await dialog.getByLabel(en['openapi.writes']!).check();
      await dialog.getByText(en['openapi.writesWarning']!).waitFor();
      await draft.filter({ hasText: 'method: POST' }).waitFor();
      await box('GET /orders').uncheck();
      await draft.filter({ hasNotText: '/v2/orders' }).waitFor();
      await box('POST /pets').uncheck();
      await draft.filter({ hasNotText: 'method: POST' }).waitFor();
      await create.click();
      await dialog.waitFor({ state: 'detached' });
      const saved = readFileSync(join(work, 'suites', 'Pet-shop.yaml'), 'utf8');
      expect(saved).toContain('url: /v2/pets');
      expect(saved).not.toContain('method: POST');
      expect(saved).not.toContain('/v2/orders');
    } finally {
      await browser.close();
      await ui.close();
      rmSync(join(work, '..'), { recursive: true, force: true });
    }
  }, 90_000);
});
