import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { Suite } from './schema.js';

export interface SuiteIssue {
  /** Dotted path inside the document, e.g. "tests.0.steps.2". Empty for file-level problems. */
  path: string;
  message: string;
  line?: number;
}

export class SuiteError extends Error {
  constructor(
    public readonly file: string,
    public readonly issues: SuiteIssue[],
  ) {
    super(`${file}: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')}`);
    this.name = 'SuiteError';
  }
}

/** Parses and validates one YAML suite document. Throws SuiteError with all problems found. */
export function parseSuite(source: string, file = '<memory>'): Suite {
  const doc = parseDocument(source, { prettyErrors: true });
  if (doc.errors.length > 0) {
    throw new SuiteError(
      file,
      doc.errors.map((e) => ({ path: '', message: e.message.split('\n')[0] ?? e.message, line: e.linePos?.[0]?.line })),
    );
  }
  const result = Suite.safeParse(doc.toJS());
  if (!result.success) {
    throw new SuiteError(
      file,
      result.error.issues.map((i) => {
        const line = locate(doc, i.path as (string | number)[], source);
        return { path: i.path.join('.'), message: i.message, line };
      }),
    );
  }
  return result.data;
}

export function loadSuiteFile(path: string): Suite {
  return parseSuite(readFileSync(path, 'utf8'), path);
}

function locate(doc: ReturnType<typeof parseDocument>, path: (string | number)[], source: string): number | undefined {
  // Walk up the path until a node with a source range is found.
  for (let n = path.length; n >= 0; n--) {
    const node = doc.getIn(path.slice(0, n), true) as { range?: [number, number, number] } | undefined;
    const offset = node?.range?.[0];
    if (offset !== undefined) return source.slice(0, offset).split('\n').length;
  }
  return undefined;
}
