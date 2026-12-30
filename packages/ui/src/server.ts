import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import {
  readLock,
  analyze,
  createProvider,
  detectFlaky,
  fromOpenApi,
  gradeTests,
  importFile,
  IMPORT_FIELDS,
  type ImportField,
  historyPath,
  buildHistoryStats,
  readRunArtifacts,
  runArtifactsDir,
  HEAL_DIR,
  resolveInRun,
  loadConfig,
  loadSuiteFile,
  MAX_OPENAPI_CHARS,
  openHistory,
  parseSuite,
  providerConfig,
  readOpenApiSource,
  renderHealHtml,
  runAndCollectFailures,
  SuiteError,
  trackUsage,
  resetUsage,
  usageSummary,
  startPlaywrightTest,
  checkAppsForRun,
  CONFIG_FILE,
  type HealReport,
  type LLMProvider,
  type QAceConfig,
} from '@q-ace-dev/core';
import { applyPatches, compileProject, discover, fromSpec, inRunFindings, findSuiteFiles, healAll, MAX_SPEC_CHARS, MAX_SPEC_FILE_BYTES, MAX_SPEC_REQUIREMENTS, openBrowser, editedGenerated, missingCode, missingCodeMessage, ungeneratedTests, restoreCode, saveCode, suiteCode, parseTestsPerPage, parseTechniques, MAX_FLOWS, MAX_INSTRUCTIONS, planCompile, readSpecDocument,retargetSpecSuite, splitSpec,suiteBaseName, type FromSpecResult, type HealFinding } from '@q-ace-dev/core/compile';
import { editEnv, isValidKey, looksSecret, parseEnv, SETTING_FIELDS } from './env-file.js';
import { Jobs } from './jobs.js';

export interface UiOptions {
  cwd: string;
  /** Secret that must come with every request (cookie). Random when omitted. */
  token?: string;
  /** File of `@q-ace-dev/reporter`, so that runs started from the UI are recorded in the history. */
  reporterPath?: string;
  version?: string;
  /** Folder with index.html, app.js, app.css and locales (default: next to this file). */
  publicDir?: string;
}

const COOKIE = 'qace_token';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
};

/** Tags typed in the UI (array or comma separated text): letters, digits, "_" and "-" only. */
const cleanTags = (raw: unknown): string[] => {
  const items = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  return [...new Set(items.map((x) => String(x).trim().replace(/^@/, '').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '')).filter(Boolean))];
};
/** A base URL typed in the UI: an http(s) address or a ${ENV} placeholder; undefined when empty or not acceptable. */
const cleanBaseUrl = (raw: unknown): string | undefined => {
  const v = String(raw ?? '').trim();
  return /^https?:\/\/\S+$/i.test(v) || /^\$\{[A-Za-z_][A-Za-z0-9_]*\}\S*$/.test(v) ? v : undefined;
};
const EMPTY_SUITE = (name: string, baseURL = '${BASE_URL}', tags: string[] = []) => `suite: ${JSON.stringify(name)}
baseURL: ${JSON.stringify(baseURL)}
${tags.length ? `tags: [${tags.map((x) => JSON.stringify(x)).join(', ')}]\n` : ''}tests:
  - id: TC-001
    title: Describe what this test checks
    steps:
      - Navigate to /
      - step: Click "Example"
        expect: The text "Example" is displayed
`;

