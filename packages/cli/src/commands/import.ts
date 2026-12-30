import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { IMPORT_FIELDS, importFile, loadConfig, type ImportField } from '@q-ace-dev/core';

export interface ImportCliOptions {
  out?: string;
  name?: string;
  map: string[];
  dryRun?: boolean;
  force?: boolean;
}

/** `q-ace import <file>`: converts a CSV / Excel / Xray-CSV test-case table (one row per step) or a TestRail XML export into a YAML suite. */
export async function importCommand(file: string, o: ImportCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const map: Partial<Record<ImportField, string>> = {};
  for (const m of o.map) {
    const i = m.indexOf('=');
    const field = m.slice(0, i) as ImportField;
    if (i < 1 || !(IMPORT_FIELDS as readonly string[]).includes(field)) throw new Error(`--map needs field="Header" with a field from: ${IMPORT_FIELDS.join(', ')} (got "${m}")`);
    map[field] = m.slice(i + 1);
  }
  const result = await importFile(resolve(cwd, file), { ...(o.name ? { suiteName: o.name } : {}), map });
  console.log(result.format !== 'table' ? `Format: ${{ 'testrail-xml': 'TestRail XML', 'qase-json': 'Qase JSON', 'xray-json': 'Xray JSON' }[result.format]} export` : `Columns: ${IMPORT_FIELDS.map((f) => `${f} = ${result.columns[f] !== undefined ? `"${result.columns[f]}"` : '(none)'}`).join(', ')}`);
  console.log(`Found ${result.tests} test(s) with ${result.steps} step(s).`);
  for (const w of result.warnings) console.warn(`warning: ${w}`);
  const slug = result.suiteName.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'imported';
  const out = resolve(cwd, o.out ?? join(config.suitesDir, `${slug}.yaml`));
  if (o.dryRun) {
    console.log(`\n${result.yaml}`);
    return 0;
  }
  if (existsSync(out) && !o.force) throw new Error(`${relative(cwd, out)} already exists. Use --force to overwrite it, or --out to choose another file.`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, result.yaml, 'utf8');
  console.log(`\nWrote ${relative(cwd, out)}. Review it, then: q-ace validate && q-ace compile`);
  return 0;
}
