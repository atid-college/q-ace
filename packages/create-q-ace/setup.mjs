#!/usr/bin/env node
// Sets up a Q-Ace project in one go, and with --bundle builds the folder to hand out. No dependencies, no build.
// Runs in three places:
//   npm        `npm create q-ace@latest`: installs q-ace from the npm registry
//   repository setup.bat / setup.sh at its root: builds and packs the packages first
//   bundle     setup.bat / setup.sh of a handed-out folder: uses the packages in its tarballs folder
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runWizard } from './wizard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const bundleRoot = resolve(here, '..');
const mode = existsSync(join(repoRoot, 'packages', 'create-q-ace', 'setup.mjs')) ? 'repo' : existsSync(join(bundleRoot, 'tarballs')) ? 'bundle' : 'npm';
/** The Q-Ace folder this runs from; there is none when it comes from npm. */
const root = mode === 'repo' ? repoRoot : mode === 'bundle' ? bundleRoot : null;
/** The demo shop (app/) and its example tests (suites/, files/). It travels next to this script: in the repository, on npm and in a handed-out folder. */
const demoDir = join(here, 'demo');
const PLAYWRIGHT = '@playwright/test@^1.65.0';
const VENDOR = 'vendor/q-ace';

const [NEW, WITH] = mode === 'npm' ? ['npm create q-ace@latest', 'npm create q-ace@latest [folder] -- [options]'] : ['setup.bat | sh setup.sh', 'setup.bat | sh setup.sh [folder] [options]'];

const HELP = `Set up a Q-Ace project.

  ${NEW.padEnd(45)} opens the setup wizard in your browser
  ${WITH.padEnd(45)} runs here in the terminal

  --browsers <chromium|all|none>   browsers to download (default: chromium)
  --demo / --no-demo               copy the demo shop app (no tests)
  --examples                       also copy its example tests (includes --demo)
  --agent <name>                   also set up claude, codex, copilot or cursor (MCP)
  --no-ui                          do not open the UI at the end
  -y, --yes                        no questions, use the defaults
  --cli                            ask the questions here instead of in the browser
  --no-open                        wizard: print its address, do not open the browser
${mode === 'repo' ? '  --bundle                         (repository only) write release/q-ace-installer to hand out\n' : ''}
Running it again on the same folder updates Q-Ace there; your files are never overwritten.`;

class Stop extends Error {}

/** Where the output of the commands goes: the terminal, or a function (the wizard shows it in the browser). */
let sink = null;
const say = (text) => (sink ? sink(text + '\n') : console.log(text));

/** Runs a command without blocking, so the wizard stays responsive. With `quiet` its output is shown only when it fails. */
function run(command, args, { cwd, shell = false, quiet = false, label }) {
  return new Promise((done, fail) => {
    const piped = quiet || sink !== null;
    const child = spawn(command, args, { cwd, shell, stdio: piped ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    let held = '';
    const take = (chunk) => (quiet ? (held += chunk) : sink(String(chunk)));
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.on('error', (e) => fail(new Stop(`Could not start "${label}": ${e.message}`)));
    child.on('close', (code) => {
      if (code === 0) return done();
      if (held) say(held);
      fail(new Stop(`"${label}" failed (see the messages above).`));
    });
  });
}

/** npm is a .cmd file on Windows, so it needs a shell there; arguments are quoted for it. */
function npm(args, cwd, options = {}) {
  const how = { ...options, cwd, label: `npm ${args.join(' ')}` };
  return process.platform === 'win32'
    ? run(['npm', ...args.map((a) => (/^[\w./@:=-]+$/.test(a) ? a : `"${a}"`))].join(' '), [], { ...how, shell: true })
    : run('npm', args, how);
}

const node = (args, cwd, options = {}) => run(process.execPath, args, { ...options, cwd, label: `node ${args.join(' ')}` });

/** Builds the repository and packs every package into `to`. */
async function packRepo(to) {
  if (!existsSync(join(root, 'node_modules'))) await npm(['install'], root);
  await npm(['run', 'build'], root, { quiet: true });
  // Everything a project installs; create-q-ace is this installer itself.
  const wanted = readdirSync(join(root, 'packages')).filter((n) => n !== 'create-q-ace');
  await npm(['pack', ...wanted.flatMap((n) => ['--workspace', `packages/${n}`]), '--pack-destination', to], root, { quiet: true });
}

const tarballs = (dir) => readdirSync(dir).filter((f) => f.endsWith('.tgz'));

async function bundle() {
  if (mode !== 'repo') throw new Stop('--bundle works only inside the Q-Ace repository.');
  const out = join(root, 'release', 'q-ace-installer');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'tarballs'), { recursive: true });
  mkdirSync(join(out, 'scripts'));
  await packRepo(join(out, 'tarballs'));
  for (const f of ['setup.bat', 'setup.sh']) copyFileSync(join(root, f), join(out, f));
  for (const f of ['setup.mjs', 'wizard.mjs', 'wizard.html']) copyFileSync(join(here, f), join(out, 'scripts', f));
  // In the handed-out folder the launchers start the copy in scripts/.
  for (const f of ['setup.bat', 'setup.sh']) {
    const path = join(out, f);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/packages([\\/])create-q-ace([\\/])setup\.mjs/, 'scripts$2setup.mjs'));
  }
  cpSync(demoDir, join(out, 'scripts', 'demo'), { recursive: true });
  writeFileSync(join(out, 'README.txt'), `Q-Ace setup\r\n\r\nNeeds Node.js 22.13 or newer (https://nodejs.org) and an internet connection.\r\nWindows: double-click setup.bat\r\nmacOS / Linux: sh setup.sh\r\n`);
  console.log(`\nReady to hand out (zip this folder): ${out}`);
}

