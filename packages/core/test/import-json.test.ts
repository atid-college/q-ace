import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detectJsonFormat, importFile, importJsonTests } from '../src/import.js';

const qase = {
  title: 'Shop',
  suites: [{ id: 7, title: 'Checkout' }],
  cases: [
    {
      id: 12, title: 'Pay by card', suite_id: 7, priority: 'high', severity: 'critical', type: 'functional', tags: ['smoke'],
      preconditions: '<p>User is logged in</p>', postconditions: 'Order exists',
      steps: [
        { position: 1, action: 'Open "/cart"', expected_result: 'The cart is shown' },
        { position: 2, action: 'Enter card number', data: '4111 1111 1111 1111', expected_result: '' },
        { position: 3, shared_step_hash: 'abc' },
      ],
    },
    { id: 13, title: 'No steps', steps: [] },
  ],
};
const xray = [
  {
    testtype: 'Manual', fields: { summary: 'Login works', priority: { name: 'Medium' }, labels: ['auth'] },
    steps: [{ action: 'Navigate to /login', data: '', result: 'The login form is displayed' }, { action: 'Click "Sign in"', result: 'URL contains /home' }],
    xray_preconditions: ['The account exists'],
  },
];

describe('Qase / Xray JSON import', () => {
  it('detects the formats and leaves plain tables alone', () => {
    expect(detectJsonFormat(qase)).toBe('qase-json');
    expect(detectJsonFormat(xray)).toBe('xray-json');
    expect(detectJsonFormat([{ ID: 'A', Step: 'x' }])).toBeUndefined();
  });

  it('converts a Qase export', () => {
    const r = importJsonTests(qase, 'shop.json');
    expect(r.format).toBe('qase-json');
    expect(r.suiteName).toBe('Shop');
    expect(r.tests).toBe(1);
    expect(r.yaml).toContain('id: C12');
    expect(r.yaml).toContain('priority: high');
    expect(r.yaml).toMatch(/- Checkout|- smoke/);
    expect(r.yaml).toContain('Enter card number (data: 4111 1111 1111 1111)');
    expect(r.yaml).toContain('Precondition');
    expect(r.yaml).toContain('User is logged in');
    expect(r.warnings.join('\n')).toMatch(/shared step/);
    expect(r.warnings.join('\n')).toMatch(/postconditions/);
    expect(r.warnings.join('\n')).toMatch(/no steps/);
    expect(r.warnings.join('\n')).not.toMatch(/does not pass validation/);
  });

  it('converts an Xray export', () => {
    const r = importJsonTests(xray, 'xray.json', { suiteName: 'X' });
    expect(r.format).toBe('xray-json');
    expect(r.tests).toBe(1);
    expect(r.yaml).toContain('priority: medium');
    expect(r.yaml).toContain('- auth');
    expect(r.yaml).toContain('The account exists');
    expect(r.yaml).toContain('expect: URL contains /home');
  });

  const dir = join(import.meta.dirname, '..', '..', '..', '.tmp-import-json');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it('importFile picks the JSON format by content', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'q.json'), JSON.stringify(qase));
    expect((await importFile(join(dir, 'q.json'))).format).toBe('qase-json');
  });
});
