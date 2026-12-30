import { api, ApiError } from '../api.js';
import { clear, h, put, toBase64 } from '../dom.js';
import { createEditor } from '../editor.js';
import { t } from '../i18n.js';
import { cancelJob, onJobChange, postOverwriting, startJob, state } from '../jobs.js';
import { badge, btnDanger, btnGhost, btnPrimary, card, confirmDialog, filePicker, inputCls, modal, promptDialog, tabBar, toast, icon } from '../ui.js';
import { codePanel } from './code-panel.js';
import { openApiPanel } from './openapi-panel.js';
import { specPanel } from './spec-panel.js';
import { techniquePicker } from './techniques.js';
import { testsCount } from './tests-count.js';

const FIELDS = ['id', 'title', 'step', 'data', 'expected', 'priority', 'tags', 'precondition'];

/** A file path for a suite name, as the server will make it: folders with "/", only letters (any language), digits, "-" and "_". */
const slug = (v) => v.trim().replace(/\.ya?ml$/i, '').split(/[\\/]+/).map((x) => x.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '')).filter(Boolean).join('/');

/** The one dialog for a new suite: a tab for each starting point (blank, crawl, specification, OpenAPI) beside the suite's name, file, address and tags. Resolves with the saved file path. */
function newSuiteDialog() {
  let draft = null;
  let mode = 'blank';
  let fileTouched = false;
  let closeDialog;
  let createBtn;
  let crawlBtn;
  const errorBox = h('p', { class: 'mt-3 hidden text-sm text-red-700 dark:text-red-400', role: 'alert' });
  const status = h('div', { class: 'mt-3 space-y-3 text-sm' });
  const blankBox = h('p', { class: 'text-sm text-slate-600 dark:text-slate-300' }, t('suites.blankIntro'));
  const nameInput = h('input', { class: inputCls + ' mt-1 w-full', dir: 'auto', autocomplete: 'off' });
  const fileInput = h('input', { class: inputCls + ' mt-1 w-full', placeholder: 'auth/login', dir: 'ltr', autocomplete: 'off' });
  const urlInput = h('input', { class: inputCls + ' mt-1 w-full', placeholder: 'https://app.example.com', dir: 'ltr', autocomplete: 'off' });
  const urlHint = h('span', { class: 'mt-1 block text-xs text-slate-500 dark:text-slate-400' });
  const tagsInput = h('input', { class: inputCls + ' mt-1 w-full', placeholder: 'smoke, regression', dir: 'ltr', autocomplete: 'off' });
  const pagesInput = h('input', { class: inputCls + ' mt-1 w-24', type: 'number', min: '1', max: '50', value: '20' });
  const llmInput = h('input', { type: 'checkbox' });
  const menusInput = h('input', { type: 'checkbox' });
  const exploreInput = h('input', { type: 'checkbox' });
  const flowsInput = h('input', { class: inputCls + ' mt-1 w-24', type: 'number', min: '1', max: '100', value: '5' });
  const estimate = h('p', { class: 'text-xs text-slate-500 dark:text-slate-400', 'aria-live': 'polite' });
  // One LLM call for every action, about 8 in a flow: said before the run, not after the bill.
  const showEstimate = () => { estimate.textContent = t('discover.estimate', { calls: Math.min(Math.max(Number(flowsInput.value) || 5, 1), 100) * 8 }); };
  flowsInput.addEventListener('input', showEstimate);
  showEstimate();
  const techniques = techniquePicker();
  const techniquesBox = h('div', { class: 'ms-6 mt-3 hidden' }, techniques.el, h('p', { class: 'mt-1 text-xs text-amber-700 dark:text-amber-400' }, t('techniques.discoverNote')));
  let task = null; // the id of a crawl running on the server
  let attempt = 0; // a dialog that closed ignores the late answers of its crawl
  const exploreBox = h(
    'div',
    { class: 'ms-6 mt-2 hidden space-y-2' },
    h('p', { class: 'rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200', role: 'note' }, t('discover.exploreWarning')),
    h('label', { class: 'block text-sm' }, t('discover.flows'), flowsInput),
    estimate,
  );
  const llmHint = h('p', { class: 'ms-6 mt-1 text-xs text-slate-500 dark:text-slate-400' }, t('discover.llmHint'));
  const loginInput = h('input', { type: 'checkbox' });
  const userVarInput = h('input', { class: inputCls + ' mt-1 w-full', value: 'TEST_USER', dir: 'ltr', autocomplete: 'off', spellcheck: 'false' });
  const passVarInput = h('input', { class: inputCls + ' mt-1 w-full', value: 'PASSWORD', dir: 'ltr', autocomplete: 'off', spellcheck: 'false' });
  const loginBox = h(
    'div',
    { class: 'ms-6 mt-2 hidden space-y-2' },
    h('p', { class: 'text-xs text-slate-500 dark:text-slate-400' }, t('discover.loginHint')),
    h('label', { class: 'block text-sm' }, t('discover.userVar'), userVarInput),
    h('label', { class: 'block text-sm' }, t('discover.passwordVar'), passVarInput),
  );
  loginInput.addEventListener('change', () => loginBox.classList.toggle('hidden', !loginInput.checked));
  const perPage = testsCount('discover.testsPerPage', 'discover.testsAuto', 'discover.testsFixed','discover.testsNumber');
  const testsBox = h('div', { class: 'ms-6 mt-2 hidden' }, perPage.el);
  // Exploring replaces the per-page suggestions, so their count is hidden while it is on.
  const showLlmOptions = () => {
    testsBox.classList.toggle('hidden', !llmInput.checked || exploreInput.checked);
    exploreBox.classList.toggle('hidden', !exploreInput.checked);
    techniquesBox.classList.toggle('hidden', !llmInput.checked && !exploreInput.checked);
  };
  llmInput.addEventListener('change', showLlmOptions);
  exploreInput.addEventListener('change', showLlmOptions);
  api('/api/info').then((i) => {
    if (i.llm.ready) return;
    llmInput.disabled = true;
    exploreInput.disabled = true;
    llmHint.textContent = t('discover.llmHint') + ' ' + t('discover.llmNoKey');
  }).catch(() => undefined);
  const discoverBox = h(
    'div',
    { class: 'hidden' },
    h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('discover.intro')),
    h('label', { class: 'block text-sm' }, t('discover.maxPages'), pagesInput),
    h('label', { class: 'mt-3 flex items-center gap-2 text-sm' }, loginInput, t('discover.login')),
    loginBox,
    h('label', { class: 'mt-3 flex items-center gap-2 text-sm' }, menusInput, t('discover.menus')),
    h('p', { class: 'ms-6 mt-1 text-xs text-slate-500 dark:text-slate-400' }, t('discover.menusHint')),
    h('label', { class: 'mt-3 flex items-center gap-2 text-sm' }, llmInput, t('discover.llm')),
    llmHint,
    testsBox,
    h('label', { class: 'mt-3 flex items-center gap-2 text-sm' }, exploreInput, t('discover.explore')),
    h('p', { class: 'ms-6 mt-1 text-xs text-slate-500 dark:text-slate-400' }, t('discover.exploreHint')),
    exploreBox,
    techniquesBox,
    (crawlBtn = h('button', { class: btnGhost + ' mt-3', onClick: () => crawl() }, t('discover.run'))),
    status,
  );

  const fail = (message) => {
    errorBox.textContent = message ?? '';
    errorBox.classList.toggle('hidden', !message);
  };

  // Create needs a draft in the modes that make one.
  const canCreate = () => (mode === 'discover' ? Boolean(draft) : mode === 'spec' ? Boolean(spec.draft()) : mode === 'openapi' ? Boolean(openapi.draft()) : true);
  const hooks = {
    meta: () => ({ name: nameInput.value.trim(), baseURL: urlInput.value.trim(), tags: tagsInput.value }),
    onDraft: () => { createBtn.disabled = !canCreate(); },
    onTitle: (title) => {
      if (nameInput.value.trim()) return;
      nameInput.value = title;
      if (!fileTouched) fileInput.value = slug(title);
    },
    fail: (message) => fail(message),
  };
  const spec = specPanel(hooks);
  const openapi = openApiPanel(hooks);

  const draw = () => {
    clear(status);
    createBtn.disabled = !canCreate();
    blankBox.classList.toggle('hidden', mode !== 'blank');
    discoverBox.classList.toggle('hidden', mode !== 'discover');
    spec.el.classList.toggle('hidden', mode !== 'spec');
    openapi.el.classList.toggle('hidden', mode !== 'openapi');
    urlHint.textContent = t({ discover: 'suites.urlHintDiscover', spec: 'suites.urlHintSpec', openapi: 'suites.urlHintOpenapi' }[mode] ?? 'suites.urlHintBlank');
    if (mode === 'discover' && !draft) status.append(h('p', { class: 'text-slate-500 dark:text-slate-400' }, t('suites.crawlFirst')));
    if (!draft) return;
    put(
      status,
      h('p', {}, t('discover.found', { pages: draft.pages, tests: draft.tests })),
      draft.warnings.length ? h('ul', { class: 'ms-5 list-disc text-amber-700 dark:text-amber-400' }, draft.warnings.slice(0, 12).map((w) => h('li', {}, w))) : null,
      h('pre', { class: 'max-h-64 overflow-auto rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' }, draft.yaml),
    );
  };
  // The draft carries the name, address and tags, so a change to any of them means crawling again.
  const stale = () => {
    fail('');
    if (draft) {
      draft = null;
      draw();
    }
  };
  for (const el of [nameInput, urlInput, tagsInput, pagesInput, menusInput, llmInput, ...perPage.fields]) el.addEventListener('input', stale);
  nameInput.addEventListener('input', () => {
    if (!fileTouched) fileInput.value = slug(nameInput.value);
  });
  // The API draft is free and instant, so it is simply made again.
  for (const el of [nameInput, urlInput, tagsInput]) el.addEventListener('input', () => openapi.refresh());
  fileInput.addEventListener('input', () => {
    fileTouched = fileInput.value !== '';
    fail('');
  });

  const need = () => {
    if (!nameInput.value.trim()) {
      fail(t('suites.nameRequired'));
      nameInput.focus();
      return false;
    }
    if (!fileInput.value.trim()) fileInput.value = slug(nameInput.value);
    if (!slug(fileInput.value)) {
      fail(t('api.error.name'));
      fileInput.focus();
      return false;
    }
    return true;
  };

  const crawl = async () => {
    if (!need()) return;
    if (!/^https?:\/\/\S+$/i.test(urlInput.value.trim())) {
      fail(t('api.error.url'));
      urlInput.focus();
      return;
    }
    const testsPerPage = perPage.value();
    if (llmInput.checked && testsPerPage === undefined) {
      fail(t('api.error.testsPerPage'));
      perPage.focus();
      return;
    }
    draft = null;
    draw();
    crawlBtn.disabled = true;
    clear(status);
    const elapsed = h('span', { class: 'tabular-nums' }, '0s');
    const started = Date.now();
    const timer = setInterval(() => { elapsed.textContent = Math.floor((Date.now() - started) / 1000) + 's'; }, 1000);
    status.append(
      h('div', { role: 'progressbar', 'aria-label': t('discover.running'), class: 'q-indeterminate relative h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700' }, h('span', { class: 'absolute inset-y-0 start-0 w-2/5 rounded-full bg-indigo-500' })),
      h('p', { class: 'mt-2 text-slate-500 dark:text-slate-400' }, t('discover.running'), ' ', elapsed, ' · ', t(exploreInput.checked ? 'discover.runningExplore' : llmInput.checked ? 'discover.runningLlm' : 'discover.runningHint', { pages: Number(pagesInput.value) || 20 })),
    );
    status.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); // the dialog scrolls: keep the progress bar in view
    try {
      const mine = ++attempt;
      const started = await api('/api/discover', { method: 'POST', body: { background: true, ...(llmInput.checked || exploreInput.checked ? { techniques: techniques.value(), instructions: techniques.instructions() } : {}), url: urlInput.value.trim(), maxPages: Number(pagesInput.value) || 20, llm: llmInput.checked, menus: menusInput.checked, ...(llmInput.checked ? { testsPerPage } : {}), name: nameInput.value.trim(), tags: tagsInput.value, ...(exploreInput.checked ? { explore: true, flows: Number(flowsInput.value) || 5 } : {}), ...(loginInput.checked ? { login: true, userVar: userVarInput.value.trim(), passwordVar: passVarInput.value.trim() } : {}) } });
      if (mine !== attempt) return void api('/api/discover/stop', { method: 'POST', body: { id: started.id } }).catch(() => undefined);
      task = started.id;
      const now = h('p', { class: 'mt-1 text-xs text-slate-500 dark:text-slate-400', dir: 'ltr', 'aria-live': 'polite' });
      const stopBtn = h('button', { class: btnGhost + ' mt-2', type: 'button' }, t('discover.stop'));
      stopBtn.addEventListener('click', () => {
        stopBtn.disabled = true;
        api('/api/discover/stop', { method: 'POST', body: { id: started.id } }).catch((e) => fail(e.message));
      });
      put(status, now, exploreInput.checked ? stopBtn : null);
      for (;;) {
        await new Promise((r) => setTimeout(r, 1000));
        if (mine !== attempt) return;
        const s = await api('/api/discover/status?id=' + encodeURIComponent(started.id));
        if (mine !== attempt) return;
        if (s.state === 'error') throw new Error(s.error);
        if (s.state === 'done') {
          draft = s.result;
          break;
        }
        now.textContent = [s.flow, s.current === s.flow ? '' : s.current].filter(Boolean).join(' · ');
      }
    } catch (e) {
      fail(e.message);
    } finally {
      clearInterval(timer);
      task = null;
      crawlBtn.disabled = false;
      draw();
    }
  };

  const create = async () => {
    fail('');
    if (!need()) return;
    createBtn.disabled = true;
    try {
      const file = slug(fileInput.value);
      const r =
        mode === 'openapi'
          ? await api('/api/openapi/save', { method: 'POST', body: { yaml: openapi.draft().yaml, file } })
          : mode === 'spec'
          ? await api('/api/spec/save', { method: 'POST', body: { yaml: spec.draft().yaml, file, name: nameInput.value.trim(), baseURL: urlInput.value.trim() || undefined, tags: tagsInput.value } })
          : mode === 'discover'
          ? await api('/api/discover/save', { method: 'POST', body: { yaml: draft.yaml, file } })
          : await api('/api/suite', { method: 'POST', body: { name: nameInput.value.trim(), file, baseURL: urlInput.value.trim() || undefined, tags: tagsInput.value } });
      closeDialog(r.file);
    } catch (e) {
      fail(e.message);
      createBtn.disabled = false;
    }
  };

  // The details column is the same for every tab; only the panel beside it changes.
  const panel = h('div', { class: 'min-w-0 md:overflow-auto md:pe-1', role: 'tabpanel' }, blankBox, discoverBox, spec.el, openapi.el);
  const tabs = tabBar(
    [['blank', t('suites.tabBlank')], ['discover', t('suites.tabDiscover')], ['spec', t('suites.tabSpec')], ['openapi', t('suites.tabOpenapi')]],
    (name) => {
      mode = name;
      panel.scrollTop = 0;
      if (!createBtn) return; // the first selection runs while the dialog is being built
      fail('');
      draw();
    },
  );
  tabs.el.classList.add('shrink-0', 'overflow-x-auto');
  const enterCreates = (e) => {
    if (e.key !== 'Enter' || mode !== 'blank') return;
    e.preventDefault();
    create();
  };
  for (const el of [nameInput, fileInput, urlInput, tagsInput]) el.addEventListener('keydown', enterCreates);

  const dialog = modal({
    title: t('suites.newTitle'),
    fill: true,
    body: (close) => {
      closeDialog = close;
      tabs.select(mode);
      return h(
        'div',
        { class: 'flex min-h-0 flex-1 flex-col' },
        tabs.el,
        h(
          'div',
          { class: 'mt-4 grid min-h-0 flex-1 content-start gap-6 overflow-auto md:grid-cols-[18rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:content-stretch md:overflow-hidden' },
          h(
            'div',
            { class: 'space-y-3 md:overflow-auto md:border-e md:border-slate-200 md:pe-5 md:dark:border-slate-700' },
            h('label', { class: 'block text-sm' }, t('suites.nameLabel'), nameInput),
            h('label', { class: 'block text-sm' }, t('suites.fileLabel'), fileInput),
            h('label', { class: 'block text-sm' }, t('suites.urlLabel'), urlInput, urlHint),
            h('label', { class: 'block text-sm' }, t('suites.tagsLabel'), tagsInput),
          ),
          panel,
        ),
        errorBox,
      );
    },
    buttons: (close) => [
      h('button', { class: btnGhost, onClick: () => close(undefined) }, t('common.cancel')),
      (createBtn = h('button', { class: btnPrimary, onClick: create }, t('common.create'))),
    ],
    focus: () => nameInput,
  });
  draw(); // the dialog is built synchronously: show the hint of the first mode
  return dialog.finally(() => {
    spec.cancel();
    openapi.cancel();
    // A crawl still running is stopped, so no more tokens are spent.
    attempt++;
    if (task) api('/api/discover/stop', { method: 'POST', body: { id: task } }).catch(() => undefined);
  });
}

