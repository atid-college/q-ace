import { api } from '../api.js';
import { clear, h, put } from '../dom.js';
import { t } from '../i18n.js';
import { badge, btnGhost, filePicker, inputCls } from '../ui.js';

const muted = 'text-xs text-slate-500 dark:text-slate-400';
const MAX_BYTES = 5_000_000;

/**
 * The "from an API description" part of the New suite dialog: load an OpenAPI / Swagger document (file or address), choose the
 * operations and review the YAML. No LLM is involved, so the draft is made again after every change.
 *
 * meta() gives the current name, address and tags; onDraft() is called when a draft appears or goes away; onTitle(text)
 * proposes a suite name; fail(message) shows an error in the dialog.
 */
export function openApiPanel({ meta, onDraft, onTitle, fail }) {
  let doc = null; // { text, source, documentURL }
  let result = null; // the last answer of the server
  let draft = null; // the same answer, while it has tests and nothing changed since
  const unchecked = new Set(); // operations the user took out
  const filter = { q: '', tag: '' };
  let timer;
  let seq = 0;
  let loading = 0;

  const picker = filePicker({ accept: '.json,.yaml,.yml', label: t('openapi.file') });
  const fileInput = picker.input;
  const urlInput = h('input', { class: inputCls + ' min-w-0 flex-1', placeholder: 'https://app.example.com/openapi.json', dir: 'ltr', autocomplete: 'off', 'aria-label': t('openapi.url') });
  const loadBtn = h('button', { class: btnGhost, type: 'button', onClick: () => loadURL() }, t('openapi.load'));
  const note = h('p', { class: 'mt-2 ' + muted, role: 'status' });
  const writesInput = h('input', { type: 'checkbox', onChange: () => { drawList(); refresh(0); } });
  const writesWarning = h('p', { class: 'ms-6 mt-1 hidden text-sm text-amber-700 dark:text-amber-400', role: 'status' }, t('openapi.writesWarning'));
  const search = h('input', { class: inputCls + ' w-48', type: 'search', placeholder: t('openapi.filter'), 'aria-label': t('openapi.filter'), onInput: () => { filter.q = search.value; drawList(); } });
  const tagSelect = h('select', { class: inputCls, onChange: () => { filter.tag = tagSelect.value; drawList(); } });
  const summary = h('p', { class: 'mt-2 text-sm font-medium', 'aria-live': 'polite' });
  const list = h('ul', { class: 'mt-1 max-h-52 overflow-auto rounded-md border border-slate-200 p-1 text-sm dark:border-slate-700' });
  const status = h('div', { class: 'mt-3 space-y-2 text-sm' });

  const writable = (op) => !op.skip && (!op.write || writesInput.checked);
  const chosen = () => (result?.operations ?? []).filter((op) => writable(op) && !unchecked.has(op.key)).map((op) => op.key);
  const shown = () => {
    const q = filter.q.trim().toLowerCase();
    return (result?.operations ?? []).filter((op) => (!filter.tag || op.tags.includes(filter.tag)) && (!q || [op.key, op.operationId ?? '', op.summary ?? ''].some((x) => x.toLowerCase().includes(q))));
  };
  const setShown = (on) => {
    for (const op of shown()) {
      if (on) unchecked.delete(op.key);
      else unchecked.add(op.key);
    }
    drawList();
    refresh(0);
  };

  const chooser = h(
    'div',
    { class: 'mt-3 hidden' },
    h('label', { class: 'flex items-center gap-2 text-sm' }, writesInput, t('openapi.writes')),
    writesWarning,
    h('div', { class: 'mt-3 flex flex-wrap items-center gap-2' }, search, tagSelect, h('button', { class: 'text-xs underline', type: 'button', onClick: () => setShown(true) }, t('openapi.all')), h('button', { class: 'text-xs underline', type: 'button', onClick: () => setShown(false) }, t('openapi.none'))),
    summary,
    list,
  );

  const drawList = () => {
    chooser.classList.toggle('hidden', !result);
    writesWarning.classList.toggle('hidden', !writesInput.checked);
    if (!result) return;
    summary.textContent = t('openapi.chosen', { n: chosen().length, total: result.operations.length });
    const tags = [...new Set(result.operations.flatMap((op) => op.tags))].sort();
    if (filter.tag && !tags.includes(filter.tag)) filter.tag = '';
    put(clear(tagSelect), h('option', { value: '' }, t('openapi.anyTag')), tags.map((x) => h('option', { value: x, selected: filter.tag === x }, x)));
    const scroll = list.scrollTop;
    put(
      clear(list),
      shown().map((op) => {
        const box = h('input', {
          type: 'checkbox',
          checked: writable(op) && !unchecked.has(op.key),
          disabled: !writable(op),
          onChange: () => {
            if (box.checked) unchecked.delete(op.key);
            else unchecked.add(op.key);
            summary.textContent = t('openapi.chosen', { n: chosen().length, total: result.operations.length });
            refresh(0);
          },
        });
        return h(
          'li',
          {},
          h(
            'label',
            { class: 'flex flex-wrap items-baseline gap-2 rounded px-1 py-0.5 hover:bg-slate-100 dark:hover:bg-slate-700' },
            box,
            h('span', { class: 'font-mono text-xs font-semibold', dir: 'ltr' }, op.key),
            h('span', { class: 'min-w-0 flex-1 truncate ' + muted, dir: 'auto', title: op.summary ?? '' }, op.summary ?? ''),
            op.write ? badge(t('openapi.changesData'), 'amber') : null,
            op.skip ? badge(t('openapi.cannot'), 'red') : null,
            op.skip ? h('span', { class: 'basis-full ps-6 ' + muted, dir: 'auto' }, op.skip) : null,
          ),
        );
      }),
    );
    list.scrollTop = scroll;
  };

  const drawDraft = () => {
    clear(status);
    if (!result) return;
    put(
      status,
      h('p', {}, t('openapi.target'), ' ', h('code', { class: 'font-mono text-xs', dir: 'ltr' }, result.baseURL)),
      result.env.length ? h('p', { class: 'text-amber-700 dark:text-amber-400' }, t('openapi.env'), ' ', h('code', { class: 'font-mono text-xs', dir: 'ltr' }, result.env.join(', '))) : null,
      result.warnings.length ? h('ul', { class: 'ms-5 list-disc text-amber-700 dark:text-amber-400' }, result.warnings.slice(0, 8).map((w) => h('li', { dir: 'auto' }, w))) : null,
      result.yaml ? h('p', { class: muted }, t('openapi.compileNote')) : null,
      result.yaml ? h('pre', { class: 'max-h-64 overflow-auto rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' }, result.yaml) : null,
    );
  };

  const generate = async () => {
    if (!doc) return;
    const mine = ++seq;
    const { name, baseURL, tags } = meta();
    try {
      const r = await api('/api/openapi/preview', { method: 'POST', body: { ...doc, name, baseURL, tags, ...(result ? { only: chosen() } : {}), includeWrites: writesInput.checked } });
      if (mine !== seq) return;
      const first = !result;
      result = r;
      draft = r.yaml ? r : null;
      fail('');
      drawList();
      drawDraft();
      onDraft();
      if (first && r.title) onTitle(r.title);
    } catch (e) {
      if (mine !== seq) return;
      fail(e.message);
    }
  };

  /** Something changed: the draft shown is no longer what Create should save. */
  const refresh = (delay = 400) => {
    if (!doc) return;
    clearTimeout(timer);
    seq++;
    draft = null;
    onDraft();
    timer = setTimeout(generate, delay);
  };

  const reset = () => {
    clearTimeout(timer);
    seq++;
    doc = result = draft = null;
    unchecked.clear();
    filter.q = filter.tag = search.value = '';
    writesInput.checked = false; // the opt-in belongs to one document
    drawList();
    drawDraft();
    onDraft();
    fail('');
  };

  const load = async (read) => {
    reset();
    const mine = ++loading;
    note.textContent = t('openapi.loading');
    loadBtn.disabled = true;
    try {
      const found = await read();
      if (mine !== loading) return;
      doc = found;
      await generate();
    } catch (e) {
      if (mine === loading) fail(e.message);
    } finally {
      if (mine === loading) {
        note.textContent = '';
        loadBtn.disabled = false;
      }
    }
  };

  const loadURL = () => {
    const url = urlInput.value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return fail(t('api.error.url'));
    picker.reset();
    load(() => api('/api/openapi/fetch', { method: 'POST', body: { url } }));
  };
  urlInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    loadURL();
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (!/\.(json|ya?ml)$/i.test(file.name) || file.size > MAX_BYTES) {
      reset();
      return fail(t('openapi.badFile'));
    }
    load(async () => ({ text: await file.text(), source: file.name }));
  });

  const el = h(
    'div',
    { class: 'hidden' },
    h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('openapi.intro')),
    h('div', { class: 'text-sm' }, t('openapi.file'), picker.el),
    h('div', { class: 'mt-3 text-sm' }, t('openapi.url'), h('div', { class: 'mt-1 flex gap-2' }, urlInput, loadBtn)),
    note,
    chooser,
    status,
  );

  return { el, refresh: () => refresh(), cancel: () => clearTimeout(timer), draft: () => draft };
}
