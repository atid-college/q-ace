import { api } from '../api.js';
import { clear, h, put } from '../dom.js';
import { t } from '../i18n.js';
import { cancelJob, idGrep, onJobChange, startJob, state } from '../jobs.js';
import { historyView } from './history.js';
import { badge, btnGhost, confirmDialog, btnPrimary, card, inputCls, tabBar, toast } from '../ui.js';

const PRIORITIES = ['critical', 'high', 'medium', 'low'];

// Kept while the app is open, so leaving the page and coming back loses nothing.
let tab = 'current';
const selected = new Set(); // keys of the checked test cases
const expanded = new Set(); // suite files whose test cases are shown
const closedFolders = new Set();
const filter = { q: '', priority: '', tags: new Set() };

const keyOf = (s, tc) => s.file + '\n' + tc.id;
const filterActive = () => Boolean(filter.q.trim() || filter.priority || filter.tags.size);
/** The search box takes several terms separated by commas (for example test ids); a test matches any of them. */
const matches = (s, tc) => {
  if (filter.priority && tc.priority !== filter.priority) return false;
  if (filter.tags.size && !(tc.tags ?? []).some((g) => filter.tags.has(g))) return false;
  const terms = filter.q.toLowerCase().split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const text = [tc.id, tc.title, s.name, s.file, ...(tc.tags ?? [])].join('\n').toLowerCase();
  return terms.length === 0 || terms.some((x) => text.includes(x));
};

/** The /api/run selection for these [{suite, tests}] groups. Ids repeat between suites (for example after Duplicate), so each is tied to its spec file. */
const selection = (groups) => {
  const suites = groups.map((g) => g.suite.file);
  if (groups.every((g) => g.tests.length === g.suite.tests.length)) return { suites };
  if (groups.length === 1) return { suites, grep: idGrep(groups[0].tests.map((x) => x.id)) };
  const grep = groups
    .map((g) => '(?<![^ \\\\/])' + g.suite.spec.replace(/\./g, '\\.') + ' .*' + (g.tests.length === g.suite.tests.length ? '' : idGrep(g.tests.map((x) => x.id))))
    .join('|');
  return { suites, grep };
};