/** Dialog: pick a CSV / Excel file, check the detected columns and the YAML preview, then save it as a suite. Resolves with the saved file name. */
function importDialog() {
  let upload = null;
  let preview = null;
  let nameInput;
  let saveBtn;
  const map = {};
  const status = h('div', { class: 'mt-3 space-y-3 text-sm' });
  const picker = filePicker({ accept: '.csv,.xlsx,.json,.xml,.yaml,.yml', label: t('import.file') });
  const fileInput = picker.input;

  const draw = () => {
    clear(status);
    saveBtn.disabled = !preview;
    if (!preview) return;
    if (preview.format === 'yaml') {
      status.append(h('p', { class: 'text-emerald-700 dark:text-emerald-400' }, t('suites.valid', { n: preview.tests })), h('pre', { class: 'max-h-64 overflow-auto rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' }, preview.yaml));
      return;
    }
    const selects = FIELDS.map((f) => {
      const sel = h('select', { class: inputCls + ' w-full', onChange: () => { if (sel.value) map[f] = sel.value; else delete map[f]; run(false); } }, h('option', { value: '' }, t('import.none')), ...preview.headers.map((x) => h('option', { value: x, selected: preview.columns[f] === x }, x)));
      return h('label', { class: 'block text-xs' }, h('div', { class: 'mb-1 font-medium' }, t('import.field.' + f)), sel);
    });
    put(
      status,
      h('p', {}, t('import.found', { tests: preview.tests, steps: preview.steps })),
      preview.headers.length > 0 ? h('div', { class: 'grid grid-cols-2 gap-2 sm:grid-cols-3' }, selects) : h('p', { class: 'text-xs text-slate-500 dark:text-slate-400' }, t(preview.format === 'testrail-xml' ? 'import.testrail' : 'import.json')),
      preview.warnings.length ? h('ul', { class: 'ms-5 list-disc text-amber-700 dark:text-amber-400' }, preview.warnings.slice(0, 12).map((w) => h('li', {}, w)), preview.warnings.length > 12 ? h('li', {}, t('import.moreWarnings', { n: preview.warnings.length - 12 })) : null) : null,
      h('pre', { class: 'max-h-64 overflow-auto rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' }, preview.yaml),
    );
  };

  const isYaml = () => Boolean(upload && /\.ya?ml$/i.test(upload.name));
  const run = async (save) => {
    if (!upload) return null;
    try {
      if (isYaml()) {
        const name = nameInput.value.trim() || undefined;
        if (save) {
          const r = await api('/api/suite/upload', { method: 'POST', body: { filename: upload.name, content: upload.content, name } });
          return { ...r, saved: true };
        }
        const v = await api('/api/validate', { method: 'POST', body: { source: upload.content } });
        if (!v.ok) {
          preview = null;
          draw();
          status.append(h('p', { class: 'font-medium text-red-700 dark:text-red-400' }, t('suites.invalid')), h('ul', { class: 'ms-5 list-disc text-red-700 dark:text-red-300' }, v.issues.map((i) => h('li', {}, [i.line ? t('suites.line', { n: i.line }) + ' ' : '', i.path ? i.path + ': ' : '', i.message]))));
          return null;
        }
        preview = { format: 'yaml', yaml: upload.content, tests: v.tests };
        draw();
        return preview;
      }
      const r = await api('/api/import', { method: 'POST', body: { filename: upload.name, content: upload.content, name: nameInput.value.trim() || undefined, map, save } });
      preview = r;
      draw();
      return r;
    } catch (e) {
      if (!save) preview = null;
      draw();
      status.append(h('p', { class: 'text-red-700 dark:text-red-400' }, e.body?.issues ? t('suites.uploadInvalid', { message: e.body.issues[0]?.message ?? '' }) : e.message));
      return null;
    }
  };

  return modal({
    title: t('import.title'),
    wide: true,
    body: () => {
      nameInput = h('input', { class: inputCls + ' mt-1 w-full', placeholder: t('import.namePlaceholder'), onChange: () => run(false) });
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        upload = { name: file.name, content: /\.ya?ml$/i.test(file.name) ? await file.text() : toBase64(await file.arrayBuffer()) };
        if (!nameInput.value) nameInput.value = file.name.replace(/\.[^.]+$/, '');
        for (const k of Object.keys(map)) delete map[k];
        await run(false);
      });
      return h('div', {}, h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('import.intro')), h('div', { class: 'text-sm' }, t('import.file'), picker.el), h('label', { class: 'mt-3 block text-sm' }, t('import.name'), nameInput), status);
    },
    buttons: (close) => [
      h('button', { class: btnGhost, onClick: () => close(undefined) }, t('common.cancel')),
      (saveBtn = h('button', { class: btnPrimary, disabled: true, onClick: async () => { const r = await run(true); if (r?.saved) close(r.file); } }, t('import.save'))),
    ],
    focus: () => picker.button,
  });
}

