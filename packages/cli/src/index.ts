#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { checkAppsForRun, loadSuiteFile, SuiteError } from '@q-ace-dev/core';
import { AGENTS, installAgent, type AgentName } from './commands/agents.js';
import { analyzeCommand } from './commands/analyze.js';
import { ciCommand } from './commands/ci.js';
import { CI_TARGETS, installCi, type CiTarget } from './commands/ci-templates.js';
import { compileCommand } from './commands/compile.js';
import { discoverCommand } from './commands/discover.js';
import { fromOpenApiCommand, type FromOpenApiCliOptions } from './commands/from-openapi.js';
import { fromSpecCommand } from './commands/from-spec.js';
import { healCommand } from './commands/heal.js';
import { importCommand } from './commands/import.js';
import { BROWSER_CHOICES, initProject, type Browsers } from './commands/init.js';
import { runCommand, takeLlmHealFlag, warnMissingCode } from './commands/run.js';
import { uiCommand } from './commands/ui.js';
import { estimateCommand, usageCommand } from './commands/usage.js';
import { VERSION } from './version.js';

const program = new Command();
program
  .name('q-ace')
  .description('Compile human-readable YAML test cases into Playwright code with an LLM.')
  .version(VERSION);

/** Commands that are planned but not built yet, with the roadmap version that delivers them. */
const planned: Array<[name: string, description: string, version: string]> = [
  ['record-har', 'Record traffic for mocks', 'v0.5'],
];

for (const [name, description, version] of planned) {
  program
    .command(name)
    .description(`${description} [planned: ${version}]`)
    .allowUnknownOption()
    .action(() => {
      console.error(`q-ace ${name}: not implemented yet (planned for ${version}).`);
      process.exitCode = 1;
    });
}

const done = (code: number) => {
  if (code !== 0) process.exitCode = code;
};
const fail = (e: unknown) => {
  console.error(`\nq-ace: ${(e as Error).message}`);
  process.exitCode = 1;
};

program
  .command('init')
  .description('Create a Q-Ace project in the current folder (config, example suite, Playwright config)')
  .option('--browsers <set>', `browsers playwright.config.ts declares: ${BROWSER_CHOICES.join(', ')} (default: chromium)`)
  .option('--agent <names...>', `also set up your coding agent for MCP mode: ${AGENTS.join(', ')}`)
  .option('--ci <targets...>', `also write CI templates: ${CI_TARGETS.join(', ')}`)
  .action((o: { agent?: string[]; ci?: string[]; browsers?: string }) => {
    if (o.browsers !== undefined && !(BROWSER_CHOICES as readonly string[]).includes(o.browsers)) return fail(new Error(`Unknown browsers: ${o.browsers}. Use: ${BROWSER_CHOICES.join(', ')}`));
    const badCi = (o.ci ?? []).filter((c) => !(CI_TARGETS as readonly string[]).includes(c));
    if (badCi.length > 0) return fail(new Error(`Unknown CI target: ${badCi.join(', ')}. Use: ${CI_TARGETS.join(', ')}`));
    const unknown = (o.agent ?? []).filter((a) => !(AGENTS as readonly string[]).includes(a));
    if (unknown.length > 0) return fail(new Error(`Unknown agent: ${unknown.join(', ')}. Use: ${AGENTS.join(', ')}`));
    const { created, existed } = initProject(process.cwd(), o.browsers as Browsers | undefined);
    for (const c of o.ci ?? []) {
      const r = installCi(process.cwd(), c as CiTarget);
      created.push(...r.created);
      existed.push(...r.kept);
    }
    for (const a of o.agent ?? []) {
      const r = installAgent(process.cwd(), a as AgentName);
      created.push(...r.created);
      existed.push(...r.kept);
      for (const f of r.updated) console.log(`updated  ${f}`);
    }
    for (const f of created) console.log(`created  ${f}`);
    for (const f of existed) console.log(`kept     ${f} (already exists)`);
    console.log('\nNext: npm i -D @q-ace-dev/cli @playwright/test, copy .env.example to .env and add your API key,');
    console.log('then: q-ace compile && q-ace run');
  });

program
  .command('mcp')
  .description('Start the MCP server so your own coding agent (Claude Code, Codex, Copilot, Cursor) compiles the steps')
  .option('--headed', 'show the browser while compiling')
  .action(async (o: { headed?: boolean }) => {
    const { runMcpServer } = await import('@q-ace-dev/mcp');
    await runMcpServer({ cwd: process.cwd(), version: VERSION, ...(o.headed ? { headed: true } : {}) }).catch(fail);
  });

