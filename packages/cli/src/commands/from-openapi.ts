import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fromOpenApi, loadConfig, readOpenApiSource, type ApiOperation } from '@q-ace-dev/core';

export interface FromOpenApiCliOptions {
  out?: string;
  name?: string;
  baseUrl?: string;
  /** OpenAPI tags, comma separated. */
  tag?: string;
  /** Path prefixes, comma separated. */
  path?: string;
  /** Operation ids or "METHOD /path", comma separated. */
  only?: string;
  includeWrites?: boolean;
  list?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

const list = (value: string | undefined) => value?.split(',').map((x) => x.trim()).filter(Boolean);

/** `q-ace from-openapi <file|url>`: drafts API tests from an OpenAPI 3 / Swagger 2.0 document. No LLM, no key. */
export async function fromOpenApiCommand(input: string, o: FromOpenApiCliOptions): Promise<number> {
  const cwd = process.cwd();
  const { text, source, documentURL } = await readOpenApiSource(/^https?:\/\//i.test(input) ? input : resolve(cwd, input));
  const only = list(o.only);
  const apiTags = list(o.tag);
  const paths = list(o.path);
  const result = fromOpenApi({
    text,
    source,
    ...(documentURL ? { documentURL } : {}),
    ...(o.name ? { suiteName: o.name } : {}),
    ...(o.baseUrl ? { baseURL: o.baseUrl } : {}),
    ...(only ? { only } : {}),
    ...(apiTags ? { apiTags } : {}),
    ...(paths ? { paths } : {}),
    ...(o.includeWrites ? { includeWrites: true } : {}),
  });
  const chosen = result.operations.filter((x) => x.selected);
  const heldBack = chosen.filter((x) => x.write && !o.includeWrites);
  const state = (x: ApiOperation) => (x.skip ? `skipped: ${x.skip}` : x.included ? 'ready' : 'changes data (needs --include-writes)');

  if (o.list) {
    const width = Math.max(...chosen.map((x) => x.key.length), 0);
    for (const x of chosen) console.log(`${x.key.padEnd(width)}  ${x.tags.length ? `[${x.tags.join(', ')}] ` : ''}${state(x)}`);
    for (const w of result.warnings) console.warn(`warning: ${w}`);
    console.log(`\nRequests go to ${result.baseURL}`);
    if (result.env.length) console.log(`Environment variables needed: ${result.env.join(', ')}`);
    console.log(`${result.tests} of ${chosen.length} operation(s) would be written. Narrow the list with --tag, --path or --only.`);
    return 0;
  }

  for (const x of chosen) if (x.skip && (!x.write || o.includeWrites)) console.log(`  skipped: ${x.key}: ${x.skip}`);
  if (heldBack.length) console.log(`  left out: ${heldBack.length} operation(s) that change data (--include-writes writes them).`);
  for (const w of result.warnings) console.warn(`warning: ${w}`);
  if (!result.tests) throw new Error(chosen.length ? 'No test could be written from the chosen operations (see above, or --list).' : 'No operation matches --tag, --path or --only (see --list).');
  if (o.dryRun) {
    console.log(`\n${result.yaml}`);
    return 0;
  }

  const slug = result.suiteName.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  const out = resolve(cwd, o.out ?? join(loadConfig(cwd).suitesDir, `${slug || 'api'}.yaml`));
  if (existsSync(out) && !o.force) throw new Error(`${relative(cwd, out)} already exists. Use --force to overwrite it, or --out to choose another file.`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, result.yaml, 'utf8');
  console.log(`\nWrote ${relative(cwd, out)} with ${result.tests} test(s). Requests go to ${result.baseURL}`);
  if (result.env.length) console.log(`Set these in .env first: ${result.env.join(', ')}`);
  console.log('Review it, then: q-ace validate && q-ace compile (compile sends the requests to the application)');
  return 0;
}
