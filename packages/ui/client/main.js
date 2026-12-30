import { api } from './api.js';
import { clear, h } from './dom.js';
import { hasUnsaved, setLeaveGuard } from './guard.js';
import { initI18n, lang, setLang, t } from './i18n.js';
import { onJobChange, reattach, state } from './jobs.js';
import { btnGhost, confirmDialog, icon, iconBtn, toast } from './ui.js';
import { docsView } from './views/docs.js';
import { healingView } from './views/healing.js';
import { insightsView } from './views/insights.js';
import { runsView } from './views/runs.js';
import { settingsView } from './views/settings.js';
import { suitesView } from './views/suites.js';
import { usageView } from './views/usage.js';

const VIEWS = {
  suites: { label: 'nav.suites', render: suitesView },
  runs: { label: 'nav.runs', render: runsView },
  healing: { label: 'nav.healing', render: healingView },
  insights: { label: 'nav.insights', render: insightsView },
  usage: { label: 'nav.usage', render: usageView },
  docs: { label: 'nav.docs', render: docsView, hidden: true }, // opened with the book icon
  settings: { label: 'nav.settings', render: settingsView, hidden: true }, // opened with the gear icon, not a text tab
};

const THEME_KEY = 'q-ace.theme';
const applyTheme = () => {
  const saved = localStorage.getItem(THEME_KEY);
  const dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.classList.toggle('dark', dark);
  return dark;
};

const app = document.getElementById('app');
let cleanups = [];
let info = null;

const current = () => {
  const name = location.hash.replace(/^#\/?/, '');
  return name in VIEWS ? name : 'suites';
};

async function show() {
  for (const fn of cleanups) fn();
  cleanups = [];
  setLeaveGuard(null);
  clear(app);
  const active = current();
  const dark = document.documentElement.classList.contains('dark');
  // A running job can be left and found again: the badge opens the page that shows its output.
  const jobBadge = h('a', { class: 'animate-pulse rounded-full bg-sky-600 px-2.5 py-0.5 text-xs font-medium text-white', href: '#/runs', hidden: true });
  const syncJob = () => {
    jobBadge.hidden = state.status !== 'running';
    jobBadge.href = state.kind === 'heal' ? '#/healing' : '#/runs';
    jobBadge.textContent = t('job.runningBadge', { title: state.title });
  };
  cleanups.push(onJobChange(syncJob));
  syncJob();

  const nav = h(
    'nav',
    { class: 'flex flex-wrap gap-1', 'aria-label': 'main' },
    Object.entries(VIEWS).filter(([, v]) => !v.hidden).map(([name, v]) =>
      h('a', { href: '#/' + name, class: 'rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ' + (name === active ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-600/30' : 'text-slate-600 hover:bg-slate-900/5 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-white/10 dark:hover:text-white'), 'aria-current': name === active ? 'page' : false }, t(v.label)),
    ),
  );
  const header = h(
    'header',
    { class: 'sticky top-0 z-40 border-b border-slate-200/70 bg-white/75 backdrop-blur-md dark:border-slate-700/60 dark:bg-slate-900/70' },
    h(
      'div',
      { class: 'page-w flex flex-wrap items-center gap-4 py-3' },
      h('h1', { class: 'bg-gradient-to-r from-indigo-600 to-sky-500 bg-clip-text text-xl font-extrabold tracking-tight text-transparent dark:from-indigo-400 dark:to-sky-300' }, t('app.title')),
      nav,
      h('span', { class: 'ms-auto' }, jobBadge),
      h(
        'a',
        { href: '#/docs', title: t('nav.docs'), 'aria-label': t('nav.docs'), 'aria-current': active === 'docs' ? 'page' : false, class: btnGhost + ' !px-2.5 ' + (active === 'docs' ? '!border-indigo-500 !text-indigo-600 dark:!text-indigo-300' : '') },
        icon('book'),
      ),
      h(
        'a',
        { href: '#/settings', title: t('nav.settings'), 'aria-label': t('nav.settings'), 'aria-current': active === 'settings' ? 'page' : false, class: btnGhost + ' !px-2.5 ' + (active === 'settings' ? '!border-indigo-500 !text-indigo-600 dark:!text-indigo-300' : '') },
        icon('settings'),
      ),
      iconBtn('globe', t('lang.switch'), async () => { if (!(await mayLeave())) return; await setLang(lang === 'he' ? 'en' : 'he'); show(); }),
      iconBtn(dark ? 'sun' : 'moon', t('theme.toggle'), async () => { if (!(await mayLeave())) return; localStorage.setItem(THEME_KEY, dark ? 'light' : 'dark'); applyTheme(); show(); }),
    ),
  );
  const main = h('main', { class: 'page-w py-6' });
  const footer = h('footer', { class: 'page-w pb-8 text-xs text-slate-500 dark:text-slate-400', dir: 'ltr' }, info ? info.cwd + (info.version ? '  ·  q-ace ' + info.version : '') : '');
  app.append(header, main, footer);
  try {
    await VIEWS[active].render(main, (fn) => cleanups.push(fn));
  } catch (e) {
    toast(e.message, 'error');
  }
}

await initI18n();
applyTheme();
info = await api('/api/info').catch(() => null);
await reattach();
/** True when nothing is unsaved, or the user agrees to lose it (styled dialog, Cancel has the focus). */
async function mayLeave() {
  if (!hasUnsaved()) return true;
  const yes = await confirmDialog({ title: t('leave.title'), message: t('leave.message'), confirmText: t('leave.confirm'), danger: true });
  if (yes) setLeaveGuard(null);
  return yes;
}

// Going to another page with unsaved changes: put the address back, ask, and only then move on.
let shownHash = location.hash;
let restoring = false;
window.addEventListener('hashchange', async () => {
  if (restoring) {
    restoring = false;
    return;
  }
  const target = location.hash;
  if (hasUnsaved()) {
    restoring = true;
    location.hash = shownHash;
    if (!(await mayLeave())) return;
    location.hash = target; // the guard is gone now, so this one shows the page
    return;
  }
  shownHash = target;
  show();
});
await show();