program
  .command('compile [paths...]')
  .description('Translate YAML suites into Playwright code (only steps not in the lock file use the LLM)')
  .option('--force', 'recompile every step, ignoring the lock file')
  .option('--only <ids...>', 'only these test ids')
  .option('--headed', 'show the browser while compiling')
  .option('--frozen', 'CI check: fail if YAML is not fully compiled; no LLM, writes nothing')
  .action((paths: string[], o: { force?: boolean; only?: string[]; headed?: boolean; frozen?: boolean }) =>
    compileCommand({ paths, ...o }).then(done, fail),
  );

program
  .command('heal')
  .description('Run the tests and heal broken locators (never assertions); writes .q-ace/heal/latest.html')
  .option('--apply', 'write the healed code to the lock file and specs (default: only suggest)')
  .option('--from <report.json>', 'use an existing Playwright JSON report instead of running the tests')
  .option('--rounds <n>', 'with --apply: how many run/heal rounds (default 3)', '3')
  .allowUnknownOption()
  .allowExcessArguments()
  .action((o: { apply?: boolean; from?: string; rounds: string }) => {
    const i = process.argv.indexOf('heal');
    const own = new Set(['--apply']);
    const rest: string[] = [];
    const args = process.argv.slice(i + 1);
    for (let k = 0; k < args.length; k++) {
      if (own.has(args[k]!)) continue;
      if (args[k] === '--from' || args[k] === '--rounds') { k++; continue; }
      rest.push(args[k]!);
    }
    healCommand({ mode: o.apply ? 'apply' : 'suggest', ...(o.from ? { from: o.from } : {}), playwrightArgs: rest, rounds: Number(o.rounds) || 3 }).then(done, fail);
  });

program
  .command('ci')
  .description('CI mode: --frozen check, run the tests (HTML/JUnit/JSON reports), optionally heal; exit code 0 only when green')
  .option('--heal <mode>', 'off | suggest | apply (apply writes healed code and .q-ace/ci/pr-body.md)', 'off')
  .option('--skip-frozen', 'skip the "YAML is fully compiled" check')
  .allowUnknownOption()
  .allowExcessArguments()
  .action((o: { heal: string; skipFrozen?: boolean }) => {
    if (o.heal !== 'off' && o.heal !== 'suggest' && o.heal !== 'apply') return fail(new Error('--heal needs one of: off, suggest, apply'));
    const args = process.argv.slice(process.argv.indexOf('ci') + 1);
    const rest: string[] = [];
    for (let k = 0; k < args.length; k++) {
      if (args[k] === '--skip-frozen') continue;
      if (args[k] === '--heal') { k++; continue; }
      if (args[k]!.startsWith('--heal=')) continue;
      rest.push(args[k]!);
    }
    ciCommand({ heal: o.heal, ...(o.skipFrozen ? { skipFrozen: true } : {}), playwrightArgs: rest }).then(done, fail);
  });

program
  .command('run')
  .description('Run the compiled tests with Playwright (all arguments are passed to "playwright test"; --heal off|suggest|apply heals failures afterwards; --llm-heal / --no-llm-heal turns LLM healing during the run on or off for this run)')
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async () => {
    const i = process.argv.indexOf('run');
    let args: string[];
    try {
      args = takeLlmHealFlag(process.cwd(), process.argv.slice(i + 1));
    } catch (e) {
      return fail(e);
    }
    const h = args.indexOf('--heal');
    // Stop at once, also before any healing, when the app under test does not answer.
    const down = await checkAppsForRun(process.cwd(), args.filter((_a, k) => h < 0 || (k !== h && k !== h + 1)));
    if (down) return fail(new Error(down));
    // Printed after Playwright's output, so it is the last thing on screen.
    const runAndWarn = async (pwArgs: string[]) => {
      const code = runCommand(pwArgs);
      await warnMissingCode(process.cwd(), pwArgs);
      return code;
    };
    if (h < 0) return done(await runAndWarn(args));
    const mode = args[h + 1];
    if (mode !== 'off' && mode !== 'suggest' && mode !== 'apply') return fail(new Error('--heal needs one of: off, suggest, apply'));
    const rest = args.filter((_a, k) => k !== h && k !== h + 1);
    if (mode === 'off') return done(await runAndWarn(rest));
    // Run once with the normal output; if it fails, heal (which runs the tests again to read the failures).
    if ((await runAndWarn(rest)) === 0) return;
    console.log(`
Tests failed: healing (${mode})...`);
    healCommand({ mode, playwrightArgs: rest }).then(done, fail);
  });

