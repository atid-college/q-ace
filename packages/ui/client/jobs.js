// Client-side state of the job (run / compile / heal) that is running or ran last. Views subscribe to it.
import { api, followJob } from './api.js';
import { confirmDialog, toast } from './ui.js';
import { t } from './i18n.js';

export const state = { id: null, kind: null, title: '', status: 'idle', output: '' };
const listeners = new Set();
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
let stop;

/** A Playwright --grep pattern that matches exactly the tests with these ids (generated test titles start with the id). */
export const idGrep = (ids) => '\\b(' + ids.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b';

export const onJobChange = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const emit = (what) => listeners.forEach((fn) => fn(what));

function follow(id, kind, title) {
  stop?.();
  Object.assign(state, { id, kind, title, status: 'running', output: '' });
  emit('start');
  stop = followJob(id, {
    onOutput: (text) => {
      // Playwright colors its messages with ANSI escape codes; the page shows plain text. Stripping the joined text also fixes a code split between two chunks.
      state.output = (state.output + text).replace(ANSI, '');
      if (state.output.length > 400000) state.output = state.output.slice(-300000);
      emit('output');
    },
    onStatus: (status) => {
      state.status = status;
      emit('status');
      if (status !== 'running') {
        // A test run says how it went ("146 passed, 61 failed"), read from Playwright's closing lines.
        const count = (word) => Number([...state.output.matchAll(new RegExp('(\\d+) ' + word + '\\b', 'g'))].pop()?.[1] ?? 0);
        const parts = kind === 'run' ? [['passed', count('passed')], ['failed', count('failed')], ['flaky', count('flaky')]].filter(([, n]) => n > 0).map(([w, n]) => t('job.count.' + w, { n })) : [];
        toast(t('job.' + status, { title }) + (parts.length ? ' (' + parts.join(', ') + ')' : ''), status === 'passed' ? 'ok' : 'error', 9000);
      }
    },
  });
}

/** Asks before hand-edited generated files are overwritten (Cancel has the focus). */
export const confirmOverwrite = (files) =>
  confirmDialog({ title: t('code.overwriteTitle'), message: t('code.overwriteMsg', { files: files.join(', ') }), confirmText: t('code.overwrite'), danger: true });

/** POSTs a request that may overwrite hand edits; asks and repeats it with `overwrite`. Resolves null when the user says no. */
export async function postOverwriting(path, body) {
  try {
    return await api(path, { method: 'POST', body: body ?? {} });
  } catch (e) {
    if (e.body?.error !== 'edited') throw e;
    if (!(await confirmOverwrite(e.body.files))) return null;
    return api(path, { method: 'POST', body: { ...body, overwrite: true } });
  }
}

/** Starts a job on the server (POST path) and follows it. Returns false when another job is already running. */
export async function startJob(path, body, kind, title) {
  try {
    const r = await postOverwriting(path, body);
    if (!r) return false;
    follow(r.id, kind, title);
    return true;
  } catch (e) {
    if (e.status === 409) toast(t('job.busy'), 'error');
    else if (e.body?.error === 'notCompiled') toast(t('api.error.notCompiled'), 'error');
    else if (e.body?.error === 'noProject') toast(t('job.noProject', { project: e.body.project }), 'error');
    else toast(e.message, 'error');
    return false;
  }
}

export async function cancelJob() {
  if (state.id) await api('/api/jobs/' + state.id + '/cancel', { method: 'POST' }).catch(() => undefined);
}

/** On page load: attach to a job that is still running (for example after a reload). */
export async function reattach() {
  const { jobs, running } = await api('/api/jobs').catch(() => ({ jobs: [], running: null }));
  const job = jobs.find((j) => j.id === running);
  if (job) follow(job.id, job.kind, job.title);
}
