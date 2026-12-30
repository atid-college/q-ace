import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { stripAnsi } from './failures.js';

/**
 * Normalizes the start of an error message so that the same problem gives the same text on every run:
 * timings, counters, ids, hex numbers and absolute paths are replaced by placeholders, and the Playwright call log
 * (which differs on every run) is dropped.
 */
export function errorSignature(rawMessage: string): string {
  const cut = stripAnsi(rawMessage).split(/\n\s*Call log:/i)[0] ?? '';
  return cut
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4)
    .map((l) =>
      l
        .replace(/[A-Za-z]:[\\/][^\s'":]+|\/(?:[\w.-]+\/)+[\w.-]+/g, (p) => basename(p.replace(/\\/g, '/')))
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
        .replace(/0x[0-9a-f]+/gi, '<hex>')
        .replace(/\b\d+(\.\d+)?\s?ms\b/g, '<ms>')
        .replace(/\b\d{3,}\b/g, '<n>'),
    )
    .join('\n')
    .slice(0, 500);
}

/** Short stable id of a failure: same class and same normalized message give the same fingerprint. */
export function fingerprint(kind: string, message: string): string {
  return createHash('sha1').update(`${kind}\n${errorSignature(message)}`).digest('hex').slice(0, 10);
}