program
  .command('analyze')
  .description('Root cause analysis from the run history: failure clusters, flaky tests, trends (an LLM is used only if an API key is set; --no-llm to skip it)')
  .option('--lang <lang>', 'report language: en | he', 'en')
  .option('--runs <n>', 'cluster the failures of the newest n runs', '1')
  .option('--no-llm', 'never call an LLM')
  .option('--json', 'print JSON instead of markdown')
  .action((o: { lang: string; runs: string; llm: boolean; json?: boolean }) => analyzeCommand(o).then(done, fail));

program
  .command('ui')
  .description('Open the management UI (suite editor, runs, history, healing, insights, token usage) on localhost')
  .option('--port <n>', 'port to listen on (default 4173; 0 picks a free one)', '4173')
  .option('--no-open', 'do not open the browser')
  .action((o: { port: string; open: boolean }) => uiCommand({ port: Number(o.port), open: o.open }).then(done, fail));

program
  .command('import <file>')
  .description('Convert a CSV / Excel (.xlsx) / Xray-CSV test-case table (one row per step) or a TestRail XML export into a YAML suite (no LLM)')
  .option('--out <file>', 'where to write the suite (default: <suitesDir>/<name>.yaml)')
  .option('--name <name>', 'suite name (default: the file name)')
  .option('--map <field=Header...>', 'use this column for a field when its header is not recognized: id, title, step, data, expected, priority, tags, precondition', (v: string, prev: string[]) => [...prev, v], [] as string[])
  .option('--dry-run', 'print the YAML instead of writing it')
  .option('--force', 'overwrite an existing suite file')
  .action((file: string, o: { out?: string; name?: string; map: string[]; dryRun?: boolean; force?: boolean }) => importCommand(file, o).then(done, fail));

program
  .command('discover [url]')
  .description('Crawl the app (read-only: only opens pages, never clicks or submits) and draft a YAML suite for review')
  .option('--max-pages <n>', 'most pages to open', '20')
  .option('--depth <n>', 'link depth from the start page', '3')
  .option('--storage-state <file>', 'Playwright storage-state file (a saved login) for pages behind authentication')
  .option('--login', 'log in first: fills the login form once with $TEST_USER and $PASSWORD from .env, then crawls (read-only)')
  .option('--user-var <name>', 'with --login: environment variable holding the username or email (default TEST_USER)')
  .option('--password-var <name>', 'with --login: environment variable holding the password (default PASSWORD)')
  .option('--menus', 'also open menus, tabs and navigation buttons to find more pages (requests that could change data are blocked)')
  .option('--llm', 'also ask the LLM for functional tests per page (sends the page snapshot, secrets masked)')
  .option('--explore', 'the LLM really uses the app (clicks, fills, submits: CHANGES its data, use a test environment) and writes tests from what happened')
  .option('--flows <n>', 'with --explore: most flows to write, 1 to 100 (default 5)')
  .option('--techniques <list>', 'testing techniques the LLM applies, comma separated: positive-negative, boundary, equivalence, edge, decision-table, state-transition, pairwise, use-case, error-guessing, security, smoke, or all')
  .option('--instructions <text>', 'your own instructions to the LLM about what to test')
  .option('--tests-per-page <auto|n>', 'with --llm: most functional tests per page, 1 to 30; "auto" (default) lets the LLM decide by page complexity, up to 12')
  .option('--out <file>', 'where to write the suite (default: <suitesDir>/discovered.yaml)')
  .option('--name <name>', 'suite name')
  .option('--dry-run', 'print the YAML instead of writing it')
  .option('--force', 'overwrite an existing suite file')
  .option('--headed', 'show the browser')
  .action((url: string | undefined, o: { maxPages: string; depth: string; storageState?: string; login?: boolean; userVar?: string; passwordVar?: string; llm?: boolean; explore?: boolean; flows?: string; techniques?: string; instructions?: string; testsPerPage?: string; out?: string; name?: string; dryRun?: boolean; force?: boolean; headed?: boolean; menus?: boolean }) =>
    discoverCommand({ ...(url ? { url } : {}), ...o, maxPages: Number(o.maxPages) || 20, depth: Number(o.depth) || 3 }).then(done, fail));