export async function runsView(root, cleanup) {
  clear(root);
  const [first, info, { projects }] = await Promise.all([api('/api/suites'), api('/api/info'), api('/api/projects')]);
  let suites = first.suites;
  if (state.status === 'running') tab = 'current';

  // ---- Column 1: the suites folder as a tree with checkboxes ----
  const tree = h('div', { class: 'max-h-[max(36rem,calc(100vh-12rem))] min-h-0 space-y-1 overflow-auto md:max-h-none md:flex-1' });
  const tagBox = h('div', { class: 'flex flex-wrap gap-1' });
  const selectShown = h('input', { type: 'checkbox', class: 'size-4' });
  const clearBtn = h('button', { type: 'button', class: 'ms-auto text-xs underline', onClick: () => { selected.clear(); sync(); } }, t('runs.clearSelection'));
  const qInput = h('input', { class: inputCls + ' w-full', type: 'search', placeholder: t('suites.filterPlaceholder'), 'aria-label': t('suites.filterPlaceholder'), value: filter.q, onInput: () => { filter.q = qInput.value; drawTree(); } });
  const prioritySel = h('select', { class: inputCls + ' w-full', onChange: () => { filter.priority = prioritySel.value; drawTree(); } }, h('option', { value: '' }, t('suites.anyPriority')), ...PRIORITIES.map((p) => h('option', { value: p, selected: filter.priority === p }, p)));

  const okSuites = () => suites.filter((s) => s.ok);
  const shownTests = (s) => (s.ok ? s.tests.filter((tc) => matches(s, tc)) : []);
  const shownKeys = () => okSuites().flatMap((s) => shownTests(s).map((tc) => keyOf(s, tc)));
  /** What a run would execute now: the checked tests, otherwise everything the filter shows. */
  const target = () =>
    okSuites()
      .map((s) => ({ suite: s, tests: selected.size ? s.tests.filter((tc) => selected.has(keyOf(s, tc))) : shownTests(s) }))
      .filter((g) => g.tests.length > 0);

  let syncers = []; // each updates one checkbox to the current selection
  const checkbox = (keys, label) => {
    const box = h('input', { type: 'checkbox', class: 'size-4 shrink-0', 'aria-label': label, disabled: keys.length === 0, onChange: () => { for (const k of keys) box.checked ? selected.add(k) : selected.delete(k); sync(); } });
    syncers.push(() => {
      const n = keys.filter((k) => selected.has(k)).length;
      box.checked = n > 0 && n === keys.length;
      box.indeterminate = n > 0 && n < keys.length;
    });
    return box;
  };

  const suiteNode = (s) => {
    const shown = shownTests(s);
    const open = s.ok && (expanded.has(s.file) || filterActive());
    const toggle = () => { expanded.has(s.file) ? expanded.delete(s.file) : expanded.add(s.file); drawTree(); tree.querySelector('[data-file="' + CSS.escape(s.file) + '"]')?.focus(); };
    return h(
      'div',
      { class: 'rounded-lg border border-slate-200 p-2 dark:border-slate-700' },
      h(
        'div',
        { class: 'flex items-start gap-2' },
        h('span', { class: 'flex h-5 items-center' }, checkbox(shown.map((tc) => keyOf(s, tc)), s.ok ? s.name : s.file)),
        h(
          'button',
          { type: 'button', class: 'min-w-0 flex-1 text-start text-sm', 'data-file': s.file, 'aria-expanded': String(open), disabled: !s.ok, onClick: toggle },
          h('div', { class: 'flex items-center gap-1' }, h('span', { class: 'inline-block w-3 text-slate-400 ' + (open ? '' : 'rtl:-scale-x-100'), 'aria-hidden': 'true' }, open ? '▾' : '▸'), h('span', { class: 'truncate font-mono', dir: 'ltr', title: s.file }, s.file.split('/').pop())),
          h(
            'div',
            { class: 'mt-1 flex flex-wrap items-center gap-1' },
            s.ok ? h('span', { class: 'truncate text-xs text-slate-500 dark:text-slate-400', dir: 'auto' }, s.name) : badge(t('suites.invalidShort'), 'red'),
            s.ok ? badge(t('suites.tests', { n: s.tests.length })) : null,
            s.ok && s.pendingSteps > 0 ? badge(t('suites.pending', { n: s.pendingSteps }), 'amber') : s.ok && !s.generated && s.tests.length > 0 ? badge(t('suites.ungenerated', { n: s.ungenerated.length }), 'amber') : null,
          ),
        ),
      ),
      open
        ? h(
            'ul',
            { class: 'mt-2 space-y-0.5' },
            shown.map((tc) =>
              h(
                'li',
                {},
                h(
                  'label',
                  { class: 'flex cursor-pointer items-start gap-2 rounded px-2 py-1 text-sm hover:bg-slate-100 dark:hover:bg-slate-700' },
                  h('span', { class: 'flex h-5 items-center' }, checkbox([keyOf(s, tc)], tc.id + ' ' + tc.title)),
                  h(
                    'span',
                    { class: 'min-w-0 flex-1' },
                    h('span', { class: 'flex items-baseline gap-2' }, h('span', { class: 'shrink-0 whitespace-nowrap font-mono text-xs font-semibold', dir: 'ltr' }, tc.id), h('span', { class: 'truncate', dir: 'auto', title: tc.title }, tc.title)),
                    h('span', { class: 'flex flex-wrap gap-1' }, tc.priority ? badge(tc.priority, tc.priority === 'critical' || tc.priority === 'high' ? 'red' : 'slate') : null, (tc.tags ?? []).map((g) => badge('@' + g, 'blue'))),
                  ),
                ),
              ),
            ),
          )
        : null,
    );
  };

  const drawTree = () => {
    syncers = [];
    clear(tree);
    const rootDir = { dirs: new Map(), suites: [] };
    for (const s of suites) {
      if (filterActive() && shownTests(s).length === 0) continue;
      let node = rootDir;
      for (const part of s.file.split('/').slice(0, -1)) {
        if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), suites: [] });
        node = node.dirs.get(part);
      }
      node.suites.push(s);
    }
    const folder = (node, path) => [
      [...node.dirs].map(([name, child]) => {
        const dir = path + name + '/';
        return h(
          'details',
          { open: filterActive() || !closedFolders.has(dir), onToggle: (e) => { if (!filterActive()) e.target.open ? closedFolders.delete(dir) : closedFolders.add(dir); } },
          h('summary', { class: 'cursor-pointer font-mono text-xs font-semibold text-slate-500 dark:text-slate-400' }, h('span', { dir: 'ltr' }, name + '/')),
          h('div', { class: 'ms-2 mt-1 space-y-1 border-s border-slate-200 ps-2 dark:border-slate-700' }, folder(child, dir)),
        );
      }),
      node.suites.map(suiteNode),
    ];
    put(tree, folder(rootDir, ''));
    if (!tree.hasChildNodes()) tree.append(h('p', { class: 'text-sm text-slate-500 dark:text-slate-400' }, t(suites.length === 0 ? 'suites.none' : 'suites.noMatch')));
    const all = checkbox(shownKeys(), t('runs.selectShown'));
    selectShown.disabled = all.disabled;
    selectShown.onchange = () => { all.checked = selectShown.checked; all.dispatchEvent(new Event('change')); };
    syncers.push(() => { selectShown.checked = all.checked; selectShown.indeterminate = all.indeterminate; });
    sync();
  };

  const drawTags = () => {
    clear(tagBox);
    for (const x of [...new Set(okSuites().flatMap((s) => s.tests.flatMap((tc) => tc.tags ?? [])))].sort()) {
      const on = filter.tags.has(x);
      tagBox.append(h('button', { type: 'button', dir: 'auto', 'aria-pressed': String(on), class: 'rounded-full px-2.5 py-0.5 text-xs font-medium ' + (on ? 'bg-indigo-600 text-white' : 'bg-sky-100 text-sky-800 hover:bg-sky-200 dark:bg-sky-900 dark:text-sky-100'), onClick: () => { on ? filter.tags.delete(x) : filter.tags.add(x); drawTags(); drawTree(); } }, '@' + x));
    }
  };

  // ---- Column 2: what will run, how, and its output ----
  const projectSel = h('select', { class: inputCls }, h('option', { value: '' }, projects.length > 0 ? t('runs.defaultBrowserList', { list: projects.join(', ') }) : t('runs.defaultBrowser')), ...(projects.length > 1 ? [h('option', { value: 'all' }, t('runs.allBrowsers'))] : []), ...projects.map((x) => h('option', { value: x }, x)));
  if (projects.includes('chromium')) projectSel.value = 'chromium';
  const headed = h('input', { type: 'checkbox', class: 'size-4', checked: true });
  const videoBox = h('input', { type: 'checkbox', class: 'size-4', checked: true });
  const traceBox = h('input', { type: 'checkbox', class: 'size-4', checked: true });
  const modeParallel = h('input', { type: 'radio', name: 'run-mode', class: 'size-4', checked: true });
  const modeSerial = h('input', { type: 'radio', name: 'run-mode', class: 'size-4' });
  const workersInput = h('input', { type: 'number', min: '1', max: '32', step: '1', class: inputCls + ' w-24', placeholder: t('runs.workersAuto'), 'aria-label': t('runs.workers'), title: t('runs.workersHint') });
  const syncMode = () => { workersInput.disabled = modeSerial.checked; };
  modeParallel.onchange = syncMode;
  modeSerial.onchange = syncMode;
  const summary = h('p', { class: 'text-sm text-slate-600 dark:text-slate-300', role: 'status' });
  const runBtn = h('button', { class: btnPrimary, onClick: () => startRun() });
  const compileBtn = h('button', { class: btnGhost, onClick: () => compile() });
  const cancelBtn = h('button', { class: btnGhost, onClick: cancelJob }, t('runs.cancel'));
  const statusBox = h('div', { class: 'flex flex-wrap items-center gap-2 text-sm' });
  const output = h('pre', { class: 'h-[26rem] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-slate-900 p-3 text-xs text-slate-100 md:h-auto md:min-h-0 md:flex-1', dir: 'ltr' });
  const find = { q: '', only: false, at: 0 };
  const findInput = h('input', { class: inputCls + ' min-w-0 flex-1', type: 'search', placeholder: t('runs.findPlaceholder'), 'aria-label': t('runs.findPlaceholder'), onInput: () => { find.q = findInput.value; find.at = 0; drawOutput(true); } });
  const onlyBox = h('input', { type: 'checkbox', class: 'size-4', onChange: () => { find.only = onlyBox.checked; find.at = 0; drawOutput(true); } });
  const findCount = h('span', { class: 'text-xs text-slate-500 dark:text-slate-400', 'aria-live': 'polite' });
  const markCurrent = () => {
    const all = output.querySelectorAll('mark');
    all.forEach((m, i) => { m.className = i === find.at ? 'bg-amber-400 text-slate-900' : 'bg-amber-200/70 text-slate-900'; });
    all[find.at]?.scrollIntoView({ block: 'nearest' });
  };
  const step = (d) => h('button', { type: 'button', class: btnGhost + ' px-2 py-1', 'aria-label': t(d > 0 ? 'runs.findNext' : 'runs.findPrev'), onClick: () => { const n = output.querySelectorAll('mark').length; if (n) { find.at = (find.at + d + n) % n; markCurrent(); } } }, d > 0 ? '▼' : '▲');
  /** Shows the job output; with a search term the matches are highlighted (or only the matching lines are kept). */
  const drawOutput = (fromSearch) => {
    const text = state.output || (state.id ? '' : t('runs.noOutput'));
    const q = find.q.trim().toLowerCase();
    if (!q) { output.textContent = text; findCount.textContent = ''; return; }
    let lines = text.split('\n');
    if (find.only) lines = lines.filter((l) => l.toLowerCase().includes(q));
    const nodes = [];
    let n = 0;
    lines.forEach((line, i) => {
      const low = line.toLowerCase();
      let from = 0;
      for (let at = low.indexOf(q); at !== -1; at = low.indexOf(q, from)) {
        nodes.push(line.slice(from, at), h('mark', {}, line.slice(at, at + q.length)));
        from = at + q.length;
        n++;
      }
      nodes.push(line.slice(from) + (i < lines.length - 1 ? '\n' : ''));
    });
    put(output, nodes);
    findCount.textContent = t('runs.matches', { n });
    if (find.at >= n) find.at = 0;
    if (fromSearch) markCurrent();
    else output.querySelectorAll('mark').forEach((m) => { m.className = 'bg-amber-200/70 text-slate-900'; });
  };
  const extras = h('div', { class: 'flex flex-wrap items-center gap-2' });
  const { el: history, load: loadHistory } = historyView();

  /** The one suite that holds every checked test, if there is one: Compile then works on it alone. */
  const compileFile = () => {
    const groups = selected.size ? target() : [];
    return groups.length === 1 ? groups[0].suite.file : '';
  };

  /** Everything that depends on the selection. */
  function sync() {
    for (const fn of syncers) fn();
    const count = target().reduce((n, g) => n + g.tests.length, 0);
    const mode = selected.size ? 'Selected' : filterActive() ? 'Shown' : 'All';
    summary.textContent = count === 0 && mode !== 'All' ? t('runs.noneSelected') : t('runs.summary.' + mode, { n: count });
    runBtn.textContent = t('runs.run.' + mode, { n: count });
    runBtn.disabled = state.status === 'running' || (mode !== 'All' && count === 0);
    const file = compileFile();
    compileBtn.textContent = file ? t('runs.compileSuite', { file: file.split('/').pop() }) : t('runs.compileAll');
    compileBtn.disabled = state.status === 'running';
    clearBtn.hidden = selected.size === 0;
  }

  const startRun = async () => {
    // Steps that were changed or could not be compiled would fail with an error about compiling: say so before the run, not after.
    const stale = target().filter((g) => g.suite.pendingSteps > 0 || (!g.suite.generated && g.tests.length > 0));
    if (stale.length > 0) {
      const names = (list) => list.map((g) => g.suite.file.split('/').pop()).join(', ');
      // Tests without code are left out of the run; steps not compiled are in the code and fail.
      const missing = stale.filter((g) => g.tests.some((tc) => g.suite.ungenerated?.includes(tc.id)));
      const pending = stale.filter((g) => g.suite.pendingSteps > 0);
      const message = [
        missing.length ? t('runs.missingMsg', { tests: missing.map((g) => `${g.suite.file.split('/').pop()}: ${g.tests.filter((tc) => g.suite.ungenerated.includes(tc.id)).map((tc) => tc.id).join(', ')}`).join('; ') }) : '',
        pending.length ? t('runs.staleMsg', { files: names(pending) }) : '',
      ].filter(Boolean);
      // Only unselected tests of a suite may lack code: nothing to ask then.
      if (message.length && !(await confirmDialog({ title: t(missing.length ? 'runs.missingTitle' : 'runs.staleTitle'), message: message.join(' '), confirmText: t('runs.runAnyway') }))) return false;
    }
    const narrowed = selected.size > 0 || filterActive();
    const count = target().reduce((n, g) => n + g.tests.length, 0);
    return startJob(
      '/api/run',
      { ...(narrowed ? selection(target()) : {}), ...(projectSel.value ? { project: projectSel.value } : {}), ...(headed.checked ? { headed: true } : {}), ...(traceBox.checked ? { trace: true } : {}), ...(videoBox.checked ? { video: true } : {}), ...(modeSerial.checked ? { sequential: true } : workersInput.value ? { workers: Number(workersInput.value) } : {}) },
      'run',
      narrowed ? 'run ' + count + ' tests' : 'run',
    );
  };
  const compile = () => {
    const file = compileFile();
    return startJob('/api/compile', file ? { suite: file } : {}, 'compile', file ? 'compile ' + file : 'compile');
  };

  /** Reads the suites again (after a compile their state changes) and drops checks of tests that are gone. */
  const reload = async () => {
    suites = (await api('/api/suites')).suites;
    const keys = new Set(okSuites().flatMap((s) => s.tests.map((tc) => keyOf(s, tc))));
    for (const k of selected) if (!keys.has(k)) selected.delete(k);
    drawTags();
    drawTree();
  };

  const render = (what) => {
    cancelBtn.hidden = state.status !== 'running';
    clear(statusBox);
    if (state.id) {
      const tone = state.status === 'running' ? 'blue' : state.status === 'passed' ? 'green' : state.status === 'cancelled' ? 'slate' : 'red';
      statusBox.append(badge(t('job.state.' + state.status), tone), h('span', { class: 'font-mono text-xs text-slate-500 dark:text-slate-400', dir: 'ltr' }, state.title));
    }
    drawOutput(false);
    if (what !== 'status' && !find.q.trim()) output.scrollTop = output.scrollHeight;
    sync();
    if (what === 'status' && state.status !== 'running') {
      loadHistory();
      loadExtras();
      if (state.kind === 'compile') reload().catch((e) => toast(e.message, 'error'));
    }
  };

  const loadExtras = async () => {
    const [i, { traces }] = await Promise.all([api('/api/info'), api('/api/traces')]);
    clear(extras);
    if (i.hasReport) extras.append(h('a', { class: btnGhost + ' inline-block', href: '/report/index.html', target: '_blank', rel: 'noopener' }, t('runs.openReport')));
    if (traces.length === 0) extras.append(h('span', { class: 'text-xs text-slate-500 dark:text-slate-400' }, t('runs.noTraces')));
    else {
      const sel = h('select', { class: inputCls + ' max-w-xs', dir: 'ltr' }, ...traces.map((p) => h('option', { value: p }, p)));
      extras.append(
        sel,
        h(
          'button',
          {
            class: btnGhost,
            onClick: async () => {
              await api('/api/trace', { method: 'POST', body: { path: sel.value } }).catch((e) => toast(e.message, 'error'));
              toast(t('runs.traceOpened'), 'info');
            },
          },
          t('runs.openTrace'),
        ),
      );
    }
  };

  const warn = (key) => h('p', { class: 'mt-2 text-xs text-amber-700 dark:text-amber-400' }, t(key));
  const currentView = h(
    'div',
    { class: 'grid items-start gap-4 md:h-[calc(100vh-14.5rem)] md:min-h-[30rem] md:grid-cols-[24rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:items-stretch' },
    h(
      'div',
      { class: 'flex min-h-0 flex-col rounded-xl border border-slate-200/80 bg-white p-5 shadow-sm shadow-slate-900/5 dark:border-slate-700/70 dark:bg-slate-800/80' },
      h('h2', { class: 'mb-3 text-lg font-semibold' }, t('nav.suites')),
      h('div', { class: 'flex min-h-0 flex-col gap-2 md:flex-1' }, qInput, prioritySel, tagBox, h('div', { class: 'flex items-center gap-2 px-2 text-sm' }, h('label', { class: 'flex items-center gap-2' }, selectShown, t('runs.selectShown')), clearBtn), tree),
    ),
    h(
      'div',
      { class: 'flex min-h-0 min-w-0 flex-col gap-4' },
      card(
        h('div', { class: 'flex flex-wrap items-center gap-3' }, runBtn, compileBtn, cancelBtn, summary),
        h(
          'div',
          { class: 'mt-4 flex flex-wrap items-center gap-4 border-t border-slate-200 pt-3 text-sm dark:border-slate-700' },
          h('label', { class: 'flex items-center gap-2' }, t('runs.browser'), projectSel),
          h('label', { class: 'flex items-center gap-2' }, headed, t('runs.headed')),
          h('label', { class: 'flex items-center gap-2', title: t('runs.traceHint') }, traceBox, t('runs.trace')),
          h('label', { class: 'flex items-center gap-2', title: t('runs.videoHint') }, videoBox, t('runs.video')),
        ),
        h(
          'div',
          { class: 'mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm', role: 'radiogroup', 'aria-label': t('runs.mode') },
          h('span', { class: 'font-medium' }, t('runs.mode')),
          h('label', { class: 'flex items-center gap-2' }, modeParallel, t('runs.modeParallel'), workersInput, h('span', { class: 'text-xs text-slate-500 dark:text-slate-400' }, t('runs.workersUnit'))),
          h('label', { class: 'flex items-center gap-2', title: t('runs.sequentialHint') }, modeSerial, t('runs.modeSerial')),
        ),
        projects.length === 0 ? warn('runs.noProjects') : null,
        info.llm.ready ? null : warn('runs.noLlm'),
      ),
      h(
        'div',
        { class: 'flex min-h-0 flex-col rounded-xl border border-slate-200/80 bg-white p-5 shadow-sm shadow-slate-900/5 dark:border-slate-700/70 dark:bg-slate-800/80 md:flex-1' },
        statusBox,
        h('div', { class: 'mt-2 flex flex-wrap items-center gap-2 text-sm' }, findInput, h('label', { class: 'flex items-center gap-2' }, onlyBox, t('runs.onlyMatching')), step(-1), step(1), findCount),
        h('div', { class: 'mt-2 flex min-h-0 flex-col md:flex-1' }, output),
        h('div', { class: 'mt-3 flex shrink-0 flex-wrap items-center gap-2' }, extras),
      ),
    ),
  );
  const tabs = tabBar([['current', t('runs.tabCurrent')], ['history', t('runs.tabHistory')]], (name) => {
    tab = name;
    currentView.classList.toggle('hidden', name !== 'current');
    history.classList.toggle('hidden', name !== 'history');
  });

  root.append(h('div', { class: 'space-y-4' }, tabs.el, currentView, history));
  tabs.select(tab);
  syncMode();
  drawTags();
  drawTree();
  const off = onJobChange(render);
  cleanup(off);
  render('start');
  await Promise.all([loadHistory(), loadExtras()]);
}
