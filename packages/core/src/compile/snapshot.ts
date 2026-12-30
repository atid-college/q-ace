import type { Page } from '@playwright/test';

export interface SnapshotEntry {
  ref: string;
  role: string;
  name?: string | undefined;
}

export interface Snapshot {
  /** Compacted YAML-like text sent to the LLM. */
  text: string;
  entries: Map<string, SnapshotEntry>;
}

const LINE = /^\s*- ([\w-]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]+\])*)/;
const MAX_CHARS = 14000;

export function parseSnapshot(raw: string): Snapshot {
  const entries = new Map<string, SnapshotEntry>();
  const kept: string[] = [];
  for (const line of raw.split('\n')) {
    const m = LINE.exec(line);
    // After a navigation Playwright prefixes refs with the frame (`f1e3`).
    const ref = m?.[3] ? /\[ref=((?:f\d+)?e\d+)\]/.exec(m[3])?.[1] : undefined;
    if (m && ref) {
      entries.set(ref, { ref, role: m[1]!, name: m[2] !== undefined ? m[2].replace(/\\"/g, '"') : undefined });
    }
    // Cut noise that costs tokens but never helps the model choose an element.
    kept.push(line.replace(/ \[cursor=pointer\]/g, '').replace(/ \[active\]/g, ''));
  }
  let text = kept.join('\n');
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + '\n... (snapshot truncated)';
  return { text, entries };
}

/** Takes an ARIA snapshot with element refs, waiting briefly until the page stops changing. */
export async function takeSnapshot(page: Page, settleMs = 150, maxRounds = 6): Promise<Snapshot> {
  await page.waitForLoadState('domcontentloaded').catch(() => undefined);
  let previous = '';
  let current = '';
  for (let i = 0; i < maxRounds; i++) {
    current = await page.ariaSnapshot({ mode: 'ai' });
    if (current === previous) break;
    previous = current;
    await page.waitForTimeout(settleMs);
  }
  return parseSnapshot(current);
}

/** Replaces real secret values by their `${NAME}` placeholder so they never reach the LLM. */
export function redactSecrets(text: string, secrets: Record<string, string>): string {
  let out = text;
  // Longest first: a short value inside a longer one must not cut it apart ("abc" inside the password "abc123").
  for (const [name, value] of Object.entries(secrets).sort((a, b) => b[1].length - a[1].length)) {
    if (value.length >= 3) out = out.split(value).join(`\${${name}}`);
  }
  return out;
}