/** The folder to set up, refused when writing a project there would be a mistake. */
function checkFolder(input) {
  const dir = resolve(root ? dirname(root) : process.cwd(), input.trim().replace(/^(["'])(.*)\1$/, '$2'));
  const same = (a, b) => relative(a, b) === '';
  const inside = (parent) => parent && (same(parent, dir) || dir.toLowerCase().startsWith(resolve(parent).toLowerCase() + sep));
  if (same(dir, parse(dir).root) || same(dir, homedir())) throw new Stop(`${dir} is not a project folder. Choose a folder of its own.`);
  if ([process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].some(inside)) throw new Stop(`${dir} is a system folder. Choose a folder of your own.`);
  if (root && inside(root)) throw new Stop(`${dir} is inside the Q-Ace folder itself. Choose a folder outside it.`);
  return dir;
}

/** What is offered first. From npm that is the current folder when it is empty or already a project. */
function defaultFolder() {
  if (root) return join(dirname(root), 'q-ace-project');
  const cwd = process.cwd();
  try {
    if (existsSync(join(cwd, 'package.json')) || readdirSync(cwd).length === 0) return checkFolder(cwd);
    return checkFolder(join(cwd, 'q-ace-project'));
  } catch {
    return join(homedir(), 'q-ace-project');
  }
}

async function ask(options) {
  const interactive = !options.yes && process.stdin.isTTY;
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const question = async (text, fallback) => (rl ? (await rl.question(`${text} [${fallback}]: `)).trim() || fallback : fallback);
  try {
    console.log('\nQ-Ace setup. Press Enter to accept the value in [brackets].\n');
    const dir = checkFolder(options.dir ?? (await question('Project folder (a name or a full path)', defaultFolder())));
    console.log(`  -> ${dir}`);
    let browsers = options.browsers;
    if (!browsers) browsers = (await question('Browsers: 1 = Chromium only, 2 = Chromium, Firefox and WebKit', '1')) === '2' ? 'all' : 'chromium';
    if (!['chromium', 'all', 'none'].includes(browsers)) throw new Stop('--browsers needs one of: chromium, all, none');
    let { demo, examples } = options;
    if (examples) demo = true;
    if (demo === undefined) demo = rl ? /^y/i.test(await question('Copy the demo shop app, a small website to test? (y/n)', 'n')) : false;
    if (examples === undefined) examples = demo && rl ? /^y/i.test(await question('Also add its ready-made example tests? (y/n)', 'n')) : false;
    return { dir, browsers, demo, examples };
  } finally {
    rl?.close();
  }
}

function launcher(dir, name, command) {
  const bat = join(dir, `${name}.bat`);
  const sh = join(dir, `${name}.sh`);
  if (!existsSync(bat)) writeFileSync(bat, `@echo off\r\ncd /d "%~dp0"\r\n${command}\r\nif errorlevel 1 pause\r\n`);
  if (!existsSync(sh)) {
    writeFileSync(sh, `#!/bin/sh\ncd "$(dirname "$0")" || exit 1\nexec ${command}\n`);
    chmodSync(sh, 0o755);
  }
}

/** The public values of the demo shop, which tests drafted from its openapi.yaml read from .env. */
const DEMO_ENV = { API_KEY: 'ember-session-7f3a', API_PASSWORD: 'demo123' };

/** Adds the variables that .env does not have; a value that is already there is kept. */
function addEnv(dir, values) {
  const path = join(dir, '.env');
  const text = readFileSync(path, 'utf8');
  const missing = Object.entries(values).filter(([name]) => !new RegExp(`^\\s*${name}\\s*=`, 'm').test(text));
  if (missing.length) writeFileSync(path, `${text.replace(/\n?$/, '\n')}\n# Demo shop (public demo values)\n${missing.map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
}

const STEPS = ['Preparing the Q-Ace packages', 'Installing into the project', 'Downloading browsers', 'Creating the project files'];

/** The installation itself, used by the terminal and by the wizard. Resolves with the path of the installed CLI. */
async function install({ dir, browsers, demo, examples, agent }, step) {
  mkdirSync(dir, { recursive: true });

  step(0);
  const vendor = join(dir, VENDOR);
  const temp = mode === 'repo' ? mkdtempSync(join(tmpdir(), 'q-ace-pack-')) : null;
  try {
    if (mode !== 'npm') {
      if (temp) await packRepo(temp);
      const from = temp ?? join(root, 'tarballs');
      const files = tarballs(from);
      if (files.length === 0) throw new Stop(`No packages found in ${from}.`);
      // The packages live inside the project, so it keeps working without this folder (another computer, CI).
      rmSync(vendor, { recursive: true, force: true });
      mkdirSync(vendor, { recursive: true });
      for (const f of files) copyFileSync(join(from, f), join(vendor, f));
    }
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }

  step(1);
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) {
    const name = basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'q-ace-project';
    writeFileSync(pkgPath, JSON.stringify({ name, private: true, type: 'module' }, null, 2) + '\n');
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    throw new Stop(`${pkgPath} is not valid JSON (${e.message}). Fix it, or choose another folder.`);
  }
  // On an update from tarballs, remove first: a rebuilt package with the same version number would otherwise be taken
  // from the lock file. From npm only packages installed from tarballs (a pilot copy) have to go.
  const old = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter(([n, spec]) => (n === 'q-ace' || /^@q-ace(-dev)?[/]/.test(n)) && (mode !== 'npm' || String(spec).startsWith('file:')))
    .map(([n]) => n);
  if (old.length) await npm(['uninstall', ...old, '--no-audit', '--no-fund'], dir);
  let packages;
  if (mode === 'npm') {
    rmSync(vendor, { recursive: true, force: true });
    // This installer and the CLI are released together with the same version number.
    packages = [`@q-ace-dev/cli@^${JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version}`];
  } else packages = tarballs(vendor).map((f) => `./${VENDOR}/${f}`);
  await npm(['install', '--save-dev', ...packages, PLAYWRIGHT, '--no-audit', '--no-fund'], dir);

  step(2);
  if (browsers === 'none') say('Skipped. Later: npx playwright install chromium');
  else await node([join(dir, 'node_modules', '@playwright', 'test', 'cli.js'), 'install', ...(browsers === 'all' ? ['chromium', 'firefox', 'webkit'] : ['chromium'])], dir);

  step(3);
  const cli = join(dir, 'node_modules', '@q-ace-dev', 'cli', 'dist', 'index.js');
  // The Playwright config declares only the browsers chosen here. With "none" an existing config stays as it is.
  const declare = browsers === 'none' && existsSync(join(dir, 'playwright.config.ts')) ? [] : ['--browsers', browsers === 'all' ? 'all' : 'chromium'];
  await node([cli, 'init', ...declare, ...(agent ? ['--agent', agent] : [])], dir, { quiet: true });
  if (!existsSync(join(dir, '.env'))) copyFileSync(join(dir, '.env.example'), join(dir, '.env'));
  launcher(dir, 'q-ace-ui', 'npx q-ace ui');
  const copy = (name) => cpSync(join(demoDir, name), join(dir, name), { recursive: true, force: false });
  if (demo) {
    copy('app');
    if (existsSync(join(dir, 'app', 'server.mjs'))) launcher(dir, 'demo-app', 'node app/server.mjs');
    addEnv(dir, DEMO_ENV);
  }
  if (examples) ['suites', 'files'].forEach(copy);
  return cli;
}

async function setup(options) {
  const choices = { ...(await ask(options)), agent: options.agent };
  const cli = await install(choices, (i) => console.log(`\n[${i + 1}/${STEPS.length}] ${STEPS[i]}`));
  const { dir, demo } = choices;
  console.log(`\nDone. Your project: ${dir}`);
  console.log('Next time open the UI by double-clicking q-ace-ui.bat (macOS / Linux: ./q-ace-ui.sh).');
  console.log('To compile with an LLM, add your API key in the UI under Settings. Running tests needs no key.');
  if (demo) console.log('Demo shop: start demo-app.bat (./demo-app.sh) in its own window before compiling tests against it.');

  if (options.ui === false || options.yes || !process.stdin.isTTY) return;
  console.log('\nOpening the UI now. Press Ctrl+C to stop it.\n');
  spawnSync(process.execPath, [cli, 'ui'], { cwd: dir, stdio: 'inherit' });
}

try {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: {
      browsers: { type: 'string' },
      demo: { type: 'boolean' },
      examples: { type: 'boolean' },
      agent: { type: 'string' },
      ui: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      bundle: { type: 'boolean' },
      cli: { type: 'boolean' },
      open: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (v.help) console.log(HELP);
  else if (major < 22 || (major === 22 && minor < 13)) throw new Stop(`Node.js 22.13 or newer is required (this is ${process.versions.node}). Get it from https://nodejs.org`);
  else if (v.bundle) await bundle();
  // Nothing to go on (a double click): the wizard. A folder or any choice on the command line: the terminal.
  else if (positionals.length === 0 && Object.keys(v).every((k) => k === 'open')) {
    await runWizard({
      open: v.open !== false,
      defaultDir: defaultFolder(),
      hasDemo: true,
      checkFolder,
      install: async (choices, step, output) => {
        sink = output;
        try {
          return await install(choices, step);
        } finally {
          sink = null;
        }
      },
    });
  } else await setup({ ...v, dir: positionals[0] });
} catch (e) {
  console.error(`\nSetup stopped: ${e instanceof Stop || e.code?.startsWith('ERR_PARSE_ARGS') ? e.message : (e.stack ?? e)}`);
  process.exitCode = 1;
}
