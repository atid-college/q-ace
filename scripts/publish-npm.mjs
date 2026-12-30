// Publishes every package to npm, dependencies first, after a clean build and the tests.
// Usage: npm run publish:npm [-- --dry-run]
// Safe to run again after a failure: versions that are already on npm are skipped.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const ORDER = ['core', 'reporter', 'mcp', 'ui', 'cli', 'create-q-ace'];
/** Sentences in the documentation that stop being true with the first publish. */
const OUTDATED = /not published to npm|עדיין לא פורסמה/;
const dryRun = process.argv.includes('--dry-run');

function fail(message) {
  console.error(`\nPublishing stopped: ${message}`);
  process.exit(1);
}

/** npm is a .cmd file on Windows, so it needs a shell there. Every argument here is a fixed word or a package name. */
function npm(args, { capture = false } = {}) {
  const how = { cwd: root, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8' };
  return process.platform === 'win32' ? spawnSync(['npm', ...args].join(' '), { ...how, shell: true }) : spawnSync('npm', args, how);
}

const packages = ORDER.map((dir) => ({ dir, ...JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')) }));
const missing = readdirSync(join(root, 'packages')).filter((d) => !ORDER.includes(d));
if (missing.length) fail(`add ${missing.join(', ')} to ORDER in scripts/publish-npm.mjs.`);
const { version } = packages[0];
if (packages.some((p) => p.version !== version)) fail('the packages have different version numbers. Run: npm run set-version -- <version>');

const outdated = ['README.md', 'docs/user-manual.en.md', 'docs/user-manual.he.md'].filter((f) => OUTDATED.test(readFileSync(join(root, f), 'utf8')));
if (outdated.length) {
  const message = `these files still say that Q-Ace is not on npm: ${outdated.join(', ')}.`;
  if (dryRun) console.warn(`Warning: ${message}`);
  else fail(`${message} Remove those sentences first (they are published with the UI).`);
}

if (!dryRun && npm(['whoami'], { capture: true }).status !== 0) fail('you are not logged in. Run: npm login');

// Left-over output of deleted source files must not be published.
for (const { dir } of packages) {
  if (!existsSync(join(root, 'packages', dir, 'tsconfig.json'))) continue;
  rmSync(join(root, 'packages', dir, 'dist'), { recursive: true, force: true });
  rmSync(join(root, 'packages', dir, 'tsconfig.tsbuildinfo'), { force: true });
}
if (npm(['test']).status !== 0) fail('the tests failed.');

for (const { dir, name } of packages) {
  const view = npm(['view', `${name}@${version}`, 'version'], { capture: true });
  if (view.status === 0 && view.stdout.trim() === version) {
    console.log(`\n${name}@${version} is already on npm, skipping.`);
    continue;
  }
  if (view.status !== 0 && !view.stderr.includes('E404')) fail(`could not ask npm about ${name}:\n${view.stderr}`);
  console.log(`\nPublishing ${name}@${version} ...`);
  const args = ['publish', '--workspace', `packages/${dir}`, '--access', 'public', ...(dryRun ? ['--dry-run'] : [])];
  if (npm(args).status !== 0) fail(`"npm ${args.join(' ')}" failed. Fix the problem and run this again; published packages are skipped.`);
}

console.log(dryRun ? '\nDry run finished. Nothing was published.' : `\nPublished ${version}. Check it: npm create q-ace@latest`);
