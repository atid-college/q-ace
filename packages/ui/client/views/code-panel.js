// The "Playwright code" tab of a suite: view the generated files, edit one, restore it.
import { api } from '../api.js';
import { clear, h, put } from '../dom.js';
import { createEditor } from '../editor.js';
import { t } from '../i18n.js';
import { badge, btnGhost, btnPrimary, confirmDialog, toast } from '../ui.js';

// Unsaved code edits are kept like YAML drafts, with the text they started from: if the file changes, the draft is dropped.
const KEY = 'q-ace.codedraft:';
const getDraft = (path) => {
  try {
    return JSON.parse(localStorage.getItem(KEY + path));
  } catch {
    return null;
  }
};
const dropDraft = (path) => localStorage.removeItem(KEY + path);

/** `onState({edited, files})` reports how many files were edited by hand; `onCompile()` compiles the suite. */
export function codePanel(suite, { onCompile, onState }) {
  const el = h('div', { class: 'flex flex-1 flex-col gap-3' });
  let files = [];
  let pending = false;
  let current = '';
  let editing = false;
  let editor = null;
  let scroller = null;
  let check = null;

  const file = () => files.find((f) => f.path === current);
  const unsaved = () => Boolean(editing && file() && editor && editor.text !== file().content);
  const hasDraft = () => files.some((f) => getDraft(f.path));

  const load = async () => {
    const r = await api('/api/code?file=' + encodeURIComponent(suite));
    files = r.files;
    pending = r.pending;
    for (const f of files) {
      const d = getDraft(f.path);
      if (d && d.base !== f.content) {
        dropDraft(f.path);
        toast(t('code.draftDropped', { file: f.path }), 'info');
      }
    }
    if (!file()) current = files[0]?.path ?? '';
    editing = Boolean(current && getDraft(current));
    onState({ edited: files.filter((f) => f.edited).length, files: files.length });
    draw();
  };

  const save = async () => {
    const f = file();
    if (!f || !editor || !editing) return true;
    const content = editor.text;
    if (content === f.content) {
      editing = false;
      dropDraft(f.path);
      draw();
      return true;
    }
    try {
      const r = await api('/api/code', { method: 'PUT', body: { file: suite, path: f.path, content, base: f.content } });
      dropDraft(f.path);
      check = r.check;
      editing = false;
      toast(t('code.saved'));
      await load();
      return true;
    } catch (e) {
      toast(e.body?.error === 'changed' ? t('code.changed') : e.message, 'error');
      return false;
    }
  };

  const cancel = async () => {
    if (unsaved() && !(await confirmDialog({ title: t('code.discardTitle'), message: t('code.discardMsg'), confirmText: t('code.discard'), danger: true }))) return;
    dropDraft(current);
    editing = false;
    draw();
  };

  const restore = async () => {
    const f = file();
    if (!(await confirmDialog({ title: t('code.restoreTitle'), message: t('code.restoreMsg', { file: f.path }), confirmText: t('code.restore'), danger: true }))) return;
    try {
      await api('/api/code/restore', { method: 'POST', body: { file: suite, path: f.path } });
      dropDraft(f.path);
      check = null;
      toast(t('code.restored'));
      await load();
    } catch (e) {
      toast(e.body?.error === 'pending' ? t('code.restorePending') : e.message, 'error');
    }
  };

  const copy = () => navigator.clipboard.writeText(editor.text).then(() => toast(t('code.copied')), () => toast(t('code.copyFailed'), 'error'));

  const draw = () => {
    const top = scroller?.dataset.path === current ? scroller.scrollTop : 0;
    editor?.destroy();
    editor = null;
    scroller = null;
    clear(el);
    const f = file();
    if (!f) {
      el.append(h('div', { class: 'rounded-xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-600' }, h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('code.none')), h('button', { class: btnPrimary, onClick: onCompile }, t('suites.compile'))));
      return;
    }
    const tabs = h(
      'div',
      { class: 'flex flex-wrap gap-1', role: 'tablist', 'aria-label': t('code.files') },
      files.map((x) =>
        h(
          'button',
          {
            role: 'tab',
            'aria-selected': x.path === current ? 'true' : 'false',
            class: 'flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs ' + (x.path === current ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15' : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-700'),
            title: x.path,
            onClick: () => {
              if (x.path === current) return;
              check = null;
              current = x.path;
              editing = Boolean(getDraft(current));
              draw();
            },
          },
          h('span', { dir: 'ltr' }, x.path.replace(/^.*?(pages\/[^/]+$|[^/]+$)/, '$1')),
          x.edited ? h('span', { class: 'h-2 w-2 rounded-full bg-amber-500', title: t('code.edited'), 'aria-label': t('code.edited') }) : null,
          getDraft(x.path) ? h('span', { class: 'text-amber-600 dark:text-amber-400', title: t('suites.draft') }, '*') : null,
        ),
      ),
    );
    const actions = h(
      'div',
      { class: 'flex flex-wrap items-center gap-2' },
      h('span', { class: 'me-auto flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400' }, badge(editing ? t('code.editing') : t('code.readOnly'), editing ? 'blue' : 'slate'), f.edited ? badge(t('code.edited'), 'amber') : null),
      editing
        ? [h('button', { class: btnPrimary, onClick: save }, t('common.save')), h('button', { class: btnGhost, onClick: cancel }, t('common.cancel'))]
        : h('button', { class: btnGhost, onClick: () => { editing = true; check = null; draw(); editor.focus(); } }, t('code.edit')),
      h('button', { class: btnGhost, onClick: copy }, t('code.copy')),
      f.edited && !editing ? h('button', { class: btnGhost, onClick: restore }, t('code.restore')) : null,
    );
    const note = (text) => h('p', { class: 'rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200' }, text);
    const host = h('div', { class: 'h-[calc(100vh-21.5rem)] min-h-[32rem] overflow-auto rounded-md border ' + (editing ? 'border-indigo-400' : 'border-slate-300 bg-slate-50 dark:border-slate-600 dark:bg-slate-900/50'), dir: 'ltr', 'data-path': current });
    const checkBox = check
      ? check.ok
        ? h('p', { class: 'text-sm text-emerald-700 dark:text-emerald-400', role: 'status' }, t('code.checkOk'))
        : h('div', { class: 'text-sm text-red-700 dark:text-red-400', role: 'alert' }, h('p', { class: 'font-medium' }, t('code.checkFailed')), h('pre', { class: 'mt-1 max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' }, check.message))
      : null;
    put(el, tabs, actions, pending ? note(t('code.pending')) : null, editing || f.edited ? note(t('code.warning')) : null, host, checkBox);
    const draft = editing ? getDraft(f.path) : null;
    editor = createEditor(
      host,
      draft?.text ?? f.content,
      (text) => {
        if (text === f.content) dropDraft(f.path);
        else localStorage.setItem(KEY + f.path, JSON.stringify({ base: f.content, text }));
      },
      { language: 'ts', readOnly: !editing },
    );
    scroller = host;
    host.scrollTop = top;
    host.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        save();
      }
    });
  };

  return {
    el,
    load,
    save,
    hasDraft,
    discardDrafts: () => files.forEach((f) => dropDraft(f.path)),
    destroy: () => editor?.destroy(),
  };
}
