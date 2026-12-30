import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createProvider, loadConfig, providerConfig, trackUsage } from '@q-ace-dev/core';

export interface FromSpecCliOptions {
  out?: string;
  name?: string;
  baseUrl?: string;
  /** Raw value of --tests-per-requirement. */
  testsPerRequirement?: string;
  /** Raw value of --techniques. */
  techniques?: string;
  /** --instructions: free text for the LLM. */
  instructions?: string;
  /** Requirement ids, comma separated. */
  only?: string;
  list?: boolean;
  text?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

/** `q-ace from-spec <file>`: drafts a YAML suite from a specification (.md / .txt / .docx / .pdf, or "-" for pasted text on stdin). */
export async function fromSpecCommand(file: string, o: FromSpecCliOptions): Promise<number> {
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const { TECHNIQUES, fromSpec, parseTechniques, parseTestsPerPage, readSpecDocument, splitSpec } = await import('@q-ace-dev/core/compile');
  const testsPerRequirement = o.testsPerRequirement === undefined ? undefined : parseTestsPerPage(o.testsPerRequirement);
  if (o.testsPerRequirement !== undefined && testsPerRequirement === undefined) throw new Error(`--tests-per-requirement must be "auto" or a whole number from 1 to 30, not "${o.testsPerRequirement}".`);
  const techniques = o.techniques === undefined ? undefined : parseTechniques(o.techniques);
  if (o.techniques !== undefined && !techniques) throw new Error(`--techniques takes ${TECHNIQUES.join(', ')} or all, not "${o.techniques}".`);
  const source = file === '-' ? 'pasted text' : basename(file);
  const { text } = await readSpecDocument(readFileSync(file === '-' ? 0 : resolve(cwd, file)), file === '-' ? '' : file);
  const only = o.only?.split(',').map((x) => x.trim()).filter(Boolean);
  if (o.text) {
    console.log(text);
    return 0;
  }

  if (o.list) {
    const doc = splitSpec(text);
    for (const r of doc.requirements) console.log(`${r.id}  line ${r.line}  ${[...r.path, r.title].join(' > ')}`);
    for (const w of doc.warnings) console.warn(`warning: ${w}`);
    console.log(`\n${doc.requirements.length} requirement(s); generating makes about one LLM call for each. Choose some with --only ID,ID.`);
    return 0;
  }

  const slugOf = (name: string) => name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  const target = (name: string) => resolve(cwd, o.out ?? join(config.suitesDir, `${slugOf(name) || 'from-spec'}.yaml`));
  const refuse = (out: string) => {
    if (existsSync(out) && !o.force && !o.dryRun) throw new Error(`${relative(cwd, out)} already exists. Use --force to overwrite it, or --out to choose another file.`);
  };
  const doc = splitSpec(text);
  const name = o.name ?? doc.title ?? (file === '-' ? 'from-spec' : source.replace(/\.[^.]+$/, ''));
  const out = target(name);
  refuse(out); // before any tokens are spent

  const result = await fromSpec({
    text,
    source,
    provider: trackUsage(createProvider(providerConfig(config)), cwd, 'from-spec'),
    suiteName: name,
    ...(o.baseUrl ? { baseURL: o.baseUrl } : {}),
    ...(only ? { only } : {}),
    ...(testsPerRequirement !== undefined ? { testsPerRequirement } : {}),
    ...(techniques ? { techniques } : {}),
    ...(o.instructions ? { instructions: o.instructions } : {}),
    onProgress: (done, total, next) => {
      if (next) console.log(`  [${done + 1}/${total}] ${next.id} ${next.title}`);
    },
  });
  const covered = result.requirements.filter((r) => r.tests.length).length;
  console.log(`\nDrafted ${result.tests} test(s) for ${covered} of ${result.requirements.length} requirement(s).`);
  for (const r of result.requirements) {
    if (r.generated && !r.tests.length) console.log(`  no tests: ${r.id} ${r.title}`);
    for (const u of r.unclear) console.log(`  unclear: ${r.id}: ${u}`);
  }
  for (const w of result.warnings) console.warn(`warning: ${w}`);
  if (o.dryRun) {
    console.log(`\n${result.yaml}`);
    return 0;
  }
  refuse(out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, result.yaml, 'utf8');
  console.log(`\nWrote ${relative(cwd, out)}. Review it, then: q-ace validate && q-ace compile`);
  return 0;
}