program
  .command('from-spec <file>')
  .description('Draft a YAML suite from a specification document (.md, .txt, .docx or .pdf; "-" reads pasted text from stdin) with an LLM; every test is tagged with its requirement')
  .option('--out <file>', 'where to write the suite (default: <suitesDir>/<name>.yaml)')
  .option('--name <name>', 'suite name (default: the title of the document, or the file name)')
  .option('--base-url <url>', 'baseURL of the suite (default: ${BASE_URL})')
  .option('--tests-per-requirement <auto|n>', 'most tests per requirement, 1 to 30; "auto" (default) lets the LLM decide, up to 12')
  .option('--only <ids>', 'only these requirement ids, comma separated (see --list)')
  .option('--techniques <list>', 'testing techniques the LLM applies, comma separated: positive-negative, boundary, equivalence, edge, decision-table, state-transition, pairwise, use-case, error-guessing, security, smoke, or all')
  .option('--instructions <text>', 'your own instructions to the LLM about what to test')
  .option('--list', 'show how the document is split into requirements and stop (no LLM, no key)')
  .option('--text', 'print the text read from the document and stop (check what was extracted from .docx / .pdf)')
  .option('--dry-run', 'print the YAML instead of writing it')
  .option('--force', 'overwrite an existing suite file')
  .action((file: string, o: { out?: string; name?: string; baseUrl?: string; testsPerRequirement?: string; techniques?: string; instructions?: string; only?: string; list?: boolean; text?: boolean;dryRun?: boolean; force?: boolean }) => fromSpecCommand(file, o).then(done, fail));

program
  .command('from-openapi <file-or-url>')
  .description('Draft API tests from an OpenAPI 3 or Swagger 2.0 document (JSON or YAML; a file or an http address). No LLM. Only GET operations unless --include-writes')
  .option('--out <file>', 'where to write the suite (default: <suitesDir>/<name>.yaml)')
  .option('--name <name>', 'suite name (default: the title of the document, or the file name)')
  .option('--base-url <url>', 'use this instead of the server written in the document (without a path it keeps the document\'s base path)')
  .option('--tag <tags>', 'only operations with these OpenAPI tags, comma separated')
  .option('--path <paths>', 'only these paths and what is below them, comma separated ("*" matches any text)')
  .option('--only <ids>', 'only these operations: operationId or "GET /path", comma separated')
  .option('--include-writes', 'also write POST, PUT, PATCH and DELETE tests; compile and run send them, so use a test environment')
  .option('--list', 'show the operations and what would be written, then stop')
  .option('--dry-run', 'print the YAML instead of writing it')
  .option('--force', 'overwrite an existing suite file')
  .action((input: string, o: FromOpenApiCliOptions) => fromOpenApiCommand(input, o).then(done, fail));

program
  .command('estimate [paths...]')
  .description('Estimate the token cost of compiling before you spend anything')
  .action((paths: string[]) => estimateCommand(paths).then(done, fail));

program
  .command('usage')
  .description('Show token usage and estimated savings so far')
  .action(() => done(usageCommand()));

program
  .command('validate [paths...]')
  .description('Validate YAML suite files against the Q-Ace schema (files or folders; default: suites)')
  .action((paths: string[]) => {
    const targets = paths.length > 0 ? paths : ['suites'];
    const files = targets.flatMap((t) => collectYaml(t));
    if (files.length === 0) {
      console.error('No YAML files found.');
      process.exitCode = 1;
      return;
    }
    let failed = 0;
    for (const file of files) {
      try {
        const suite = loadSuiteFile(file);
        console.log(`ok    ${file}  (${suite.tests.length} tests)`);
      } catch (e) {
        failed++;
        if (e instanceof SuiteError) {
          console.error(`FAIL  ${file}`);
          for (const i of e.issues) {
            const where = [i.line ? `line ${i.line}` : '', i.path].filter(Boolean).join(', ');
            console.error(`        ${where ? where + ': ' : ''}${i.message}`);
          }
        } else {
          console.error(`FAIL  ${file}: ${(e as Error).message}`);
        }
      }
    }
    if (failed > 0) process.exitCode = 1;
  });

function collectYaml(path: string): string[] {
  if (!existsSync(path)) {
    console.error(`Not found: ${path}`);
    process.exitCode = 1;
    return [];
  }
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
    const full = join(path, entry.name);
    if (entry.isDirectory()) return collectYaml(full);
    return /\.ya?ml$/i.test(entry.name) ? [full] : [];
  });
}

await program.parseAsync();
