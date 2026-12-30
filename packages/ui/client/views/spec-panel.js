import { api } from '../api.js';
import { clear, h, put, toBase64 } from '../dom.js';
import { t } from '../i18n.js';
import { badge, btnGhost, btnPrimary, filePicker, inputCls, table } from '../ui.js';
import { techniquePicker } from './techniques.js';
import { testsCount } from './tests-count.js';

const muted = 'text-xs text-slate-500 dark:text-slate-400';

/**
 * The "from a specification document" part of the New suite dialog: paste or load a text, check how it is split into
 * requirements, generate, and review the coverage and the YAML.
 *
 * meta() gives the current name, address and tags; onDraft() is called when a draft appears or goes away; onTitle(text)
 * proposes a suite name; fail(message) shows an error in the dialog.
 */
export function specPanel({ meta, onDraft, onTitle, fail }) {
  let doc = null; // the split document
  let draft = null; // the generated result
  let changed = false; // the input changed after the draft was made
  let source = '';
  let taskId = null;
  let run = 0; // a cancelled or replaced run ignores its late answers
  let parseTimer;
  let parseSeq = 0;
  let boxes = [];

  const picker = filePicker({ accept: '.md,.markdown,.txt,.docx,.pdf', label: t('spec.file') });
  const fileInput = picker.input;
  const fileNote = h('p', { class: 'mt-1 hidden text-xs text-amber-700 dark:text-amber-400', role: 'status' });
  const note = (message) => {
    fileNote.textContent = message;
    fileNote.classList.toggle('hidden', !message);
  };
  let reading = 0;
  const textInput = h('textarea', { class: inputCls + ' mt-1 w-full font-mono', rows: '8', dir: 'auto', placeholder: t('spec.placeholder') });
  const count = testsCount('spec.testsPer', 'spec.testsAuto', 'spec.testsFixed','spec.testsNumber');
  const techniques = techniquePicker(() => stale());
  const requirements = h('div', { class: 'mt-3' });
  const status = h('div', { class: 'mt-3 space-y-3 text-sm', 'aria-live': 'polite' });
  const noKey = h('p', { class: 'mt-2 hidden text-sm text-amber-700 dark:text-amber-400' }, t('spec.noKey'));
  const generateBtn = h('button', { class: btnPrimary, type: 'button', disabled: true, onClick: () => generate() }, t('spec.generate'));
  const stopBtn = h('button', { class: btnGhost + ' hidden', type: 'button', onClick: () => cancel() }, t('spec.stop'));
  let ready = true;
  api('/api/info').then((i) => {
    ready = i.llm.ready;
    noKey.classList.toggle('hidden', ready);
    update();
  }).catch(() => undefined);

  const chosen = () => boxes.filter((b) => b.checked).map((b) => b.value);
  const update = () => {
    generateBtn.disabled = !ready || !doc || chosen().length === 0 || taskId !== null;
    stopBtn.classList.toggle('hidden', taskId === null);
  };

  const stale = () => {
    if (!draft || changed) return;
    changed = true;
    drawDraft();
  };

  const drawRequirements = () => {
    clear(requirements);
    boxes = [];
    if (!doc) return update();
    const summary = h('p', { class: 'text-sm font-medium' });
    const describe = () => {
      const n = chosen().length;
      summary.textContent = t('spec.chosen', { n, total: doc.requirements.length }) + (n > doc.limit ? ' ' + t('spec.overLimit', { limit: doc.limit }) : '');
      update();
    };
    const rows = doc.requirements.map((r) => {
      const box = h('input', { type: 'checkbox', value: r.id, checked: true, onChange: () => { stale(); describe(); } });
      boxes.push(box);
      return h('li', {}, h('label', { class: 'flex items-baseline gap-2 rounded px-1 py-0.5 hover:bg-slate-100 dark:hover:bg-slate-700' }, box, h('span', { class: 'shrink-0 font-mono text-xs font-semibold', dir: 'ltr' }, r.id), h('span', { class: 'min-w-0 flex-1 truncate', dir: 'auto', title: [...r.path, r.title].join(' > ') }, r.title), h('span', { class: 'shrink-0 ' + muted }, t('suites.line', { n: r.line }))));
    });
    const all = (on) => h('button', { class: 'text-xs underline', type: 'button', onClick: () => { for (const b of boxes) b.checked = on; stale(); describe(); } }, t(on ? 'spec.all' : 'spec.none'));
    put(
      requirements,
      h('div', { class: 'flex flex-wrap items-center gap-3' }, summary, all(true), all(false)),
      h('ul', { class: 'mt-1 max-h-44 overflow-auto rounded-md border border-slate-200 p-1 text-sm dark:border-slate-700' }, rows),
      doc.warnings.length ? h('ul', { class: 'ms-5 mt-1 list-disc text-xs text-amber-700 dark:text-amber-400' }, doc.warnings.slice(0, 6).map((w) => h('li', {}, w))) : null,
    );
    describe();
  };

  const parse = async () => {
    const seq = ++parseSeq;
    const text = textInput.value;
    if (!text.trim()) {
      doc = null;
      return drawRequirements();
    }
    try {
      const parsed = await api('/api/spec/parse', { method: 'POST', body: { text } });
      if (seq !== parseSeq) return;
      doc = parsed;
      drawRequirements();
      if (parsed.title) onTitle(parsed.title);
    } catch (e) {
      if (seq !== parseSeq) return;
      doc = null;
      drawRequirements();
      fail(e.message);
    }
  };

  textInput.addEventListener('input', () => {
    fail('');
    stale();
    doc = null; // the list shown no longer matches the text
    update();
    clearTimeout(parseTimer);
    parseTimer = setTimeout(parse, 400);
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    fail('');
    note('');
    if (!/\.(md|markdown|txt|docx|pdf)$/i.test(file.name)) return fail(t('spec.badFile'));
    const mine = ++reading;
    note(t('spec.reading'));
    try {
      const r = await api('/api/spec/read', { method: 'POST', body: { filename: file.name, content: toBase64(await file.arrayBuffer()) } });
      if (mine !== reading) return;
      source = file.name;
      textInput.value = r.text;
      note(r.extracted ? t('spec.checkText') : '');
    } catch (e) {
      if (mine !== reading) return;
      note('');
      return fail(e.message);
    }
    stale();
    await parse();
    onTitle(doc?.title || file.name.replace(/\.[^.]+$/, ''));
  });
  for (const el of count.fields) el.addEventListener('input', () => { fail(''); stale(); });

  const drawDraft = () => {
    clear(status);
    if (!draft) return;
    const covered = draft.requirements.filter((r) => r.tests.length).length;
    const rows = draft.requirements.filter((r) => r.generated).map((r) => [
      h('span', { class: 'whitespace-nowrap font-mono text-xs font-semibold', dir: 'ltr' }, r.id),
      h('div', {}, h('div', { dir: 'auto' }, r.title), r.unclear.length ? h('ul', { class: 'ms-4 list-disc text-xs text-amber-700 dark:text-amber-400' }, r.unclear.map((u) => h('li', { dir: 'auto' }, u))) : null),
      r.tests.length ? badge(t('suites.tests', { n: r.tests.length }), 'green') : badge(t(r.error ? 'spec.failed' : 'spec.noTests'), r.error ? 'red' : 'amber'),
    ]);
    put(
      status,
      changed ? h('p', { class: 'text-amber-700 dark:text-amber-400' }, t('spec.changed')) : null,
      h('p', { class: 'font-medium' }, t('spec.found', { tests: draft.tests, covered, total: draft.requirements.length })),
      h('div', { class: 'max-h-56 overflow-auto' }, table([t('spec.colId'), t('spec.colRequirement'), t('spec.colTests')], rows)),
      draft.warnings.length ? h('ul', { class: 'ms-5 list-disc text-amber-700 dark:text-amber-400' }, draft.warnings.slice(0, 8).map((w) => h('li', {}, w))) : null,
      h('pre', { class: 'max-h-64 overflow-auto rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' }, draft.yaml),
    );
  };

  const drawProgress = (done, total, current) => {
    const percent = total ? Math.round((done / total) * 100) : 0;
    const bar = h('div', { class: 'h-full rounded-full bg-indigo-500 transition-all' });
    bar.style.width = percent + '%';
    put(
      clear(status),
      h('div', { role: 'progressbar', 'aria-label': t('spec.running'), 'aria-valuemin': '0', 'aria-valuemax': String(total), 'aria-valuenow': String(done), class: 'h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700' }, bar),
      h('p', { class: muted }, t('spec.running'), ' ', total ? `${done}/${total}` : '', current ? ' · ' + current : ''),
    );
  };

  const generate = async () => {
    fail('');
    const per = count.value();
    if (per === undefined) {
      fail(t('api.error.testsPerRequirement'));
      return count.focus();
    }
    const mine = ++run;
    taskId = '';
    draft = null;
    onDraft();
    update();
    drawProgress(0, 0, '');
    try {
      const { name, baseURL, tags } = meta();
      const started = await api('/api/spec/generate', { method: 'POST', body: { text: textInput.value, source: source || undefined, name, baseURL, tags, only: chosen(), testsPerRequirement: per, techniques: techniques.value(), instructions: techniques.instructions() } });
      if (mine !== run) return void api('/api/spec/cancel', { method: 'POST', body: { id: started.id } }).catch(() => undefined);
      taskId = started.id;
      status.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      for (;;) {
        await new Promise((r) => setTimeout(r, 700));
        if (mine !== run) return;
        const s = await api('/api/spec/status?id=' + encodeURIComponent(taskId));
        if (mine !== run) return;
        if (s.state === 'error') throw new Error(s.error);
        if (s.state === 'done') {
          draft = s.result;
          changed = false;
          break;
        }
        drawProgress(s.done, s.total, s.current);
      }
    } catch (e) {
      if (mine !== run) return;
      fail(e.message);
    }
    taskId = null;
    update();
    drawDraft();
    onDraft();
  };

  /** Stops a running generation (also when the dialog closes), so no more tokens are spent. */
  const cancel = () => {
    clearTimeout(parseTimer);
    if (taskId === null) return;
    run++;
    if (taskId) api('/api/spec/cancel', { method: 'POST', body: { id: taskId } }).catch(() => undefined);
    taskId = null;
    update();
    drawDraft();
  };

  const el = h(
    'div',
    { class: 'hidden' },
    h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('spec.intro')),
    h('div', { class: 'text-sm' }, t('spec.file'), picker.el),
    fileNote,
    h('label', { class: 'mt-3 block text-sm' }, t('spec.text'), textInput),
    requirements,
    h('div', { class: 'mt-3' }, count.el),
    h('div', { class: 'mt-3' }, techniques.el),
    noKey,
    h('div', { class: 'mt-3 flex gap-2' }, generateBtn, stopBtn),
    status,
  );

  return { el, cancel, draft: () => draft };
}