/** Resolves `p` inside `root`; undefined when it escapes the folder. */
function inside(root: string, p: string): string | undefined {
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? abs : undefined;
}

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The management UI backend: a Hono app. Everything needs the token cookie and a localhost Host header. */
export function createApp(opts: UiOptions): { app: Hono; token: string; jobs: Jobs } {
  const cwd = resolve(opts.cwd);
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const publicDir = opts.publicDir ?? join(import.meta.dirname, 'public');
  const jobs = new Jobs();
  const app = new Hono();
  const cfg = (): QAceConfig => loadConfig(cwd);
  const suitesRoot = () => join(cwd, cfg().suitesDir);

  // ---- Security: localhost only, token cookie, same-origin for changes ----
  app.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return c.text('Forbidden host', 403);
    const origin = c.req.header('origin');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && origin && origin.toLowerCase() !== `http://${host}`) return c.text('Forbidden origin', 403);
    const q = c.req.query('token');
    if (q && sameToken(q, token)) {
      setCookie(c, COOKIE, token, { httpOnly: true, sameSite: 'Strict', path: '/' });
      const url = new URL(c.req.url);
      url.searchParams.delete('token');
      return c.redirect(url.pathname + url.search, 302);
    }
    const cookie = getCookie(c, COOKIE);
    if (!cookie || !sameToken(cookie, token)) {
      return c.req.path.startsWith('/api/') ? c.json({ error: 'unauthorized' }, 401) : c.text('Open the address printed by "q-ace ui" (it contains the access token).', 401);
    }
    await next();
  });

  const fail = (c: Context, status: 400 | 404 | 409 | 422 | 500, error: string, extra: Record<string, unknown> = {}) => c.json({ error, ...extra }, status);
  const suiteFile = (rel: string | undefined): string | undefined => {
    if (!rel || !/\.ya?ml$/i.test(rel)) return undefined;
    return inside(suitesRoot(), rel);
  };
  const provider = (command: string): (LLMProvider & { total: unknown }) | undefined => {
    try {
      return trackUsage(createProvider(providerConfig(cfg())), cwd, command);
    } catch {
      return undefined;
    }
  };

  // ---- Project info ----
  app.get('/api/info', (c) => {
    const config = cfg();
    let model = config.llm.model ?? '';
    let llmReady = true;
    try {
      const pc = providerConfig(config);
      model = pc.model;
      createProvider(pc); // throws when the API key (or base URL) is missing
    } catch {
      llmReady = false;
    }
    return c.json({
      cwd,
      version: opts.version ?? '',
      suitesDir: config.suitesDir,
      outDir: config.outDir,
      llm: { provider: config.llm.provider, model, ready: llmReady },
      hasReport: existsSync(join(cwd, 'playwright-report', 'index.html')),
      hasHistory: existsSync(historyPath(cwd, config.history?.path)),
    });
  });

  // Browser projects declared in playwright.config.* (best effort: names written as name: '...'). `--project X` fails when the config declares none.
  const configProjects = (): string[] => {
    for (const f of ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs', 'playwright.config.mts']) {
      const p = join(cwd, f);
      if (!existsSync(p)) continue;
      const src = readFileSync(p, 'utf8');
      const at = src.search(/projects\s*:/);
      if (at < 0) return [];
      // "api" is not a browser: it holds the API-only tests and is added to every run by itself.
      return [...new Set([...src.slice(at).matchAll(/\bname\s*:\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]!))].filter((n) => n !== 'api');
    }
    return [];
  };
  app.get('/api/projects', (c) => c.json({ projects: configProjects() }));

  // ---- Settings: the project's .env file. Secret values never leave the server: the browser only learns whether they are set. ----
  const envPath = join(cwd, '.env');
  const readEnv = () => (existsSync(envPath) ? readFileSync(envPath, 'utf8') : '');
  const envIgnored = () => {
    const gi = join(cwd, '.gitignore');
    return existsSync(gi) && readFileSync(gi, 'utf8').split(/\r?\n/).some((l) => /^\/?\.env\*?$/.test(l.trim()));
  };
  app.get('/api/settings', (c) => {
    const vars = parseEnv(readEnv());
    const view = (key: string) => {
      const secret = looksSecret(key);
      const value = vars.get(key);
      return { key, secret, set: value !== undefined && value !== '', ...(secret || value === undefined ? {} : { value }) };
    };
    const known = new Set(SETTING_FIELDS.map((f) => f.key));
    return c.json({
      file: '.env',
      exists: existsSync(envPath),
      gitignored: envIgnored(),
      codeStyle: cfg().codeStyle === 'pom' ? 'pom' : 'standard', // "flat" is another name for "standard"
      llmHeal: { enabled: false, onHeal: 'pass', inCI: false, maxPerRun: 5, ...cfg().llmHeal },
      fields: SETTING_FIELDS.map((f) => ({ ...f, ...view(f.key) })),
      custom: [...vars.keys()].filter((k) => !known.has(k)).map(view),
    });
  });
  app.put('/api/settings', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { set?: Record<string, unknown>; unset?: unknown; codeStyle?: unknown; llmHeal?: unknown };
    const { codeStyle } = body;
    let llmHeal: { enabled: boolean; onHeal: 'pass' | 'fail'; inCI: boolean; maxPerRun: number } | undefined;
    if (body.llmHeal !== undefined) {
      const v = (body.llmHeal ?? {}) as Record<string, unknown>;
      const { enabled, onHeal, inCI, maxPerRun } = v;
      if (typeof enabled !== 'boolean' || typeof inCI !== 'boolean' || (onHeal !== 'pass' && onHeal !== 'fail') || !Number.isInteger(maxPerRun) || (maxPerRun as number) < 1) {
        return fail(c, 422, 'llmHeal needs enabled and inCI (true or false), onHeal ("pass" or "fail") and maxPerRun (a positive whole number)');
      }
      llmHeal = { enabled, onHeal, inCI, maxPerRun: maxPerRun as number };
    }
    if (codeStyle !== undefined && codeStyle !== 'standard' && codeStyle !== 'pom') return fail(c, 422, 'codeStyle must be "standard" or "pom"');
    const set: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.set ?? {})) {
      if (!isValidKey(k)) return fail(c, 422, `Invalid variable name: ${k}`);
      if (typeof v !== 'string') return fail(c, 422, `The value of ${k} must be text`);
      set[k] = v.trim();
    }
    const unset = Array.isArray(body.unset) ? body.unset.filter((k): k is string => typeof k === 'string' && isValidKey(k)) : [];
    let next: string;
    try {
      next = editEnv(readEnv(), set, unset);
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
    if (codeStyle !== undefined || llmHeal !== undefined) {
      // These are project settings, kept in q-ace.config.json; everything else there stays as it is.
      const configPath = join(cwd, CONFIG_FILE);
      let file: Record<string, unknown>;
      try {
        file = existsSync(configPath) ? (JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>) : {};
      } catch (e) {
        return fail(c, 422, `${CONFIG_FILE}: ${(e as Error).message}`);
      }
      writeFileSync(configPath, JSON.stringify({ ...file, ...(codeStyle !== undefined ? { codeStyle } : {}), ...(llmHeal ? { llmHeal } : {}) }, null, 2) + '\n');
    }
    if (Object.keys(set).length > 0 || unset.length > 0) writeFileSync(envPath, next);
    // loadEnvFile never overrides variables that are already set, so keep this process in step with the file.
    for (const [k, v] of Object.entries(set)) process.env[k] = v;
    for (const k of unset) if (!(k in set)) delete process.env[k];
    return c.json({ ok: true });
  });

  // ---- Suites ----
  app.get('/api/suites', async (c) => {
    const config = cfg();
    let files: string[] = [];
    try {
      files = findSuiteFiles(cwd, [config.suitesDir]);
    } catch {
      /* no suites folder yet */
    }
    const out = [];
    for (const file of files) {
      const rel = relative(suitesRoot(), file).split(sep).join('/');
      try {
        const suite = loadSuiteFile(file);
        let pending = 0;
        try {
          const plan = await planCompile(cwd, config, [relative(cwd, file)]);
          pending = plan.deterministicSteps + plan.llmSteps;
        } catch {
          /* planning is only informative */
        }
        let ungenerated: string[] = [];
        try {
          ungenerated = [...(await ungeneratedTests(cwd, config, file, suite, readLock(join(cwd, config.lockFile))))];
        } catch {
          /* an unreadable lock file is reported by compile */
        }
        out.push({
          file: rel,
          ok: true,
          name: suite.suite,
          tags: [...new Set([...suite.tags, ...suite.tests.flatMap((t) => t.tags)])],
          tests: suite.tests.map((t) => ({ id: t.id, title: t.title, tags: [...new Set([...suite.tags, ...t.tags])], priority: t.priority })),
          pendingSteps: pending,
          spec: `${suiteBaseName(file)}.spec.ts`,
          // The lock file is shared, so no pending steps does not mean this suite has code (for example a duplicate).
          generated: existsSync(join(cwd, config.outDir, `${suiteBaseName(file)}.spec.ts`)) && ungenerated.length === 0,
          ungenerated,
        });
      } catch (e) {
        out.push({ file: rel, ok: false, issues: e instanceof SuiteError ? e.issues : [{ path: '', message: (e as Error).message }] });
      }
    }
    return c.json({ suites: out });
  });

  app.get('/api/suite', (c) => {
    const file = suiteFile(c.req.query('file'));
    if (!file || !existsSync(file)) return fail(c, 404, 'not found');
    return c.json({ source: readFileSync(file, 'utf8') });
  });

  const check = (source: string, name: string) => {
    try {
      const s = parseSuite(source, name);
      return { ok: true as const, tests: s.tests.length };
    } catch (e) {
      return { ok: false as const, issues: e instanceof SuiteError ? e.issues : [{ path: '', message: (e as Error).message }] };
    }
  };

  app.post('/api/validate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { source?: string };
    return c.json(check(String(body.source ?? ''), 'editor'));
  });

  app.put('/api/suite', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { file?: string; source?: string };
    const file = suiteFile(body.file);
    if (!file || typeof body.source !== 'string') return fail(c, 400, 'bad request');
    const r = check(body.source, body.file!);
    if (!r.ok) return fail(c, 422, 'invalid', { issues: r.issues });
    writeFileSync(file, body.source, 'utf8');
    return c.json({ ok: true, tests: r.tests });
  });

  /** "auth/Login flow" -> "auth/Login-flow": folders separated by "/", at most 4 levels, only letters (any language), digits, "_" and "-". Undefined when nothing is left. */
  const cleanPath = (raw: unknown): string | undefined => {
    const parts = String(raw ?? '')
      .replace(/\.ya?ml$/i, '')
      .split(/[\\/]+/)
      .map((x) => x.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, ''))
      .filter(Boolean);
    return parts.length > 0 && parts.length <= 4 ? parts.join('/') : undefined;
  };
  /** Generated tests are named after the file name only, so two suites in different folders must not share one. */
  const baseClash = (target: string, ignore?: string): boolean => {
    let files: string[] = [];
    try {
      files = findSuiteFiles(cwd, [cfg().suitesDir]);
    } catch {
      /* no suites folder yet */
    }
    return files.some((f) => resolve(f) !== resolve(target) && (!ignore || resolve(f) !== resolve(ignore)) && suiteBaseName(f) === suiteBaseName(target));
  };
  /** Checks a new suite path: the file it would be, or the error response to answer with. */
  const newTarget = (c: Context, raw: unknown, ext = '.yaml', ignore?: string): { rel: string; abs: string } | Response => {
    const p = cleanPath(raw);
    if (!p) return fail(c, 400, 'name');
    const rel = p + ext;
    const abs = suiteFile(rel);
    if (!abs) return fail(c, 400, 'name');
    const sameFile = ignore !== undefined && abs.toLowerCase() === resolve(ignore).toLowerCase();
    if (!sameFile && existsSync(abs)) return fail(c, 409, 'exists');
    if (baseClash(abs, ignore)) return fail(c, 409, 'samebase');
    return { rel, abs };
  };
  const pruneEmptyDirs = (from: string) => {
    const root = resolve(suitesRoot());
    for (let d = dirname(resolve(from)); d !== root && d.startsWith(root); d = dirname(d)) {
      try {
        if (readdirSync(d).length > 0) break;
        rmdirSync(d);
      } catch {
        break;
      }
    }
  };
  const removeGenerated = (file: string): number => {
    let n = 0;
    for (const ext of ['spec', 'flows']) {
      const g = join(cwd, cfg().outDir, `${suiteBaseName(file)}.${ext}.ts`);
      if (existsSync(g)) {
        rmSync(g, { force: true });
        n++;
      }
    }
    return n;
  };

  app.post('/api/suite', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; file?: string; baseURL?: string; tags?: unknown };
    const target = newTarget(c, body.file?.trim() || body.name);
    if (target instanceof Response) return target;
    const baseURL = cleanBaseUrl(body.baseURL);
    if (String(body.baseURL ?? '').trim() && !baseURL) return fail(c, 400, 'baseURL');
    mkdirSync(dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, EMPTY_SUITE(String(body.name ?? '').trim() || basename(target.rel, '.yaml'), baseURL, cleanTags(body.tags)), 'utf8');
    return c.json({ file: target.rel });
  });

  app.delete('/api/suite', (c) => {
    const file = suiteFile(c.req.query('file'));
    if (!file || !existsSync(file)) return fail(c, 404, 'not found');
    rmSync(file);
    pruneEmptyDirs(file);
    return c.json({ ok: true });
  });

  /** Sets the suite name shown in the list, leaving the rest of the file as it is. */
  const setSuiteName = (file: string, name: string) => {
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replace(/^suite:[ \t]*.*$/m, () => `suite: ${JSON.stringify(name)}`), 'utf8');
  };

  // Rename or move (the new path may be in another folder), and optionally change the suite name. The generated tests of the old file name are removed; compile writes them again.
  app.post('/api/suite/rename', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { file?: string; to?: string; name?: string; overwrite?: boolean };
    const name = String(body.name ?? '').replace(/\s+/g, ' ').trim();
    const from = suiteFile(body.file);
    if (!from || !existsSync(from)) return fail(c, 404, 'not found');
    const target = newTarget(c, body.to, /\.yml$/i.test(from) ? '.yml' : '.yaml', from);
    if (target instanceof Response) return target;
    if (resolve(target.abs) === resolve(from)) {
      if (name) setSuiteName(from, name);
      return c.json({ file: target.rel, removedGenerated: 0 });
    }
    // Renaming deletes the generated spec and flows of the old name: ask before losing a hand edit.
    if (!body.overwrite && suiteBaseName(from) !== suiteBaseName(target.abs)) {
      const own = ['spec', 'flows'].map((ext) => `${cfg().outDir}/${suiteBaseName(from)}.${ext}.ts`);
      const lost = (await editedGenerated(cwd, cfg(), from)).filter((p) => own.includes(p));
      if (lost.length > 0) return fail(c, 409, 'edited', { files: lost });
    }
    mkdirSync(dirname(target.abs), { recursive: true });
    renameSync(from, target.abs);
    if (name) setSuiteName(target.abs, name);
    pruneEmptyDirs(from);
    const removed = suiteBaseName(from) === suiteBaseName(target.abs) ? 0 : removeGenerated(from);
    return c.json({ file: target.rel, removedGenerated: removed });
  });

  app.post('/api/suite/duplicate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { file?: string; to?: string };
    const from = suiteFile(body.file);
    if (!from || !existsSync(from)) return fail(c, 404, 'not found');
    const target = newTarget(c, body.to, /\.yml$/i.test(from) ? '.yml' : '.yaml');
    if (target instanceof Response) return target;
    // The copy gets its own suite name, so its tests do not show up twice under one name.
    const copy = readFileSync(from, 'utf8').replace(/^suite:[ \t]*.*$/m, `suite: ${basename(target.rel).replace(/\.ya?ml$/i, '')}`);
    mkdirSync(dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, copy, 'utf8');
    return c.json({ file: target.rel });
  });

  app.get('/api/suite/download', (c) => {
    const file = suiteFile(c.req.query('file'));
    if (!file || !existsSync(file)) return fail(c, 404, 'not found');
    return c.body(readFileSync(file, 'utf8'), 200, {
      'content-type': 'text/yaml; charset=utf-8',
      'content-disposition': `attachment; filename="${basename(file).replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      'x-content-type-options': 'nosniff',
    });
  });

  // Upload a YAML file from the user's computer. It must be a valid suite; nothing is written otherwise.
  app.post('/api/suite/upload', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { filename?: string; content?: string; name?: string };
    const fname = String(body.filename ?? '');
    if (!/\.ya?ml$/i.test(fname) || typeof body.content !== 'string' || body.content.length > 2_000_000) return fail(c, 400, 'file');
    const r = check(body.content, fname);
    if (!r.ok) return fail(c, 422, 'invalid', { issues: r.issues });
    const target = newTarget(c, body.name || fname, /\.yml$/i.test(fname) ? '.yml' : '.yaml');
    if (target instanceof Response) return target;
    mkdirSync(dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, body.content, 'utf8');
    return c.json({ file: target.rel, tests: r.tests });
  });

  // ---- Generated code: view, edit by hand, restore ----
  /** Loads the project's tests without running them, so a syntax or import error shows right after saving. */
  const checkSpec = async (file: string): Promise<{ ok: boolean; message?: string } | null> => {
    const spec = `${cfg().outDir}/${suiteBaseName(file)}.spec.ts`;
    if (!existsSync(join(cwd, spec))) return null;
    let output = '';
    const run = startPlaywrightTest(cwd, [spec, '--list', '--reporter=list'], undefined, (text) => {
      output += text;
    });
    if ('error' in run) return null;
    const timer = setTimeout(() => run.child.kill(), 30_000);
    const code = await run.done;
    clearTimeout(timer);
    // eslint-disable-next-line no-control-regex
    return code === 0 ? { ok: true } : { ok: false, message: output.replace(/\u001b\[[0-9;]*m/g, '').trim().slice(0, 3000) };
  };

  app.get('/api/code', async (c) => {
    const file = suiteFile(c.req.query('file'));
    if (!file || !existsSync(file)) return fail(c, 404, 'not found');
    return c.json(await suiteCode(cwd, cfg(), file));
  });

  app.put('/api/code', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { file?: string; path?: string; content?: string; base?: string };
    const file = suiteFile(b.file);
    if (!file || typeof b.path !== 'string' || typeof b.content !== 'string' || typeof b.base !== 'string' || b.content.length > 2_000_000) return fail(c, 400, 'bad request');
    if (jobs.running) return busy(c);
    const result = await saveCode(cwd, cfg(), file, b.path, b.content, b.base);
    if (result === 'not-found') return fail(c, 404, 'not found');
    if (result === 'changed') return fail(c, 409, 'changed');
    return c.json({ saved: true, check: await checkSpec(file) });
  });

  app.post('/api/code/restore', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { file?: string; path?: string };
    const file = suiteFile(b.file);
    if (!file || typeof b.path !== 'string') return fail(c, 400, 'bad request');
    if (jobs.running) return busy(c);
    if (!(await restoreCode(cwd, cfg(), file, b.path))) return fail(c, 409, 'pending');
    return c.json({ restored: true });
  });

  // ---- Import of test cases from CSV / Excel ----
  app.post('/api/import', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { filename?: string; content?: string; name?: string; map?: Record<string, string>; save?: boolean };
    const ext = extname(String(b.filename ?? '')).toLowerCase();
    if (!['.csv', '.xlsx', '.json', '.xml'].includes(ext) || typeof b.content !== 'string' || b.content.length > 12_000_000) return fail(c, 400, 'file');
    const map: Partial<Record<ImportField, string>> = {};
    for (const f of IMPORT_FIELDS) if (typeof b.map?.[f] === 'string' && b.map[f]) map[f] = b.map[f];
    const dir = mkdtempSync(join(tmpdir(), 'q-ace-import-'));
    const tmp = join(dir, 'upload' + ext);
    try {
      writeFileSync(tmp, Buffer.from(b.content, 'base64'));
      const base = basename(String(b.filename), ext);
      const r = await importFile(tmp, { suiteName: b.name?.trim() || base, map });
      const result = { yaml: r.yaml, tests: r.tests, steps: r.steps, columns: r.columns, headers: r.headers, warnings: r.warnings, format: r.format, suiteName: r.suiteName, file: (cleanPath(r.suiteName) ?? 'imported') + '.yaml' };
      if (!b.save) return c.json(result);
      const target = newTarget(c, r.suiteName || 'imported');
      if (target instanceof Response) return target;
      mkdirSync(dirname(target.abs), { recursive: true });
      writeFileSync(target.abs, r.yaml, 'utf8');
      return c.json({ ...result, file: target.rel, saved: true });
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---- Discover: crawl an app (read-only) and draft a suite ----
  const cleanInstructions = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, MAX_INSTRUCTIONS) : '');
  let discovering = false;
  // A long exploration cannot be one request (browsers give up after a few minutes): with `background` it runs as a task.
  interface DiscoverTask { id: string; state: 'running' | 'done' | 'error'; current: string; flow: string; result?: unknown; error?: string; controller: AbortController }
  let discoverTask: DiscoverTask | undefined;
  app.post('/api/discover', async (c) => {
    if (jobs.running || discovering) return busy(c);
    const b = (await c.req.json().catch(() => ({}))) as { url?: string; maxPages?: number; depth?: number; llm?: boolean; testsPerPage?: unknown; name?: string; baseURL?: string; tags?: unknown; login?: boolean; userVar?: unknown; passwordVar?: unknown; explore?: boolean; flows?: unknown; techniques?: unknown; instructions?: unknown; background?: boolean; menus?: boolean };
    if (String(b.baseURL ?? '').trim() && !cleanBaseUrl(b.baseURL)) return fail(c, 400, 'baseURL');
    if (typeof b.url !== 'string' || !/^https?:\/\//i.test(b.url.trim())) return fail(c, 400, 'url');
    // JSON input: 'auto' or an integer; a numeric string is refused.
    const testsPerPage = typeof b.testsPerPage === 'number' || b.testsPerPage === 'auto' ? parseTestsPerPage(b.testsPerPage) : undefined;
    if (b.testsPerPage !== undefined && testsPerPage === undefined) return fail(c, 400, 'testsPerPage');
    const varName = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const userVar = varName(b.userVar);
    const passwordVar = varName(b.passwordVar);
    if (b.login && [userVar, passwordVar].some((v) => v !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v))) return fail(c, 400, 'loginVar');
    if (b.explore && b.flows !== undefined && !(Number.isInteger(b.flows) && (b.flows as number) >= 1 && (b.flows as number) <= MAX_FLOWS)) return fail(c, 400, 'flows');
    const techniques = b.techniques === undefined ? [] : parseTechniques(b.techniques);
    if (!techniques) return fail(c, 400, 'techniques');
    let llm: LLMProvider | undefined;
    if (b.llm || b.explore) {
      llm = provider('discover');
      if (!llm) return fail(c, 422, 'no LLM is configured (set an API key)');
    }
    discovering = true;
    const task: DiscoverTask = { id: randomBytes(9).toString('base64url'), state: 'running', current: '', flow: '', controller: new AbortController() };
    const run = async () => {
      const r = await discover({
        url: b.url!.trim(),
        maxPages: Math.min(Math.max(Math.trunc(Number(b.maxPages)) || 20, 1), 50),
        depth: Math.min(Math.max(Math.trunc(Number(b.depth)) || 3, 0), 5),
        ...(b.name?.trim() ? { suiteName: b.name.trim() } : {}),
        ...(cleanBaseUrl(b.baseURL) ? { baseURL: cleanBaseUrl(b.baseURL)! } : {}),
        tags: cleanTags(b.tags),
        provider: llm,
        ...(b.menus === true ? { menus: true } : {}),
        ...(techniques.length ? { techniques } : {}),
        ...(cleanInstructions(b.instructions) ? { instructions: cleanInstructions(b.instructions) } : {}),
        ...(b.explore ? { explore: { signal: task.controller.signal, ...(typeof b.flows === 'number' ? { maxFlows: b.flows } : {}) } } : {}),
        ...(b.login ? { login: { ...(userVar ? { userVar } : {}), ...(passwordVar ? { passwordVar } : {}) } } : {}),
        ...(testsPerPage !== undefined ? { testsPerPage } : {}),
        log: (m) => {
          task.current = m.trim();
          if (m.startsWith('Exploring flow')) task.flow = m;
        },
      });
      return { yaml: r.yaml, suiteName: r.suiteName, pages: r.pages.length, tests: r.tests, llmTests: r.llmTests, warnings: r.warnings };
    };
    if (b.background) {
      discoverTask = task;
      void run()
        .then(
          (result) => Object.assign(task, { state: 'done', result }),
          (e: Error) => Object.assign(task, { state: 'error', error: e.message }),
        )
        .finally(() => { discovering = false; });
      return c.json({ id: task.id }, 202);
    }
    try {
      return c.json(await run());
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    } finally {
      discovering = false;
    }
  });

  app.get('/api/discover/status', (c) => {
    if (!discoverTask || discoverTask.id !== c.req.query('id')) return fail(c, 404, 'not found');
    const { state, current, flow, result, error } = discoverTask;
    return c.json({ state, current, flow, result, error });
  });

  // Stops the exploration after the current action; what was verified so far becomes the draft.
  app.post('/api/discover/stop', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { id?: string };
    if (!discoverTask || discoverTask.id !== b.id) return fail(c, 404, 'not found');
    discoverTask.controller.abort();
    return c.json({ stopping: true });
  });

  // Saves a draft made by Discover or from an API description: it must be a valid suite and never replaces a file.
  const saveDraft = async (c: Context) => {
    const b = (await c.req.json().catch(() => ({}))) as { yaml?: string; file?: string };
    if (typeof b.yaml !== 'string' || b.yaml.length > 2_000_000) return fail(c, 400, 'yaml');
    try {
      parseSuite(b.yaml, 'discovered.yaml');
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
    const target = newTarget(c, b.file || 'discovered');
    if (target instanceof Response) return target;
    mkdirSync(dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, b.yaml, 'utf8');
    return c.json({ saved: true, file: target.rel });
  };
  app.post('/api/discover/save', saveDraft);

  // ---- From an API description (OpenAPI / Swagger): no LLM, so the draft is made again on every change in the dialog ----
  app.post('/api/openapi/fetch', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { url?: unknown };
    if (typeof b.url !== 'string' || !/^https?:\/\/\S+$/i.test(b.url.trim())) return fail(c, 400, 'url');
    try {
      return c.json(await readOpenApiSource(b.url.trim()));
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
  });

  app.post('/api/openapi/preview', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { text?: unknown; source?: unknown; documentURL?: unknown; name?: unknown; baseURL?: unknown; tags?: unknown; only?: unknown; includeWrites?: unknown };
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_OPENAPI_CHARS) return fail(c, 400, 'openapiText');
    if (String(b.baseURL ?? '').trim() && !cleanBaseUrl(b.baseURL)) return fail(c, 400, 'baseURL');
    const only = Array.isArray(b.only) ? b.only.filter((x): x is string => typeof x === 'string') : undefined;
    const none = only?.length === 0; // nothing ticked: list the operations, draft nothing (an empty "only" would mean all)
    try {
      const r = fromOpenApi({
        text: b.text,
        ...(typeof b.source === 'string' && b.source.trim() ? { source: b.source.trim() } : {}),
        ...(typeof b.documentURL === 'string' && /^https?:\/\/\S+$/i.test(b.documentURL) ? { documentURL: b.documentURL } : {}),
        ...(typeof b.name === 'string' && b.name.trim() ? { suiteName: b.name.trim() } : {}),
        ...(cleanBaseUrl(b.baseURL) ? { baseURL: cleanBaseUrl(b.baseURL)! } : {}),
        tags: cleanTags(b.tags),
        ...(only && !none ? { only } : {}),
        includeWrites: b.includeWrites === true && !none,
      });
      return c.json(none ? { ...r, yaml: '', tests: 0, env: [] } : r);
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
  });
  app.post('/api/openapi/save', saveDraft);

  // ---- From a specification document: split (no LLM), then generate in the background so the browser can follow and cancel ----
  interface SpecTask {
    id: string;
    state: 'running' | 'done' | 'error';
    done: number;
    total: number;
    current: string;
    controller: AbortController;
    result?: FromSpecResult;
    error?: string;
  }
  let specTask: SpecTask | undefined;
  type SpecBody = { text?: unknown; source?: unknown; name?: unknown; baseURL?: unknown; tags?: unknown; only?: unknown; testsPerRequirement?: unknown; techniques?: unknown; instructions?: unknown };
  const readSpec = async (c: Context) => {
    const b = (await c.req.json().catch(() => ({}))) as SpecBody;
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_SPEC_CHARS) return fail(c, 400, 'specText');
    return { b, text: b.text };
  };

  // The text of an uploaded document, shown in the dialog so the user can check (and fix) what was extracted.
  app.post('/api/spec/read', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { filename?: string; content?: string };
    const name = basename(String(b.filename ?? ''));
    if (!/\.(md|markdown|txt|docx|pdf)$/i.test(name) || typeof b.content !== 'string' || b.content.length > (MAX_SPEC_FILE_BYTES * 4) / 3 + 4) return fail(c, 400, 'file');
    try {
      return c.json(await readSpecDocument(Buffer.from(b.content, 'base64'), name));
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
  });

  app.post('/api/spec/parse', async (c) => {
    const input = await readSpec(c);
    if (input instanceof Response) return input;
    try {
      const doc = splitSpec(input.text);
      return c.json({ title: doc.title ?? '', warnings: doc.warnings, limit: MAX_SPEC_REQUIREMENTS, requirements: doc.requirements.map((r) => ({ id: r.id, title: r.title, path: r.path, line: r.line })) });
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
  });

  app.post('/api/spec/generate', async (c) => {
    const input = await readSpec(c);
    if (input instanceof Response) return input;
    const { b, text } = input;
    if (String(b.baseURL ?? '').trim() && !cleanBaseUrl(b.baseURL)) return fail(c, 400, 'baseURL');
    const per = typeof b.testsPerRequirement === 'number' || b.testsPerRequirement === 'auto' ? parseTestsPerPage(b.testsPerRequirement) : undefined;
    if (b.testsPerRequirement !== undefined && per === undefined) return fail(c, 400, 'testsPerRequirement');
    const techniques = b.techniques === undefined ? [] : parseTechniques(b.techniques);
    if (!techniques) return fail(c, 400, 'techniques');
    if (specTask?.state === 'running') return fail(c, 409, 'busy');
    const llm = provider('from-spec');
    if (!llm) return fail(c, 422, 'no-llm');
    const task: SpecTask = { id: randomBytes(9).toString('base64url'), state: 'running', done: 0, total: 0, current: '', controller: new AbortController() };
    specTask = task;
    const only = Array.isArray(b.only) ? b.only.filter((x): x is string => typeof x === 'string') : undefined;
    void fromSpec({
      text,
      provider: llm,
      ...(typeof b.source === 'string' && b.source.trim() ? { source: basename(b.source.trim()) } : {}),
      ...(typeof b.name === 'string' && b.name.trim() ? { suiteName: b.name.trim() } : {}),
      ...(cleanBaseUrl(b.baseURL) ? { baseURL: cleanBaseUrl(b.baseURL)! } : {}),
      tags: cleanTags(b.tags),
      ...(only ? { only } : {}),
      ...(per !== undefined ? { testsPerRequirement: per } : {}),
      ...(techniques.length ? { techniques } : {}),
      ...(cleanInstructions(b.instructions) ? { instructions: cleanInstructions(b.instructions) } : {}),
      signal: task.controller.signal,
      onProgress: (done, total, next) => Object.assign(task, { done, total, current: next ? `${next.id} ${next.title}` : '' }),
    }).then(
      (result) => Object.assign(task, { state: 'done', result }),
      (e: Error) => Object.assign(task, { state: 'error', error: e.message }),
    );
    return c.json({ id: task.id }, 202);
  });

  app.get('/api/spec/status', (c) => {
    if (!specTask || specTask.id !== c.req.query('id')) return fail(c, 404, 'not found');
    const { state, done, total, current, result, error } = specTask;
    return c.json({ state, done, total, current, result, error });
  });

  app.post('/api/spec/cancel', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { id?: string };
    if (!specTask || specTask.id !== b.id) return fail(c, 404, 'not found');
    specTask.controller.abort();
    specTask = undefined; // a new run may start at once; the call in flight is thrown away
    return c.json({ cancelled: true });
  });

  // Saving applies the name, address and tags of the dialog, so changing them never means paying for a new generation.
  app.post('/api/spec/save', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { yaml?: string; file?: string; name?: string; baseURL?: string; tags?: unknown };
    if (typeof b.yaml !== 'string' || b.yaml.length > 2_000_000) return fail(c, 400, 'yaml');
    if (String(b.baseURL ?? '').trim() && !cleanBaseUrl(b.baseURL)) return fail(c, 400, 'baseURL');
    let yaml: string;
    try {
      yaml = retargetSpecSuite(b.yaml, { ...(b.name ? { suiteName: b.name } : {}), ...(cleanBaseUrl(b.baseURL) ? { baseURL: cleanBaseUrl(b.baseURL)! } : {}), tags: cleanTags(b.tags) });
      parseSuite(yaml, 'from-spec.yaml');
    } catch (e) {
      return fail(c, 422, (e as Error).message);
    }
    const target = newTarget(c, b.file || 'from-spec');
    if (target instanceof Response) return target;
    mkdirSync(dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, yaml, 'utf8');
    return c.json({ saved: true, file: target.rel });
  });

  // ---- Jobs: run, compile, heal ----
  const busy = (c: Context) => fail(c, 409, 'busy', { job: jobs.running?.id });

  app.post('/api/run', async (c) => {
    if (jobs.running) return busy(c);
    const b = (await c.req.json().catch(() => ({}))) as { suite?: string; suites?: string[]; tag?: string; project?: string; grep?: string; headed?: boolean; sequential?: boolean; workers?: number; trace?: boolean; video?: boolean };
    const config = cfg();
    const args: string[] = [];
    const chosen: string[] = [];
    for (const name of Array.isArray(b.suites) ? b.suites : b.suite ? [b.suite] : []) {
      const f = suiteFile(name);
      if (!f) return fail(c, 400, 'suite');
      chosen.push(f);
      const spec = `${config.outDir}/${suiteBaseName(f)}.spec.ts`;
      if (!existsSync(join(cwd, spec))) return fail(c, 400, 'notCompiled');
      args.push(spec);
    }
    if (b.tag) args.push('--grep', `@${b.tag.replace(/^@/, '')}`);
    else if (b.grep) args.push('--grep', b.grep);
    if (b.project) {
      if (!/^[\w .-]+$/.test(b.project)) return fail(c, 400, 'project');
      const available = configProjects();
      if (b.project === 'all') {
        // Every project declared in the config: Playwright runs them all when no --project is given.
        if (available.length === 0) return fail(c, 400, 'noProject', { project: 'all', available });
      } else {
        if (!available.includes(b.project)) return fail(c, 400, 'noProject', { project: b.project, available });
        args.push('--project', b.project);
      }
    }
    if (b.headed) args.push('--headed');
    if (b.sequential) args.push('--workers=1'); // one test at a time: with all browsers they run one after the other
    else if (typeof b.workers === 'number' && Number.isInteger(b.workers) && b.workers >= 1 && b.workers <= 32) args.push(`--workers=${b.workers}`);
    if (b.trace) args.push('--trace=retain-on-failure'); // keeps the trace of every failed test, even when there are no retries
    const title = ['playwright test', ...args].join(' ');
    const job = jobs.start('run', title, async (out, j) => {
      const down = await checkAppsForRun(cwd, args);
      if (down) {
        out(down + '\n');
        return 'error';
      }
      const run = startPlaywrightTest(cwd, args, opts.reporterPath, out, b.video ? { Q_ACE_VIDEO: 'on' } : {});
      if ('error' in run) {
        out(run.error + '\n');
        return 'error';
      }
      j.cancel = () => {
        j.status = 'cancelled';
        run.child.kill();
      };
      const code = await run.done;
      // Tests without generated code are unknown to Playwright: name them, or they would go unnoticed.
      try {
        const missing = await missingCode(cwd, config, chosen.length ? chosen : undefined);
        if (missing.length) out(`\n${missingCodeMessage(missing)}\n`);
      } catch (e) {
        out(`q-ace: could not check for tests without generated code: ${(e as Error).message}\n`);
      }
      return code === 0 ? 'passed' : 'failed';
    });
    return c.json({ id: job.id });
  });

  app.post('/api/compile', async (c) => {
    if (jobs.running) return busy(c);
    const b = (await c.req.json().catch(() => ({}))) as { suite?: string; force?: boolean; overwrite?: boolean };
    const config = cfg();
    const f = b.suite ? suiteFile(b.suite) : undefined;
    if (b.suite && !f) return fail(c, 400, 'suite');
    if (!b.overwrite) {
      const edited = await editedGenerated(cwd, config, f);
      if (edited.length > 0) return fail(c, 409, 'edited', { files: edited });
    }
    if (jobs.running) return busy(c); // checked again: another job may have started while the files were read
    const job = jobs.start('compile', `q-ace compile${f ? ` ${b.suite}` : ''}${b.force ? ' --force' : ''}`, async (out) => {
      const llm = provider('compile');
      if (!llm) out('No LLM is configured (set an API key in .env): only steps already in the lock file can be used.\n');
      const report = await compileProject({
        cwd,
        config,
        provider: llm,
        ...(f ? { paths: [relative(cwd, f)] } : {}),
        ...(b.force ? { force: true } : {}),
        log: (m) => out(m + '\n'),
      });
      for (const s of report.suites) for (const t of s.tests) out(`${t.status.padEnd(9)} ${t.id}${t.message ? `  ${t.message}` : ''}\n`);
      return report.failed > 0 ? 'failed' : 'passed';
    });
    return c.json({ id: job.id });
  });

  /** Tests that failed in the newest recorded run, one entry per test (not per browser): what the heal page offers to heal. */
  app.get('/api/heal/candidates', (c) => {
    const failed = withStore(
      (st) => {
        const run = st.runs(1)[0];
        return run ? st.resultsOf([run.id]).filter((r) => r.status === 'failed' || r.status === 'timedOut') : [];
      },
      [],
    );
    const seen = new Set<string>();
    const tests = [];
    for (const r of failed) {
      const key = (r.file ?? '') + '\n' + r.testId;
      if (seen.has(key) || !r.file) continue;
      seen.add(key);
      tests.push({ file: r.file, testId: r.testId, key: r.testKey, kind: r.errorKind ?? 'unknown', message: (r.errorMessage ?? '').split(/\r?\n/)[0]!.slice(0, 160) });
    }
    return c.json({ tests });
  });

  app.post('/api/heal/run', async (c) => {
    if (jobs.running) return busy(c);
    const b = (await c.req.json().catch(() => ({}))) as { scope?: 'failed' | 'selected' | 'all'; tests?: Array<{ file: string; testId: string }>; project?: string };
    const scope = b.scope ?? 'failed';
    const args: string[] = [];
    if (scope === 'selected') {
      const picked = (b.tests ?? []).filter((x) => typeof x?.file === 'string' && typeof x?.testId === 'string');
      if (picked.length === 0) return fail(c, 400, 'noTests');
      // Playwright takes file names as regular expressions: the recorded path is absolute with backslashes, so only the escaped file name is passed.
      for (const file of new Set(picked.map((x) => basename(x.file.replace(/\\/g, '/'))))) {
        if (!/^[\w .-]+\.spec\.ts$/.test(file)) return fail(c, 400, 'file');
        args.push(file.replace(/\./g, '\\.'));
      }
      args.push('--grep', idGrepPattern(picked.map((x) => x.testId)));
    } else if (scope === 'failed') args.push('--last-failed');
    if (b.project) {
      if (!/^[\w .-]+$/.test(b.project) || !configProjects().includes(b.project)) return fail(c, 400, 'noProject', { project: b.project, available: configProjects() });
      args.push('--project', b.project);
    }
    const config = cfg();
    const job = jobs.start('heal', `q-ace heal (suggest, ${scope})`, async (out) => {
      if (scope === 'failed') {
        // Playwright's own record of the last run: with nothing failed it would run everything, which is not what "failed tests" means.
        const lastRun = join(cwd, 'test-results', '.last-run.json');
        let failedBefore = -1;
        try {
          failedBefore = (JSON.parse(readFileSync(lastRun, 'utf8')) as { failedTests?: unknown[] }).failedTests?.length ?? 0;
        } catch {
          /* no earlier run */
        }
        if (failedBefore <= 0) {
          out(failedBefore === 0 ? 'The last run had no failed tests: nothing to heal. (To check everything, choose "All tests".)\n' : 'There is no earlier run yet. Run the tests first, or choose "All tests".\n');
          return 'passed';
        }
        out(`Step 1 of 2: running again the ${failedBefore} test(s) that failed last time...\n`);
      } else out(scope === 'all' ? 'Step 1 of 2: running all the tests (this can take a while)...\n' : 'Step 1 of 2: running the chosen tests...\n');
      const r = await runAndCollectFailures(cwd, args, { reporters: 'list,json', onOutput: (text) => out(text) });
      if (r.error) {
        out(r.error + '\n');
        return 'error';
      }
      const llm = provider('heal');
      let findings: HealFinding[] = [];
      if (r.failures.length > 0) {
        out(`\nStep 2 of 2: looking into ${r.failures.length} failure(s). Each one opens the page in a browser, so this takes a little while per test.\n`);
        const browser = await openBrowser();
        try {
          findings = await healAll({ cwd, config, browser, provider: llm, failures: r.failures, mode: 'suggest', log: (m) => out(m + '\n') });
        } finally {
          await browser.close();
        }
      } else out(r.passed ? '\nAll these tests pass now: nothing to heal.\n' : '\nNo failures could be read.\n');
      const { writeHealReport } = await import('@q-ace-dev/core');
      writeHealReport(cwd, { createdAt: new Date().toISOString(), mode: 'suggest', findings });
      out(`Done: ${findings.length} finding(s).\n`);
      return 'passed'; // the heal run itself finished; failing tests are what it reports
    });
    return c.json({ id: job.id });
  });

  app.get('/api/jobs', (c) => c.json({ jobs: jobs.list(), running: jobs.running?.id ?? null }));

  app.post('/api/jobs/:id/cancel', (c) => {
    const j = jobs.get(c.req.param('id'));
    if (!j) return fail(c, 404, 'not found');
    j.cancel?.();
    return c.json({ ok: true });
  });

  app.get('/api/jobs/:id/events', (c) => {
    const job = jobs.get(c.req.param('id'));
    if (!job) return fail(c, 404, 'not found');
    return streamSSE(c, async (stream) => {
      let wake: (() => void) | undefined;
      const queue = [...job.events];
      const listener = (e: (typeof job.events)[number]) => {
        queue.push(e);
        wake?.();
      };
      job.listeners.add(listener);
      stream.onAbort(() => {
        job.listeners.delete(listener);
      });
      try {
        for (;;) {
          while (queue.length > 0) {
            const e = queue.shift()!;
            await stream.writeSSE({ event: e.type, data: JSON.stringify(e.data) });
            if (e.type === 'status' && e.data !== 'running') return;
          }
          if (job.status !== 'running' && queue.length === 0) return;
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, 15000);
          });
          if (queue.length === 0) await stream.writeSSE({ event: 'ping', data: '1' });
        }
      } finally {
        job.listeners.delete(listener);
      }
    });
  });

  // ---- Healing proposals ----
  const healFile = join(cwd, HEAL_DIR, 'latest.json');
  const readHeal = (): HealReport | undefined => {
    try {
      return JSON.parse(readFileSync(healFile, 'utf8')) as HealReport;
    } catch {
      return undefined;
    }
  };
  // The report of the last heal run plus the suggestions found during test runs (in-run healing, .q-ace/heal/inrun.json).
  // In-run suggestions live only in inrun.json: they are never copied into latest.json, or they would show up twice.
  const mergedHeal = (base = readHeal(), inRun = inRunFindings(cwd, cfg())): HealReport | undefined => {
    if (!base && inRun.length === 0) return undefined;
    return { createdAt: new Date().toISOString(), mode: 'suggest', ...base, findings: [...(base?.findings ?? []), ...inRun] };
  };
  app.get('/api/heal', (c) => c.json({ report: mergedHeal() ?? null }));

  app.post('/api/heal/decide', async (c) => {
    if (jobs.running) return busy(c);
    const b = (await c.req.json().catch(() => ({}))) as { items?: Array<{ testId: string; stepIndex?: number }>; decision?: string; overwrite?: boolean };
    const base = readHeal();
    const report = mergedHeal(base);
    if (!report || !Array.isArray(b.items) || (b.decision !== 'approve' && b.decision !== 'reject')) return fail(c, 400, 'bad request');
    const picked = report.findings.filter((f) => b.items!.some((i) => i.testId === f.testId && i.stepIndex === f.stepIndex) && !f.applied);
    if (b.decision === 'approve') {
      const withPatch = picked.filter((f) => f.patch);
      if (!b.overwrite) {
        const edited = new Set<string>();
        for (const s of new Set(withPatch.flatMap((f) => f.suite ?? []))) for (const p of await editedGenerated(cwd, cfg(), join(cwd, s))) edited.add(p);
        if (edited.size > 0) return fail(c, 409, 'edited', { files: [...edited] });
      }
      await applyPatches(cwd, cfg(), withPatch);
      for (const f of withPatch) delete f.rejected;
    } else for (const f of picked) f.rejected = true;
    // Applied in-run suggestions are forgotten and rejected ones marked, exactly as `q-ace heal --apply` does.
    resolveInRun(cwd, picked.filter((f) => f.inRun));
    if (base) writeFileSync(healFile, JSON.stringify(base, null, 2) + '\n'); // base.findings are the very objects changed above
    const next = mergedHeal() ?? report;
    mkdirSync(join(cwd, HEAL_DIR), { recursive: true });
    writeFileSync(join(cwd, HEAL_DIR, 'latest.html'), renderHealHtml(next));
    return c.json({ report: next });
  });

  // ---- History, flaky, insights, usage ----
  const withStore = <T>(fn: (s: ReturnType<typeof openHistory>) => T, empty: T): T => {
    const file = historyPath(cwd, cfg().history?.path);
    if (!existsSync(file)) return empty;
    const store = openHistory(file);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };

  // Each run carries what was kept of it (HTML report, traces), see core/artifacts.ts.
  app.get('/api/history', (c) =>
    c.json({
      runs: withStore((s) => s.runs(60), []).map((r) => {
        const kept = readRunArtifacts(cwd, r.id, r.startedAt);
        return { ...r, report: kept?.report ?? false, traces: kept?.traces.map((t) => ({ testKey: t.testKey, project: t.project })) ?? [] };
      }),
    }),
  );

  app.get('/api/history/stats', (c) => {
    const limit = Math.min(500, Math.max(1, Math.floor(Number(c.req.query('runs'))) || 30));
    return c.json(withStore((s) => buildHistoryStats(s.runs(limit), s.results(limit)), buildHistoryStats([], [])));
  });

  app.get('/api/history/run', (c) => {
    const id = Number(c.req.query('id'));
    if (!Number.isInteger(id)) return fail(c, 400, 'id');
    const results = withStore((s) => s.resultsOf([id]), []);
    return c.json({ results: results.map((r) => ({ ...r, errorMessage: r.errorMessage?.slice(0, 1200) })) });
  });

  app.get('/api/flaky', (c) =>
    c.json(
      withStore(
        (s) => {
          const rows = s.results(20);
          const grades = gradeTests(rows);
          return { flaky: detectFlaky(rows), grades: Object.fromEntries(grades) };
        },
        { flaky: [], grades: {} },
      ),
    ),
  );

  const lang = (c: Context) => (c.req.query('lang') === 'he' ? 'he' : 'en');
  app.get('/api/insights', async (c) => c.json(await analyze({ cwd, config: cfg(), lang: lang(c), runs: Math.max(1, Number(c.req.query('runs')) || 1) })));
  app.post('/api/insights/llm', async (c) => {
    const llm = provider('analyze');
    if (!llm) return fail(c, 409, 'no-llm');
    try {
      return c.json(await analyze({ cwd, config: cfg(), lang: lang(c), runs: Math.max(1, Number(c.req.query('runs')) || 1), provider: llm }));
    } catch (e) {
      return fail(c, 500, (e as Error).message);
    }
  });

  app.get('/api/usage', (c) => {
    const time = (name: string) => {
      const v = Date.parse(c.req.query(name) ?? '');
      return Number.isNaN(v) ? undefined : v;
    };
    const from = time('from');
    const to = time('to');
    return c.json(usageSummary(cwd, cfg(), { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }));
  });
  app.delete('/api/usage', (c) => {
    resetUsage(cwd);
    return c.json({ reset: true });
  });

  // ---- Reports and traces ----
  const traces = (): string[] => {
    const root = join(cwd, 'test-results');
    const out: string[] = [];
    const visit = (dir: string, depth: number) => {
      if (depth > 3 || !existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) visit(p, depth + 1);
        else if (e.name === 'trace.zip') out.push(relative(cwd, p).split(sep).join('/'));
      }
    };
    visit(root, 0);
    return out.sort();
  };
  app.get('/api/traces', (c) => c.json({ traces: traces() }));
  /** What was kept of one run in the history. */
  const keptRun = (id: number) => {
    const run = withStore((s) => s.runs(500), []).find((r) => r.id === id);
    return run ? readRunArtifacts(cwd, run.id, run.startedAt) : undefined;
  };
  /** A trace is named by its path under test-results (latest run) or by run id and position (history). */
  app.post('/api/trace', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { path?: string; run?: number; index?: number };
    let abs: string | undefined;
    if (b.run !== undefined) {
      const trace = keptRun(Number(b.run))?.traces[Number(b.index)];
      if (trace) abs = inside(runArtifactsDir(cwd, Number(b.run)), trace.file);
      if (abs && !existsSync(abs)) abs = undefined;
    } else {
      abs = b.path ? inside(cwd, b.path) : undefined;
      if (abs && !traces().includes(relative(cwd, abs).split(sep).join('/'))) abs = undefined;
    }
    if (!abs) return fail(c, 404, 'not found');
    let cli: string;
    try {
      cli = createRequire(join(cwd, 'noop.js')).resolve('@playwright/test/cli');
    } catch {
      return fail(c, 500, 'Cannot find @playwright/test');
    }
    spawn(process.execPath, [cli, 'show-trace', abs], { cwd, detached: true, stdio: 'ignore' }).unref();
    return c.json({ ok: true });
  });

  // ---- Static files: the Playwright HTML report and the client ----
  const sendFile = (c: Context, root: string, rel: string) => {
    const abs = inside(root, rel);
    if (!abs || !existsSync(abs) || !statSync(abs).isFile()) return c.text('Not found', 404);
    return c.body(readFileSync(abs), 200, { 'content-type': MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  };
  app.get('/report/*', (c) => {
    const rel = decodeURIComponent(c.req.path.replace(/^\/report\/?/, '')) || 'index.html';
    return sendFile(c, join(cwd, 'playwright-report'), rel);
  });
  app.get('/run-report/:id/*', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || !keptRun(id)?.report) return c.text('Not found', 404);
    const rel = decodeURIComponent(c.req.path.replace(/^\/run-report\/\d+\/?/, '')) || 'index.html';
    return sendFile(c, join(runArtifactsDir(cwd, id), 'report'), rel);
  });
  app.get('/heal-report', (c) => sendFile(c, join(cwd, HEAL_DIR), 'latest.html'));
  app.get('/*', (c) => {
    const rel = decodeURIComponent(c.req.path.replace(/^\/+/, '')) || 'index.html';
    return sendFile(c, publicDir, rel);
  });

  return { app, token, jobs };
}

export interface RunningUi {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

/** A --grep pattern matching the tests with these ids (generated test titles start with the id). */
const idGrepPattern = (ids: string[]) => '\\b(' + ids.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b';

/** Starts the UI on 127.0.0.1. Port 0 picks a free port. */
export async function startUi(opts: UiOptions & { port?: number }): Promise<RunningUi> {
  const { app, token, jobs } = createApp(opts);
  return new Promise((resolveStart, reject) => {
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: opts.port ?? 4173 }, (info) => {
      resolveStart({
        url: `http://127.0.0.1:${info.port}/?token=${token}`,
        port: info.port,
        token,
        close: () =>
          new Promise<void>((done) => {
            jobs.running?.cancel?.();
            server.close(() => done());
            (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
          }),
      });
    });
    void server.on('error', reject);
  });
}