let selected = null;
// Which tab of an open suite is shown ('yaml' or 'code'); kept while switching suites.
let tab = 'yaml';
// Test-case filter of the list; kept while the page is open so it survives switching suites.
const filter = { q: '', priority: '', tag: '' };
/** Suites whose tags are shown in the list (kept while moving between pages). */
const openTags = new Set();
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const filterActive = () => Boolean(filter.q.trim() || filter.priority || filter.tag);
const testMatches = (s, tc) => {
  if (filter.priority && tc.priority !== filter.priority) return false;
  if (filter.tag && !(tc.tags ?? []).includes(filter.tag)) return false;
  const q = filter.q.trim().toLowerCase();
  if (!q) return true;
  return [tc.id, tc.title, s.name, s.file, ...(tc.tags ?? []), tc.priority ?? ''].some((x) => String(x ?? '').toLowerCase().includes(q));
};
// Filter of the test list shown above the open YAML file (separate from the suite-list filter).
const testFilter = { q: '', priority: '', tag: '' };
const splitTags = (x) => x.split(',').map((s) => s.trim().replace(/^['"@]|['"]$/g, '')).filter(Boolean);
/** Light read of the YAML text (it may be mid-edit or invalid): the tests with id, title, priority, tags and 1-based line. */
const parseTests = (text) => {
  const lines = text.split(/\r?\n/);
  const starts = [];
  lines.forEach((l, i) => {
    const m = /^(\s*)-\s+id:\s*["']?([^"'\s#]+)/.exec(l);
    if (m) starts.push({ i, indent: m[1].length, id: m[2] });
  });
  if (starts.length === 0) return [];
  const top = Math.min(...starts.map((s) => s.indent));
  const tests = starts.filter((s) => s.indent === top);
  const suiteTags = splitTags(/^tags:\s*\[(.*)\]/m.exec(text)?.[1] ?? '');
  return tests.map((s, k) => {
    const body = lines.slice(s.i, k + 1 < tests.length ? tests[k + 1].i : lines.length).join('\n');
    const own = [...body.matchAll(/^\s*tags:\s*\[(.*)\]/gm)].map((m) => splitTags(m[1]));
    return {
      id: s.id,
      line: s.i + 1,
      title: /^\s*title:\s*["']?(.*?)["']?\s*$/m.exec(body)?.[1] ?? '',
      priority: /^\s*priority:\s*(\w+)/m.exec(body)?.[1] ?? '',
      tags: [...new Set([...suiteTags, ...(own[0] ?? [])])],
    };
  });
};

// Unsaved editor text is kept per file in localStorage, so switching suites, screens or reloading the page never loses it.
const DRAFT = 'q-ace.draft:';
const getDraft = (file) => localStorage.getItem(DRAFT + file);
const setDraft = (file, text) => localStorage.setItem(DRAFT + file, text);
const dropDraft = (file) => localStorage.removeItem(DRAFT + file);
const draftFiles = () => Object.keys(localStorage).filter((k) => k.startsWith(DRAFT)).map((k) => k.slice(DRAFT.length));
const moveDraft = (from, to) => {
  const text = getDraft(from);
  if (text === null) return;
  dropDraft(from);
  setDraft(to, text);
};

/** Maps a failed request to a message the user understands. */
const suiteError = (e) => (e.body?.error === 'exists' ? t('suites.exists') : e.body?.error === 'samebase' ? t('suites.sameBase') : e.message);

export async function suitesView(root, cleanup) {
  clear(root);
  let editor = null;
  let code = null;
  let tabs = null;
  let baseline = '';
  let dirty = false;
  let issueTimer;
  const list = h('div', { class: 'space-y-1' });
  const panel = h('div', { class: 'flex min-h-[28rem] flex-col gap-3' });
  const issuesBox = h('div', { class: 'text-sm' });
  // Progress of compiling the open suite, shown above its generated code.
  const compileBox = h('div', { class: 'space-y-2' });
  const drawCompile = () => {
    clear(compileBox);
    if (state.kind !== 'compile' || state.title !== 'compile ' + selected) return;
    const running = state.status === 'running';
    const out = h('pre', { class: 'mt-2 max-h-56 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-slate-900 p-3 text-xs text-slate-100', dir: 'ltr' }, state.output);
    compileBox.append(
      h(
        'div',
        { class: 'flex flex-wrap items-center gap-2 text-sm', role: 'status' },
        badge(t('job.state.' + state.status), running ? 'blue' : state.status === 'passed' ? 'green' : state.status === 'cancelled' ? 'slate' : 'red'),
        running ? h('button', { class: btnGhost + ' !px-2 !py-0.5 text-xs', onClick: cancelJob }, t('runs.cancel')) : null,
      ),
      h('details', { open: state.status !== 'passed' }, h('summary', { class: 'cursor-pointer text-sm font-medium' }, t('suites.compileOutput')), out),
    );
    out.scrollTop = out.scrollHeight;
  };
  cleanup(
    onJobChange((what) => {
      drawCompile();
      if (what !== 'status' || state.status === 'running' || state.kind !== 'compile') return;
      if (state.title === 'compile ' + selected) code?.load().catch((e) => toast(e.message, 'error'));
      refreshList().catch((e) => toast(e.message, 'error'));
    }),
  );
  const dirtyMark = h('span', { class: 'text-amber-600 dark:text-amber-400' });

  const setDirty = (v) => {
    dirty = v;
    dirtyMark.textContent = v ? t('suites.unsaved') : '';
  };

  const showIssues = (res) => {
    clear(issuesBox);
    if (res.ok) {
      issuesBox.append(h('p', { class: 'text-emerald-700 dark:text-emerald-400' }, t('suites.valid', { n: res.tests })));
      return;
    }
    issuesBox.append(
      h('p', { class: 'font-medium text-red-700 dark:text-red-400' }, t('suites.invalid')),
      h('ul', { class: 'ms-5 list-disc text-red-700 dark:text-red-300' }, res.issues.map((i) => h('li', {}, [i.line ? t('suites.line', { n: i.line }) + ' ' : '', i.path ? i.path + ': ' : '', i.message]))),
    );
  };

  const validate = async (source) => {
    const res = await api('/api/validate', { method: 'POST', body: { source } }).catch(() => undefined);
    if (res) showIssues(res);
  };

  const save = async () => {
    if (!editor || !selected) return;
    try {
      const text = editor.text;
      const r = await api('/api/suite', { method: 'PUT', body: { file: selected, source: text } });
      baseline = text;
      dropDraft(selected);
      setDirty(false);
      showIssues({ ok: true, tests: r.tests });
      toast(t('suites.saved'));
      refreshList();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.body?.issues) {
        showIssues({ ok: false, issues: e.body.issues });
        toast(t('suites.notSaved'), 'error');
      } else toast(e.message, 'error');
      return false;
    }
  };

  const open = async (file) => {
    selected = file;
    const { source } = await api('/api/suite?file=' + encodeURIComponent(file));
    baseline = source;
    const draft = getDraft(file);
    const restored = draft !== null && draft !== source;
    if (draft !== null && !restored) dropDraft(file);
    editor?.destroy();
    code?.destroy();
    clear(panel);
    const testsBox = h('div', { class: 'text-sm' });
    const drawTests = (text) => {
      const all = parseTests(text);
      clear(testsBox);
      if (all.length === 0) return;
      const tags = [...new Set(all.flatMap((x) => x.tags))].sort();
      if (testFilter.tag && !tags.includes(testFilter.tag)) testFilter.tag = '';
      const q = testFilter.q.trim().toLowerCase();
      const shown = all.filter((x) => (!testFilter.priority || x.priority === testFilter.priority) && (!testFilter.tag || x.tags.includes(testFilter.tag)) && (!q || [x.id, x.title, x.priority, ...x.tags].some((v) => v.toLowerCase().includes(q))));
      const qBox = h('input', { class: inputCls + ' w-48', type: 'search', placeholder: t('suites.filterPlaceholder'), value: testFilter.q, onInput: () => { testFilter.q = qBox.value; const pos = qBox.selectionStart; drawTests(editor.text); const again = testsBox.querySelector('input'); again?.focus(); again?.setSelectionRange(pos, pos); } });
      const pSel = h('select', { class: inputCls, onChange: () => { testFilter.priority = pSel.value; drawTests(editor.text); } }, h('option', { value: '' }, t('suites.anyPriority')), ...PRIORITIES.map((p) => h('option', { value: p, selected: testFilter.priority === p }, p)));
      const tSel = h('select', { class: inputCls, onChange: () => { testFilter.tag = tSel.value; drawTests(editor.text); } }, h('option', { value: '' }, t('suites.anyTag')), ...tags.map((x) => h('option', { value: x, selected: testFilter.tag === x }, '@' + x)));
      const rows = shown.map((x) =>
        h(
          'li',
          { class: 'flex items-center gap-2 rounded px-2 py-1 hover:bg-slate-100 dark:hover:bg-slate-700' },
          h('button', { class: 'flex min-w-0 flex-1 items-baseline gap-2 text-start', title: t('suites.goToTest'), onClick: () => editor.goToLine(x.line) }, h('span', { class: 'shrink-0 whitespace-nowrap font-mono text-xs font-semibold', dir: 'ltr' }, x.id), h('span', { class: 'truncate' }, x.title)),
          x.priority ? badge(x.priority, x.priority === 'critical' || x.priority === 'high' ? 'red' : 'slate') : null,
          ...x.tags.map((g) => badge('@' + g, 'blue')),
        ),
      );
      testsBox.append(
        h(
          'details',
          { open: all.length <= 12 || filterOn(), class: 'rounded-md border border-slate-200 p-2 dark:border-slate-700' },
          h('summary', { class: 'cursor-pointer text-sm font-medium' }, t('suites.testsInFile', { shown: shown.length, n: all.length })),
          h('div', { class: 'mt-2 flex flex-wrap gap-2' }, qBox, pSel, tSel, h('button', { class: 'text-xs underline', onClick: () => { testFilter.q = ''; testFilter.priority = ''; testFilter.tag = ''; drawTests(editor.text); } }, t('suites.clearFilter'))),
          rows.length ? h('ul', { class: 'mt-2 max-h-56 space-y-0.5 overflow-auto' }, rows) : h('p', { class: 'mt-2 text-xs text-slate-500' }, t('suites.noMatch')),
        ),
      );
    };
    const filterOn = () => Boolean(testFilter.q.trim() || testFilter.priority || testFilter.tag);
    const host = h('div', { class: 'min-h-[22rem] flex-1 overflow-auto rounded-md border border-slate-300 dark:border-slate-600', dir: 'ltr' });
    const saveYaml = h('button', { class: btnPrimary, onClick: save }, t('common.save'));
    const yamlView = h('div', { class: 'flex flex-1 flex-col gap-3' }, testsBox, host, issuesBox);
    const editedMark = h('span', { class: 'h-2 w-2 rounded-full bg-amber-500', title: t('code.edited'), hidden: true });
    code = codePanel(file, { onCompile: () => compile(file), onState: (s) => { editedMark.hidden = s.edited === 0; } });
    const codeView = h('div', { class: 'flex flex-1 flex-col gap-3' }, compileBox, code.el);
    tabs = tabBar([['yaml', 'YAML'], ['code', t('code.tab'), editedMark]], (name) => {
      tab = name;
      saveYaml.hidden = name !== 'yaml';
      yamlView.classList.toggle('hidden', name !== 'yaml');
      codeView.classList.toggle('hidden', name !== 'code');
    });
    panel.append(
      h(
        'div',
        { class: 'flex flex-wrap items-center gap-2' },
        h('h2', { class: 'me-auto font-mono text-sm' }, file, ' ', dirtyMark),
        saveYaml,
        h('button', { class: btnGhost, onClick: () => compile(file) }, t('suites.compile')),
        h('button', { class: btnGhost, onClick: () => run(file) }, t('suites.run')),
        h('button', { class: btnGhost, onClick: () => rename(file) }, t('suites.rename')),
        h('button', { class: btnGhost, onClick: () => duplicate(file) }, t('suites.duplicate')),
        h('a', { class: btnGhost, href: '/api/suite/download?file=' + encodeURIComponent(file), download: file.split('/').pop() }, t('suites.download')),
        h('button', { class: btnDanger, onClick: () => remove(file) }, t('common.delete')),
      ),
      tabs.el,
      yamlView,
      codeView,
    );
    tabs.select(tab);
    drawCompile();
    code.load().catch((e) => toast(e.message, 'error'));
    editor = createEditor(host, restored ? draft : source, (text) => {
      if (text === baseline) {
        dropDraft(file);
        setDirty(false);
      } else {
        setDraft(file, text);
        setDirty(true);
      }
      clearTimeout(issueTimer);
      issueTimer = setTimeout(() => { validate(text); drawTests(text); }, 400);
    });
    drawTests(restored ? draft : source);
    host.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        save();
      }
    });
    setDirty(restored);
    if (restored) toast(t('suites.draftRestored'), 'info');
    validate(restored ? draft : source);
    if (allSuites.some((s) => s.file === file)) drawList();
    else await refreshList();
  };

  const compile = async (file) => {
    if (dirty && !(await save())) return;
    // Compiling rewrites the files, so an unsaved code edit cannot survive it.
    if (code?.hasDraft()) {
      if (!(await confirmDialog({ title: t('code.discardTitle'), message: t('code.discardCompile'), confirmText: t('code.discard'), danger: true }))) return;
      code.discardDrafts();
    }
    if (await startJob('/api/compile', { suite: file }, 'compile', 'compile ' + file)) tabs.select('code');
  };
  const run = async (file) => {
    if (dirty && !(await save())) return;
    if (code && !(await code.save())) return; // run what is on the screen
    if (await startJob('/api/run', { suite: file }, 'run', 'run ' + file)) location.hash = '#/runs';
  };

  const remove = async (file) => {
    const yes = await confirmDialog({ title: t('suites.deleteTitle'), message: t('suites.deleteMsg', { file }), confirmText: t('common.delete'), danger: true });
    if (!yes) return;
    await api('/api/suite?file=' + encodeURIComponent(file), { method: 'DELETE' });
    dropDraft(file);
    selected = null;
    editor?.destroy();
    editor = null;
    code?.destroy();
    code = null;
    setDirty(false);
    clear(panel);
    panel.append(emptyPanel());
    refreshList();
    toast(t('suites.deleted'));
  };

  const create = async () => {
    const file = await newSuiteDialog();
    if (!file) return;
    await open(file);
    toast(t('suites.created', { file }));
  };

  const stem = (file) => file.replace(/\.ya?ml$/i, '');

  /** Asks for the suite name and the file path together. Resolves with { name, to }, or undefined when cancelled. */
  const renameDialog = (file, oldName) => {
    let nameInput;
    let pathInput;
    const answer = (close) => {
      const to = pathInput.value.trim();
      const name = nameInput?.value.trim();
      if (to && name !== '') close({ to, name });
    };
    return modal({
      title: t('suites.renameTitle'),
      body: (close) => {
        const onKeydown = (e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault(); // otherwise the Enter would also press the button that gets the focus back when the dialog closes
          answer(close);
        };
        // A file that cannot be read has no name to change, only a path.
        if (oldName !== undefined) nameInput = h('input', { class: inputCls + ' mt-1 w-full', dir: 'auto', value: oldName, onKeydown });
        pathInput = h('input', { class: inputCls + ' mt-1 w-full', dir: 'ltr', value: stem(file), onKeydown });
        return h(
          'div',
          { class: 'space-y-3' },
          nameInput ? h('label', { class: 'block text-sm' }, t('suites.nameLabel'), nameInput) : null,
          h('label', { class: 'block text-sm' }, t('suites.pathLabel'), pathInput),
        );
      },
      buttons: (close) => [
        h('button', { class: btnGhost, onClick: () => close(undefined) }, t('common.cancel')),
        h('button', { class: btnPrimary, onClick: () => answer(close) }, t('suites.rename')),
      ],
      focus: () => nameInput ?? pathInput,
    });
  };

  const rename = async (file) => {
    const found = allSuites.find((s) => s.file === file);
    const oldName = found?.ok ? found.name : undefined;
    const asked = await renameDialog(file, oldName);
    if (!asked) return;
    const { to } = asked;
    const name = asked.name !== oldName ? asked.name : undefined;
    if (to === stem(file) && !name) return;
    // The name is written into the file, so unsaved edits have to be saved first or they would bring the old one back.
    if (name && dirty && !(await save())) return;
    try {
      const r = await postOverwriting('/api/suite/rename', { file, to, name });
      if (!r) return;
      moveDraft(file, r.file);
      if (selected === file) selected = r.file;
      toast(r.removedGenerated > 0 ? t('suites.renamedNote', { file: r.file }) : t('suites.renamed', { file: r.file }));
      await refreshList();
      await open(r.file);
    } catch (e) {
      toast(suiteError(e), 'error');
    }
  };

  const duplicate = async (file) => {
    const to = await promptDialog({ title: t('suites.duplicateTitle'), label: t('suites.pathLabel'), value: stem(file) + '-copy', confirmText: t('suites.duplicate') });
    if (!to) return;
    try {
      const r = await api('/api/suite/duplicate', { method: 'POST', body: { file, to } });
      toast(t('suites.duplicated', { file: r.file }));
      await open(r.file);
    } catch (e) {
      toast(suiteError(e), 'error');
    }
  };

  const importSuite = async () => {
    const file = await importDialog();
    if (!file) return;
    toast(t('import.done'));
    await open(file);
  };

  const emptyPanel = () => card(h('p', { class: 'text-slate-500 dark:text-slate-400' }, t('suites.pick')));

  let allSuites = [];
  const qInput = h('input', { class: inputCls + ' w-full', type: 'search', placeholder: t('suites.filterPlaceholder'), value: filter.q, onInput: () => { filter.q = qInput.value; drawList(); } });
  const prioSel = h('select', { class: inputCls, onChange: () => { filter.priority = prioSel.value; drawList(); } }, h('option', { value: '' }, t('suites.anyPriority')), ...PRIORITIES.map((p) => h('option', { value: p, selected: filter.priority === p }, p)));
  const tagFilterSel = h('select', { class: inputCls, onChange: () => { filter.tag = tagFilterSel.value; drawList(); } });
  const filterInfo = h('div', { class: 'flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300' });
  const filterBar = h('div', { class: 'space-y-2' }, qInput, h('div', { class: 'flex gap-2' }, prioSel, tagFilterSel), filterInfo);

  const refreshList = async () => {
    const { suites } = await api('/api/suites');
    allSuites = suites;
    for (const f of draftFiles()) if (!suites.some((s) => s.file === f)) dropDraft(f); // the file is gone (deleted or renamed elsewhere)
    const tags = [...new Set(suites.flatMap((s) => (s.ok ? s.tests.flatMap((x) => x.tags ?? []) : [])))].sort();
    if (filter.tag && !tags.includes(filter.tag)) filter.tag = '';
    clear(tagFilterSel);
    tagFilterSel.append(h('option', { value: '' }, t('suites.anyTag')), ...tags.map((x) => h('option', { value: x, selected: filter.tag === x }, '@' + x)));
    drawList();
  };

  const drawList = () => {
    const suites = allSuites;
    clear(list);
    clear(filterInfo);
    const filtering = filterActive();
    const matches = new Map();
    if (filtering) for (const s of suites) if (s.ok) matches.set(s.file, s.tests.filter((tc) => testMatches(s, tc)));
    if (filtering) {
      const total = [...matches.values()].reduce((n, m) => n + m.length, 0);
      put(
        filterInfo,
        h('span', {}, t('suites.filterCount', { n: total })),
        h('button', { class: 'underline', onClick: () => { filter.q = ''; filter.priority = ''; filter.tag = ''; qInput.value = ''; prioSel.value = ''; tagFilterSel.value = ''; drawList(); } }, t('suites.clearFilter')),
      );
    }
    if (filtering && [...matches.values()].every((m) => m.length === 0)) list.append(h('p', { class: 'text-sm text-slate-500 dark:text-slate-400' }, t('suites.noMatch')));
    else if (suites.length === 0) list.append(h('p', { class: 'text-sm text-slate-500 dark:text-slate-400' }, t('suites.none')));
    let folder = '';
    for (const s of suites) {
      if (filtering && !(matches.get(s.file)?.length > 0)) continue;
      const dir = s.file.includes('/') ? s.file.slice(0, s.file.lastIndexOf('/')) : '';
      if (dir !== folder) {
        folder = dir;
        if (dir) list.append(h('div', { class: 'mt-3 truncate font-mono text-xs font-semibold text-slate-500 dark:text-slate-400', dir: 'ltr', title: dir }, dir + '/'));
      }
      list.append(suiteCard(s, filtering ? matches.get(s.file) : null));
    }
  };

  /** One suite in the list. Its tags are in an accordion that starts closed, so many tags do not bury the list. */
  const suiteCard = (s, found) => {
    const active = s.file === selected;
    const tags = s.tags ?? [];
    const main = h(
      'button',
      { class: 'block w-full rounded-lg px-3 py-2 text-start', onClick: () => open(s.file) },
      h('div', { class: 'font-medium' }, s.ok ? s.name : s.file),
      h('div', { class: 'truncate font-mono text-xs text-slate-500 dark:text-slate-400', dir: 'ltr' }, s.file.split('/').pop()),
      found
        ? h('ul', { class: 'mt-1 space-y-0.5 text-xs' }, found.map((tc) => h('li', { class: 'flex items-baseline gap-1' }, h('span', { class: 'shrink-0 whitespace-nowrap font-mono font-semibold', dir: 'ltr' }, tc.id), h('span', { class: 'truncate' }, tc.title), tc.priority ? badge(tc.priority, tc.priority === 'critical' || tc.priority === 'high' ? 'red' : 'slate') : null)))
        : null,
      h(
        'div',
        { class: 'mt-1 flex flex-wrap gap-1' },
        getDraft(s.file) !== null ? badge(t('suites.draft'), 'amber') : null,
        s.ok ? badge(t('suites.tests', { n: s.tests.length })) : badge(t('suites.invalidShort'), 'red'),
        s.ok && s.pendingSteps > 0 ? badge(t('suites.pending', { n: s.pendingSteps }), 'amber') : s.ok && s.generated ? badge(t('suites.compiled'), 'green') : s.ok && s.tests.length > 0 ? badge(t('suites.ungenerated', { n: s.ungenerated.length }), 'amber') : null,
      ),
    );
    const box = h('div', { class: 'rounded-lg border text-sm transition-colors ' + (active ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15' : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700') }, main);
    if (tags.length === 0) return box;
    const body = h('div', { class: 'flex flex-wrap gap-1 px-3 pb-2' }, ...tags.map((x) => badge('@' + x, 'blue')));
    const arrow = icon('chevronDown', 'h-4 w-4 shrink-0 transition-transform');
    const toggle = h(
      'button',
      {
        class: 'flex w-full items-center justify-between gap-2 border-t border-slate-200 px-3 py-1.5 text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400',
        onClick: () => {
          if (openTags.has(s.file)) openTags.delete(s.file);
          else openTags.add(s.file);
          sync();
        },
      },
      h('span', {}, t('suites.tagsToggle', { n: tags.length })),
      arrow,
    );
    const sync = () => {
      const shown = openTags.has(s.file);
      body.hidden = !shown;
      // the class "flex" would win over the hidden attribute
      body.classList.toggle('flex', shown);
      arrow.classList.toggle('rotate-180', shown);
      toggle.setAttribute('aria-expanded', String(shown));
    };
    sync();
    box.append(toggle, body);
    return box;
  };

  root.append(
    h(
      'div',
      { class: 'grid gap-4 md:grid-cols-[21rem_1fr]' },
      h('div', { class: 'space-y-3' }, filterBar, h('div', { class: 'flex gap-2' }, h('button', { class: btnPrimary + ' min-w-0 flex-1 truncate', onClick: create }, t('suites.new')), h('button', { class: btnGhost, title: t('import.hint'), onClick: importSuite }, t('import.button'))), list),
      panel,
    ),
  );
  panel.append(emptyPanel());
  await refreshList();
  if (selected) await open(selected).catch(() => undefined);
}
