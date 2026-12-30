// The Run history tab of the Runs page: charts over the past runs, then the runs themselves with their report and traces.
import { api } from '../api.js';
import { barList, columnChart, legend, rateChart, SERIES_FILL, statTile, STATUS_FILL, statusMatrix } from '../charts.js';
import { clear, firstLine, fmtMs, fmtNum, fmtTime, h, put } from '../dom.js';
import { t } from '../i18n.js';
import { badge, btnGhost, card, inputCls, modal, table, toast } from '../ui.js';

const STATUS_TONE = { passed: 'green', failed: 'red', timedOut: 'red', flaky: 'amber', skipped: 'slate' };
const RANGES = [15, 30, 60, 200];
const PAGE = 15;
const muted = 'text-slate-500 dark:text-slate-400';

// Kept while the app is open.
let range = 30;

const pct = (v) => (v === null || v === undefined ? '–' : Math.floor(v * 100) + '%');
const openTrace = async (runId, index) => {
  try {
    await api('/api/trace', { method: 'POST', body: { run: runId, index } });
    toast(t('runs.traceOpened'), 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
};

/** One trace opens right away; with several the user picks the test. */
const chooseTrace = (run) => {
  if (run.traces.length === 1) return openTrace(run.id, 0);
  return modal({
    title: t('history.chooseTrace', { id: run.id }),
    wide: true,
    body: (close) =>
      h(
        'ul',
        { class: 'max-h-[60vh] space-y-1 overflow-auto' },
        run.traces.map((x, i) => h('li', {}, h('button', { type: 'button', class: btnGhost + ' w-full text-start', dir: 'auto', onClick: () => { close(); openTrace(run.id, i); } }, x.testKey + (x.project ? ' [' + x.project + ']' : '')))),
      ),
    buttons: (close) => [h('button', { class: btnGhost, onClick: () => close() }, t('common.cancel'))],
  });
};

const runDetail = async (run, host) => {
  clear(host);
  const { results } = await api('/api/history/run?id=' + run.id);
  host.append(
    table(
      [t('runs.col.test'), t('runs.col.status'), t('runs.col.retries'), t('runs.col.duration'), t('runs.col.error'), t('history.col.trace')],
      results.map((r) => {
        const trace = (run.traces ?? []).findIndex((x) => x.testKey === r.testKey && (x.project ?? '') === (r.project ?? ''));
        return [
          r.testKey + (r.project ? ' [' + r.project + ']' : ''),
          h('span', { class: 'flex items-center gap-1' }, badge(t('status.' + r.status), STATUS_TONE[r.status]), r.healed ? badge(t('status.healed'), 'amber') : null),
          String(r.retries),
          fmtMs(r.durationMs),
          r.errorMessage ? h('span', { class: 'font-mono text-xs' }, (r.errorKind ? r.errorKind + ': ' : '') + firstLine(r.errorMessage)) : '',
          trace >= 0 ? h('button', { type: 'button', class: btnGhost + ' whitespace-nowrap !px-2 !py-0.5 text-xs', onClick: () => openTrace(run.id, trace) }, t('history.openTraceShort')) : '',
        ];
      }),
    ),
  );
};

export function historyView() {
  const el = h('div', { class: 'space-y-4' });
  const charts = h('div', { class: 'space-y-4' });
  const list = h('div', { class: 'space-y-2' });
  const rangeSel = h('select', { class: inputCls, 'aria-label': t('history.range'), onChange: () => { range = Number(rangeSel.value); loadStats().catch((e) => toast(e.message, 'error')); } }, ...RANGES.map((n) => h('option', { value: n, selected: n === range }, t('history.lastN', { n }))));
  let runs = [];
  let shown = PAGE;

  /** Opens a run in the list below the charts (clicking a mark of a chart). */
  const goToRun = (id) => {
    const at = runs.findIndex((r) => r.id === id);
    if (at < 0) return toast(t('history.notListed', { id }), 'info');
    if (at >= shown) { shown = at + 1; drawList(); }
    const row = list.querySelector('[data-run="' + id + '"]');
    if (!row) return;
    row.open = true;
    row.scrollIntoView({ behavior: 'smooth', block: 'start' });
    row.querySelector('summary')?.focus({ preventScroll: true });
  };

  const section = (title, hint, ...children) => card(h('h3', { class: 'text-sm font-semibold' }, title), h('p', { class: 'mb-3 text-xs ' + muted }, hint), ...children);

  const drawStats = (s) => {
    clear(charts);
    const label = (r) => '#' + r.id;
    const head = (r) => '#' + r.id + ' · ' + fmtTime(r.startedAt);
    const sum = s.summary;
    const latest = s.runs.at(-1);
    const before = s.runs.at(-2);
    const delta = latest && before && latest.passRate !== null && before.passRate !== null ? Math.round((latest.passRate - before.passRate) * 100) : null;
    const counts = (r) => [t('runs.passedN', { n: r.passed }), t('runs.failedN', { n: r.failed }), t('runs.flakyN', { n: r.flaky }), t('history.skippedN', { n: r.skipped })];

    put(
      charts,
      h(
        'div',
        { class: 'grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6' },
        statTile(t('history.kpi.latest'), pct(latest?.passRate), delta === null ? null : delta === 0 ? t('history.kpi.noChange') : t(delta > 0 ? 'history.kpi.up' : 'history.kpi.down', { n: Math.abs(delta) })),
        statTile(t('history.kpi.passRate'), pct(sum.passRate), t('history.kpi.ofExecutions', { n: fmtNum(sum.executions) })),
        statTile(t('history.kpi.greenRuns'), sum.greenRuns + ' / ' + sum.runs, t('history.kpi.greenHint')),
        statTile(t('history.kpi.failures'), fmtNum(sum.failures), t('history.kpi.tests', { n: sum.tests })),
        statTile(t('history.kpi.flaky'), String(sum.flakyTests), t('history.kpi.flakyHint')),
        statTile(t('history.kpi.duration'), fmtMs(sum.avgDurationMs), t('history.kpi.perRun')),
      ),
      section(
        t('history.passRate'),
        t('history.passRateHint'),
        rateChart(s.runs.map((r) => ({ value: r.passRate, label: label(r), lines: [head(r), t('history.kpi.passRate') + ': ' + pct(r.passRate)], onClick: () => goToRun(r.id) }))),
      ),
      h(
        'div',
        { class: 'grid gap-4 lg:grid-cols-2' },
        section(
          t('history.results'),
          t('history.resultsHint'),
          columnChart(
            s.runs.map((r) => ({
              label: label(r),
              lines: [head(r), ...counts(r)],
              parts: ['failed', 'flaky', 'passed', 'skipped'].map((k) => ({ value: r[k], fill: STATUS_FILL[k] })),
              onClick: () => goToRun(r.id),
            })),
            (n) => String(Math.round(n)),
          ),
          h('div', { class: 'mt-2' }, legend(['passed', 'failed', 'flaky', 'skipped'].map((k) => [STATUS_FILL[k], t('status.' + k)]))),
        ),
        section(
          t('history.duration'),
          t('history.durationHint'),
          columnChart(
            s.runs.map((r) => ({ label: label(r), lines: [head(r), fmtMs(r.durationMs), t('history.testsN', { n: r.total })], parts: [{ value: r.durationMs, fill: SERIES_FILL }], onClick: () => goToRun(r.id) })),
            fmtMs,
          ),
        ),
      ),
      s.matrix.tests.length
        ? section(
            t('history.matrix'),
            t('history.matrixHint', { n: s.matrix.runIds.length }),
            statusMatrix(
              s.matrix.tests.map((x) => ({
                label: x.testKey,
                cells: x.cells.map((status, i) => (status ? { status, lines: ['#' + s.matrix.runIds[i] + ' · ' + t('status.' + status), x.testKey], onClick: () => goToRun(s.matrix.runIds[i]) } : null)),
              })),
            ),
            h('div', { class: 'mt-3' }, legend(['passed', 'failed', 'flaky', 'skipped'].map((k) => [STATUS_FILL[k], t('status.' + k)]))),
          )
        : null,
      h(
        'div',
        { class: 'grid gap-4 lg:grid-cols-2' },
        section(
          t('history.topFailing'),
          t('history.topFailingHint'),
          s.topFailing.length
            ? barList(s.topFailing.map((x) => ({ label: x.testKey, value: x.failed, text: t('history.failedOf', { n: x.failed, total: x.runs }), fill: STATUS_FILL.failed })))
            : h('p', { class: 'text-sm ' + muted }, t('history.noFailures')),
        ),
        section(t('history.slowest'), t('history.slowestHint'), barList(s.slowest.map((x) => ({ label: x.testKey, value: x.avgMs, text: fmtMs(x.avgMs), lines: [x.testKey, t('history.avgMax', { avg: fmtMs(x.avgMs), max: fmtMs(x.maxMs) })] })))),
        s.errorKinds.length ? section(t('history.errorKinds'), t('history.errorKindsHint'), barList(s.errorKinds.map((x) => ({ label: t('history.kind.' + x.kind), value: x.count, text: fmtNum(x.count) })))) : null,
        s.projects.length > 1
          ? section(
              t('history.browsers'),
              t('history.browsersHint'),
              barList(s.projects.map((x) => ({ label: x.project, value: x.passed / x.executions, text: pct(x.passed / x.executions) + ' · ' + fmtMs(x.avgMs), lines: [x.project, t('history.passedOf', { n: x.passed, total: x.executions }), t('history.avgDuration', { avg: fmtMs(x.avgMs) })] })), 1),
            )
          : null,
      ),
    );
  };

  const runRow = (r) => {
    const detail = h('div', { class: 'mt-2' });
    const off = btnGhost + ' !px-2.5 !py-1 text-xs';
    return h(
      'details',
      { 'data-run': r.id, class: 'scroll-mt-4 rounded-xl border border-slate-200/80 bg-white px-4 py-2.5 shadow-sm shadow-slate-900/5 dark:border-slate-700/70 dark:bg-slate-800/80', onToggle: (e) => e.target.open && !detail.hasChildNodes() && runDetail(r, detail).catch((err) => toast(err.message, 'error')) },
      h(
        'summary',
        { class: 'flex cursor-pointer flex-wrap items-center gap-3 text-sm' },
        h('span', { class: 'font-medium' }, '#' + r.id),
        h('span', { class: muted }, fmtTime(r.startedAt)),
        badge(t('runs.passedN', { n: r.passed }), 'green'),
        r.failed ? badge(t('runs.failedN', { n: r.failed }), 'red') : null,
        r.flaky ? badge(t('runs.flakyN', { n: r.flaky }), 'amber') : null,
        h('span', { class: muted }, fmtMs(r.durationMs) + ' · ' + r.source),
        h(
          'span',
          { class: 'ms-auto flex flex-wrap items-center gap-2' },
          r.report
            ? h('a', { class: off + ' inline-block', href: '/run-report/' + r.id + '/index.html', target: '_blank', rel: 'noopener' }, t('runs.openReport'))
            : h('span', { title: t('history.noReport') }, h('button', { type: 'button', class: off, disabled: true }, t('runs.openReport'))),
          h('span', { title: r.traces.length ? '' : t('history.noTrace') }, h('button', { type: 'button', class: off, disabled: r.traces.length === 0, onClick: (e) => { e.preventDefault(); chooseTrace(r); } }, t('runs.openTrace'))),
        ),
      ),
      detail,
    );
  };

  const drawList = () => {
    const open = new Set([...list.querySelectorAll('details[open]')].map((d) => d.dataset.run));
    clear(list);
    put(
      list,
      h('h3', { class: 'text-sm font-semibold' }, t('history.allRuns')),
      h('p', { class: 'text-xs ' + muted }, t('history.keptHint')),
      runs.slice(0, shown).map(runRow),
      runs.length > shown ? h('button', { type: 'button', class: btnGhost, onClick: () => { shown += PAGE; drawList(); } }, t('history.showMore')) : null,
    );
    for (const d of list.querySelectorAll('details')) if (open.has(d.dataset.run)) d.open = true;
  };

  let latestStats = 0; // an older answer (the range was changed quickly) is dropped
  const loadStats = async () => {
    const mine = ++latestStats;
    const stats = await api('/api/history/stats?runs=' + range);
    if (mine === latestStats) drawStats(stats);
  };

  const load = async () => {
    runs = (await api('/api/history')).runs;
    clear(el);
    if (runs.length === 0) {
      el.append(h('p', { class: 'text-sm ' + muted }, t('runs.noHistory')));
      return;
    }
    el.append(h('div', { class: 'flex flex-wrap items-center justify-between gap-2' }, h('h2', { class: 'text-lg font-semibold' }, t('history.title')), rangeSel), charts, list);
    drawList();
    await loadStats();
  };

  return { el, load };
}
