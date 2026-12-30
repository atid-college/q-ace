// Builds the client into dist/public: one JS bundle (esbuild, CodeMirror inside), one CSS file (Tailwind compiled at
// build time, no CDN), index.html and the locale files. Run by `npm run build`.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, 'dist', 'public');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(root, 'client', 'main.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  outfile: join(out, 'app.js'),
  logLevel: 'warning',
});

const require = createRequire(import.meta.url);
const tailwindBin = join(dirname(require.resolve('@tailwindcss/cli/package.json')), 'dist', 'index.mjs');
const css = spawnSync(process.execPath, [tailwindBin, '-i', join(root, 'client', 'app.css'), '-o', join(out, 'app.css'), '--minify'], { cwd: root, stdio: 'inherit' });
if (css.status !== 0) process.exit(css.status ?? 1);

cpSync(join(root, 'client', 'index.html'), join(out, 'index.html'));
cpSync(join(root, 'client', 'favicon.svg'), join(out, 'favicon.svg'));
cpSync(join(root, 'client', 'locales'), join(out, 'locales'), { recursive: true });
// The Docs page shows the user manual of the repository, so there is one text to maintain.
for (const lang of ['en', 'he']) cpSync(join(root, '..', '..', 'docs', `user-manual.${lang}.md`), join(out, 'docs', `user-manual.${lang}.md`));
console.log('ui client built:', out);
