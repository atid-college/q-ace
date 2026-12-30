import { api } from '../api.js';
import { clear, fmtTime, h } from '../dom.js';
import { t } from '../i18n.js';
import { onJobChange, postOverwriting, startJob, state } from '../jobs.js';
import { badge, btnGhost, btnPrimary, card, confirmDialog, inputCls, toast } from '../ui.js';

const TONE = { 'healed-fallback': 'green', 'healed-llm': 'green', unresolved: 'red', 'blocked-assertion': 'amber', skipped: 'slate' };

const keyOf = (f) => ({ testId: f.testId, stepIndex: f.stepIndex });

function diff(f) {
  if (!f.before || !f.after) return null;
  return h(
    'pre',
    { class: 'mt-2 overflow-auto rounded-md bg-slate-100 p-2 text-xs dark:bg-slate-900', dir: 'ltr' },
    f.before.map((l) => h('div', { class: 'text-red-700 dark:text-red-400' }, '- ' + l)),
    f.after.map((l) => h('div', { class: 'text-emerald-700 dark:text-emerald-400' }, '+ ' + l)),
  );
}

export async function healingView(root, cleanup) {
  clear(root);
  const body = h('div', { class: 'space-y-3' });
  const runBtn = h('button', { class: btnPrimary, onClick: () => start() }, t('heal.run'));
  // Which tests to look into: the ones that failed last time (default), a chosen few of those, or everything.
  const scopes = {
    failed: h('input', { type: 'radio', name: 'heal-scope', class: 'size-4', checked: true }),
    selected: h('input', { type: 'radio', name: 'heal-scope', class: 'size-4' }),
    all: h('input', { type: 'radio', name: 'heal-scope', class: 'size-4' }),
  };
  const scope = () => Object.keys(scopes).find((k) => scopes[k].checked);
  const pickBox = h('div', { class: 'mt-2 max-h-56 space-y-1 overflow-auto rounded-md border border-slate-200 p-2 text-sm dark:border-slate-700' });
  const picks = new Map(); // "file\ntestId" -> checkbox
  let candidates = [];
  const { projects } = await api('/api/projects');
  const projectSel = h('select', { class: inputCls }, h('option', { value: '' }, t('heal.browserDefault')), ...projects.map((x) => h('option', { value: x }, x)));
  if (projects.includes('chromium')) projectSel.value = 'chromium';
  const drawPicks = () => {
    pickBox.hidden = scope() !== 'selected';
    clear(pickBox);
    picks.clear();
    if (candidates.length === 0) pickBox.append(h('p', { class: 'text-slate-500 dark:text-slate-400' }, t('heal.noCandidates')));
    for (const c of candidates) {
      const box = h('input', { type: 'checkbox', class: 'size-4 shrink-0', checked: true, 'aria-label': c.testId });
      picks.set(c.file + '\n' + c.testId, box);
      pickBox.append(h('label', { class: 'flex cursor-pointer items-baseline gap-2' }, box, h('span', { class: 'font-mono text-xs font-semibold', dir: 'ltr' }, c.testId), badge(c.kind, c.kind === 'locator' ? 'blue' : 'slate'), h('span', { class: 'min-w-0 flex-1 truncate font-mono text-xs text-slate-500 dark:text-slate-400', dir: 'ltr', title: c.message }, c.message)));
    }
  };
  for (const k of Object.keys(scopes)) scopes[k].onchange = drawPicks;
  const start = async () => {
    const body = { scope: scope(), ...(projectSel.value ? { project: projectSel.value } : {}) };
    if (body.scope === 'selected') {
      body.tests = candidates.filter((c) => picks.get(c.file + '\n' + c.testId)?.checked).map((c) => ({ file: c.file, testId: c.testId }));
      if (body.tests.length === 0) return toast(t('heal.pickNone'), 'error');
    }
    if (body.scope === 'all' && !(await confirmDialog({ title: t('heal.allTitle'), message: t('heal.allMsg'), confirmText: t('heal.run') }))) return;
    startJob('/api/heal/run', body, 'heal', 'heal');
  };
  // Live progress of the heal run (it runs every test first, so it can take minutes: without this the page looks idle).
  const statusBox = h('div', { class: 'mt-3 flex flex-wrap items-center gap-2 text-sm' });
  const spinner = h('span', { class: 'inline-block size-4 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent', 'aria-hidden': 'true' });
  const working = h('span', { class: 'text-slate-600 dark:text-slate-300', role: 'status' });
  let startedAt = Date.now();
  let timer;
  const output = h('pre', { class: 'mt-2 max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-slate-900 p-3 text-xs text-slate-100', dir: 'ltr' });
  const progress = h('div', { hidden: true }, statusBox, output);
  const info = await api('/api/info');

  const decide = async (items, decision) => {
    try {
      if (!(await postOverwriting('/api/heal/decide', { items, decision }))) return;
      toast(t(decision === 'approve' ? 'heal.approved' : 'heal.rejected'), decision === 'approve' ? 'ok' : 'info');
      await load();
    } catch (e) {
      toast(e.status === 409 ? t('job.busy') : e.message, 'error');
    }
  };

  const approveAll = async (pending) => {
    const yes = await confirmDialog({ title: t('heal.approveAllTitle'), message: t('heal.approveAllMsg', { n: pending.length }), confirmText: t('heal.approve') });
    if (yes) decide(pending.map(keyOf), 'approve');
  };

  const rejectAll = async (pending) => {
    const yes = await confirmDialog({ title: t('heal.rejectAllTitle'), message: t('heal.rejectAllMsg', { n: pending.length }), confirmText: t('heal.reject') });
    if (yes) decide(pending.map(keyOf), 'reject');
  };

  async function load() {
    const { report } = await api('/api/heal');
    clear(body);
    if (!report) {
      body.append(card(h('p', { class: 'text-slate-500 dark:text-slate-400' }, t('heal.none'))));
      return;
    }
    const pending = report.findings.filter((f) => f.patch && !f.applied && !f.rejected);
    body.append(
      h(
        'div',
        { class: 'flex flex-wrap items-center gap-3 text-sm' },
        h('span', { class: 'text-slate-500 dark:text-slate-400' }, t('heal.lastRun', { time: fmtTime(report.createdAt) })),
        h('a', { class: btnGhost + ' inline-block', href: '/heal-report', target: '_blank', rel: 'noopener' }, t('heal.htmlReport')),
        pending.length > 1 ? h('button', { class: btnPrimary, onClick: () => approveAll(pending) }, t('heal.approveAll', { n: pending.length })) : null,
        pending.length > 1 ? h('button', { class: btnGhost, onClick: () => rejectAll(pending) }, t('heal.rejectAll', { n: pending.length })) : null,
      ),
    );
    if (report.findings.length === 0) body.append(card(h('p', {}, t('heal.nothing'))));
    for (const f of report.findings) {
      const canApprove = f.patch && !f.applied; // a rejected proposal can still be approved later
      const canReject = canApprove && !f.rejected;
      body.append(
        card(
          h(
            'div',
            { class: 'flex flex-wrap items-center gap-2' },
            h('strong', {}, f.testId),
            f.stepTitle ? h('span', { class: 'text-sm text-slate-500 dark:text-slate-400' }, t('heal.step', { n: f.stepIndex, title: f.stepTitle })) : null,
            badge(t('heal.status.' + f.status), TONE[f.status]),
            f.inRun ? badge(t('heal.inRun'), 'blue') : null,
            f.applied ? badge(t('heal.applied'), 'green') : null,
            f.rejected ? badge(t('heal.rejectedBadge'), 'slate') : null,
          ),
          h('p', { class: 'mt-1 text-sm' }, f.reason),
          h('p', { class: 'mt-1 font-mono text-xs text-slate-500 dark:text-slate-400' }, f.kind + ': ' + f.error),
          f.status === 'blocked-assertion' ? h('p', { class: 'mt-1 text-xs text-amber-700 dark:text-amber-400' }, t('heal.blockedNote')) : null,
          diff(f),
          canApprove
            ? h(
                'div',
                { class: 'mt-3 flex gap-2' },
                h('button', { class: btnPrimary, onClick: () => decide([keyOf(f)], 'approve') }, t('heal.approve')),
                canReject ? h('button', { class: btnGhost, onClick: () => decide([keyOf(f)], 'reject') }, t('heal.reject')) : null,
              )
            : null,
        ),
      );
    }
  }

  const render = (what) => {
    runBtn.disabled = state.status === 'running';
    const mine = state.id && state.kind === 'heal';
    progress.hidden = !mine;
    if (mine) {
      clear(statusBox);
      statusBox.append(badge(t('job.state.' + state.status), state.status === 'running' ? 'blue' : state.status === 'passed' ? 'green' : state.status === 'cancelled' ? 'slate' : 'red'));
      output.textContent = state.output;
      output.scrollTop = output.scrollHeight;
      clearInterval(timer);
      if (state.status === 'running') {
        if (what === 'start') startedAt = Date.now();
        const tick = () => { working.textContent = t('heal.working', { s: Math.round((Date.now() - startedAt) / 1000) }); };
        tick();
        timer = setInterval(tick, 1000);
        statusBox.append(spinner, working);
      }
    }
    if (what === 'status' && state.kind === 'heal' && state.status !== 'running') load();
  };
  cleanup(onJobChange(render));
  cleanup(() => clearInterval(timer));
  render('start');
  root.append(
    h(
      'div',
      { class: 'space-y-4' },
      card(
        h('h2', { class: 'mb-1 text-lg font-semibold' }, t('heal.title')),
        h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('heal.intro')),
        h(
          'div',
          { class: 'mb-3 space-y-2 text-sm', role: 'radiogroup', 'aria-label': t('heal.scope') },
          h('div', { class: 'font-medium' }, t('heal.scope')),
          h('label', { class: 'flex items-center gap-2' }, scopes.failed, t('heal.scopeFailed')),
          h('label', { class: 'flex items-center gap-2' }, scopes.selected, t('heal.scopeChoose')),
          pickBox,
          h('label', { class: 'flex items-center gap-2' }, scopes.all, t('heal.scopeAll')),
          h('label', { class: 'flex items-center gap-2 pt-1' }, t('runs.browser'), projectSel),
        ),
        h('div', { class: 'flex items-center gap-3' }, runBtn, info.llm.ready ? null : h('span', { class: 'text-xs text-amber-700 dark:text-amber-400' }, t('heal.noLlm'))),
        progress,
      ),
      body,
    ),
  );
  api('/api/heal/candidates').then((r) => { candidates = r.tests; drawPicks(); }).catch(() => drawPicks());
  await load();
}
