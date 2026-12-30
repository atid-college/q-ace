// Sets one version number in every package, including the @q-ace-dev/* dependencies between them.
// Usage: npm run set-version -- patch | minor | major | 1.2.3
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = ['package.json', ...readdirSync(join(root, 'packages')).map((n) => join('packages', n, 'package.json'))];
const packages = files.map((file) => {
  const path = join(root, file);
  const text = readFileSync(path, 'utf8');
  return { file, path, text, json: JSON.parse(text) };
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

const current = packages[0].json.version;
const arg = process.argv[2];
const parts = current.split('.').map(Number);
const next =
  arg === 'major' ? `${parts[0] + 1}.0.0`
  : arg === 'minor' ? `${parts[0]}.${parts[1] + 1}.0`
  : arg === 'patch' ? `${parts[0]}.${parts[1]}.${parts[2] + 1}`
  : arg;

if (!/^\d+\.\d+\.\d+$/.test(next ?? '')) {
  fail(`Current version: ${current}\nUsage: npm run set-version -- patch | minor | major | 1.2.3`);
}

const names = new Set(packages.map((p) => p.json.name));
for (const { file, path, text, json } of packages) {
  json.version = next;
  for (const deps of [json.dependencies, json.devDependencies, json.peerDependencies, json.optionalDependencies]) {
    for (const name of Object.keys(deps ?? {})) if (names.has(name)) deps[name] = next;
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  writeFileSync(path, (JSON.stringify(json, null, 2) + '\n').replaceAll('\n', eol));
  console.log(`${file}: ${next}`);
}

execSync('npm install --package-lock-only --no-audit --no-fund', { cwd: root, stdio: 'inherit' });
console.log(`\n${current} -> ${next}. Next: npm run publish:npm`);
