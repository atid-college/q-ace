// The setup wizard: a small local web server (Node only, no dependencies) around the installation in setup.mjs.
// It listens on 127.0.0.1 and every request needs the access token that is part of the address it opens.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';

const AGENTS = ['claude', 'codex', 'copilot', 'cursor'];
const LOG_LINES = 400;

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: true }).on('error', () => undefined).unref();
  } catch {
    /* the address is printed anyway */
  }
}

/** What is already in the chosen folder, so the wizard can say what will happen. */
function describe(dir) {
  if (!existsSync(dir)) return 'new';
  if (!statSync(dir).isDirectory()) throw new Error(`${dir} is a file, not a folder.`);
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps['@q-ace-dev/cli'] || deps['q-ace']) return 'update'; // 'q-ace': installed from a pilot copy
  } catch {
    /* no package.json, or not one we can read */
  }
  return readdirSync(dir).length ? 'files' : 'new';
}

/** The folders inside `path`, for the Browse window (a web page cannot ask the system for a folder path). */
function folders(path) {
  const dir = resolve(path || homedir());
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const drives = process.platform === 'win32' ? [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => l + ':\\').filter((d) => existsSync(d)) : [];
  return { path: dir, parent: dir === parse(dir).root ? null : dirname(dir), folders: names.map((name) => ({ name, path: join(dir, name) })), drives };
}

export async function runWizard({ open, defaultDir, hasDemo, checkFolder, install }) {
  const token = randomBytes(24).toString('base64url');
  const task = { state: 'idle', step: 0, log: [], error: '', dir: '', demo: false };
  let cli = '';
  let ui = null; // { child, url }
  let partial = '';

  const output = (text) => {
    const lines = (partial + text).replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n|\r/);
    partial = lines.pop();
    task.log.push(...lines.filter((l) => l.trim()));
    task.log.splice(0, task.log.length - LOG_LINES);
  };

  const start = ({ dir, browsers, demo, examples, agent }) => {
    if (task.state === 'running') throw new Error('An installation is already running.');
    if (!['chromium', 'all', 'none'].includes(browsers)) throw new Error('Unknown browser choice.');
    if (agent && !AGENTS.includes(agent)) throw new Error('Unknown agent.');
    if (!String(dir ?? '').trim()) throw new Error('Choose a project folder.');
    const choices = { dir: checkFolder(dir), browsers, demo: Boolean(demo && hasDemo), examples: Boolean(demo && examples && hasDemo), agent: agent || undefined };
    describe(choices.dir);
    ui?.child.kill();
    ui = null;
    Object.assign(task, { state: 'running', step: 0, log: [], error: '', dir: choices.dir, demo: choices.demo });
    console.log(`Installing into ${choices.dir} ...`);
    install(choices, (i) => (task.step = i), output).then(
      (path) => {
        cli = path;
        task.state = 'done';
        console.log('Installation finished.');
      },
      (e) => {
        output('\n');
        task.state = 'error';
        task.error = e.message;
        console.error(`Installation failed: ${e.message}`);
      },
    );
  };

  /** Starts `q-ace ui` in the new project and gives back its address. It runs until this window is closed. */
  const startUi = (port) =>
    new Promise((done, fail) => {
      const child = spawn(process.execPath, [cli, 'ui', '--no-open', '--port', String(port)], { cwd: task.dir, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      const take = (chunk) => {
        text += chunk;
        const url = /Q-Ace UI: (\S+)/.exec(text)?.[1];
        if (url) done({ child, url });
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('error', fail);
      child.on('close', () => fail(new Error(text.trim() || 'The UI stopped.')));
    });

  const routes = {
    'GET /api/info': () => ({ defaultDir, hasDemo, agents: AGENTS, task: task.state }),
    'POST /api/check': ({ dir }) => {
      if (!String(dir ?? '').trim()) throw new Error('Choose a project folder.');
      const full = checkFolder(dir);
      return { dir: full, kind: describe(full) };
    },
    'POST /api/folders': ({ path }) => folders(path),
    'POST /api/install': (body) => {
      start(body);
      return { ok: true };
    },
    'GET /api/status': () => ({ state: task.state, step: task.step, log: task.log, error: task.error, dir: task.dir, demo: task.demo }),
    'POST /api/open-ui': async () => {
      if (task.state !== 'done') throw new Error('The installation is not finished.');
      if (!ui || ui.child.exitCode !== null) ui = await startUi(4173).catch(() => startUi(0)); // 0: any free port, when 4173 is taken
      console.log('\nQ-Ace is running. Keep this window open while you work; closing it stops Q-Ace.');
      return { url: ui.url };
    },
    'POST /api/quit': () => {
      if (task.state === 'running') throw new Error('Wait for the installation to finish.');
      setTimeout(() => process.exit(0), 200);
      return { ok: true };
    },
  };

  let port = 0;
  const server = createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.headers.host !== `127.0.0.1:${port}`) return send(403, { error: 'Forbidden' });
      if (req.method === 'GET' && url.pathname === '/') {
        if (url.searchParams.get('token') !== token) return send(403, 'Open the address printed in the setup window.', 'text/plain');
        return send(200, readFileSync(new URL('./wizard.html', import.meta.url), 'utf8'), 'text/html');
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(404, { error: 'Not found' });
      if (req.headers['x-token'] !== token) return send(403, { error: 'Forbidden' });
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 10_000) throw new Error('Request too large.');
      }
      send(200, await route(raw ? JSON.parse(raw) : {}));
    } catch (e) {
      send(400, { error: e.message });
    }
  });
  process.on('exit', () => ui?.child.kill());
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  port = server.address().port;
  const address = `http://127.0.0.1:${port}/?token=${token}`;
  console.log(`Q-Ace setup wizard: ${address}`);
  console.log('It opens in your browser. Keep this window open; press Ctrl+C to stop.');
  if (open) openBrowser(address);
}
