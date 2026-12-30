import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { usageSummary } from '../src/usage-summary.js';
import { appendUsage, readUsage, resetUsage } from '../src/usage.js';

const dir = mkdtempSync(join(tmpdir(), 'q-ace-usage-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const call = (ts: string) => appendUsage(dir, { type: 'llm', ts, command: 'compile', model: 'm', inputTokens: 10, outputTokens: 1, cachedTokens: 0, estimated: false });

describe('usage report', () => {
  it('filters by a date range (from included, to excluded) and can be reset', () => {
    call('2026-01-01T10:00:00.000Z');
    call('2026-02-01T10:00:00.000Z');
    call('2026-03-01T00:00:00.000Z');
    const config = loadConfig(dir);
    expect(usageSummary(dir, config).calls).toBe(3);
    expect(usageSummary(dir, config, { from: Date.parse('2026-02-01T00:00:00Z'), to: Date.parse('2026-03-01T00:00:00Z') }).calls).toBe(1);
    expect(usageSummary(dir, config, { from: Date.parse('2026-04-01T00:00:00Z') }).calls).toBe(0);
    resetUsage(dir);
    expect(readUsage(dir)).toEqual([]);
    resetUsage(dir); // nothing to delete is fine
  });
});
