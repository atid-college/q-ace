import { api } from '../api.js';
import { clear, firstLine, fmtMs, h } from '../dom.js';
import { lang, t } from '../i18n.js';
import { badge, btnGhost, btnPrimary, card, inputCls, sparkline, table, toast } from '../ui.js';

const CAT_TONE = { 'product-bug': 'red', 'test-bug': 'amber', environment: 'blue', flaky: 'amber', data: 'blue', unknown: 'slate' };
const GRADE_TONE = { A: 'green', B: 'green', C: 'amber', D: 'amber', F: 'red' };

export async function insightsView(root) {
  clear(root);
  const info = await api('/api/info');
  const out = h('div', { class: 'space-y-4' });
  const runsSel = h('select', { class: inputCls }, ...[1, 3, 5, 10].map((n) => h('option', { value: n }, t('insights.runsN', { n }))));
  const llmBtn = h('button', { class: btnPrimary, disabled: !info.llm.ready, title: info.llm.ready ? '' : t('insights.noLlm') }, t('insights.withLlm'));
  const llmHint = info.llm.ready ? null : h('span', { class: 'text-xs text-amber-700 dark:text-amber-400' }, t('insights.noLlmHint'), ' ', h('a', { href: '#/settings', class: 'underline' }, t('nav.settings')));

  // `i` is the analysis without an LLM (always shown); `l` is the LLM's verdict on the same clusters, shown in its own card.
  const draw = (i, l) => {
    clear(out);
    if (i.runs.length === 0) {
      out.append(card(h('p', { class: 'text-slate-500 dark:text-slate-400' }, t('insights.noHistory'))));
      return;
    }
    out.append(card(h('p', { class: 'text-sm' }, t('insights.summary', { runs: i.runs.length, tests: i.totals.tests, failed: i.totals.failed, flaky: i.totals.flaky }))));

    if (l?.llm) {
      const judged = l.clusters.filter((c) => c.cause || c.recommendation);
      out.append(
        h(
          'div',
          { id: 'llm-report', class: 'rounded-xl border border-indigo-300 bg-indigo-50/70 p-5 shadow-sm dark:border-indigo-500/40 dark:bg-indigo-500/10' },
          h('h2', { class: 'text-lg font-semibold' }, t('insights.llmReport')),
          h('p', { class: 'mb-3 text-xs text-slate-500 dark:text-slate-400' }, t('insights.llmNote', { model: l.llm.model, input: l.llm.inputTokens, output: l.llm.outputTokens })),
          l.clusters.length === 0
            ? h('p', { class: 'text-sm' }, t('insights.allGreen'))
            : judged.length === 0
              ? h(
                  'div',
                  { class: 'text-sm text-amber-700 dark:text-amber-300' },
                  h('p', {}, t('insights.llmEmpty')),
                  l.llm.unmatchedReply ? h('details', { class: 'mt-2' }, h('summary', { class: 'cursor-pointer' }, t('insights.rawReply')), h('pre', { class: 'mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-white/70 p-2 font-mono text-xs text-slate-800 dark:bg-slate-900/60 dark:text-slate-200', dir: 'ltr' }, l.llm.unmatchedReply)) : null,
                )
              : h(
                  'ol',
                  { class: 'space-y-3' },
                  judged.map((c) =>
                    h(
                      'li',
                      { class: 'text-sm' },
                      h('div', { class: 'flex flex-wrap items-center gap-2' }, badge(t('category.' + c.category), CAT_TONE[c.category]), h('span', { class: 'font-medium' }, c.tests.slice(0, 3).join(', ') + (c.tests.length > 3 ? ', ...' : ''))),
                      c.cause ? h('p', { class: 'mt-1' }, h('strong', {}, t('insights.cause') + ': '), c.cause) : null,
                      c.recommendation ? h('p', { class: 'mt-1' }, h('strong', {}, t('insights.recommendation') + ': '), c.recommendation) : null,
                    ),
                  ),
                ),
        ),
      );
    }

    const clusters = h('div', { class: 'space-y-3' });
    if (i.clusters.length === 0) clusters.append(h('p', { class: 'text-sm' }, t('insights.allGreen')));
    else clusters.append(h('p', { class: 'text-xs text-slate-500 dark:text-slate-400' }, t('insights.guessNote')));
    i.clusters.forEach((c, n) =>
      clusters.append(
        h(
          'div',
          { class: 'rounded-md border border-slate-200 p-3 dark:border-slate-700' },
          h('div', { class: 'flex flex-wrap items-center gap-2' }, h('strong', {}, n + 1 + '.'), badge(t('category.' + c.category), CAT_TONE[c.category]), h('span', { class: 'text-sm' }, t('insights.cluster', { count: c.count, tests: c.tests.length, kind: c.kind }))),
          h('p', { class: 'mt-1 text-sm' }, t('insights.testsLabel') + ': ' + c.tests.slice(0, 8).join(', ') + (c.tests.length > 8 ? ', ...' : '')),
          h('p', { class: 'mt-1 font-mono text-xs text-slate-600 dark:text-slate-300' }, firstLine(c.representative.message)),
        ),
      ),
    );
    out.append(card(h('h2', { class: 'mb-2 text-lg font-semibold' }, t('insights.clusters')), clusters));

    if (i.flaky.length > 0) {
      out.append(
        card(
          h('h2', { class: 'mb-2 text-lg font-semibold' }, t('insights.flaky')),
          table(
            [t('runs.col.test'), t('insights.grade'), t('insights.runs'), t('insights.failed'), t('insights.retried'), t('insights.flips'), t('insights.why')],
            i.flaky.map((f) => [f.testKey, badge(f.grade, GRADE_TONE[f.grade]), String(f.runs), String(f.failed), String(f.retried), String(f.flips), f.reasons.map((r) => t('insights.reason.' + r)).join('; ')]),
          ),
        ),
      );
    }

    out.append(
      card(
        h('h2', { class: 'mb-2 text-lg font-semibold' }, t('insights.trends')),
        h('div', { class: 'flex items-center gap-3 text-sm' }, h('span', {}, t('insights.passRate')), sparkline(i.trend.map((p) => p.passRate), t('insights.passRate')), h('span', {}, i.trend.map((p) => Math.round(p.passRate * 100) + '%').slice(-5).join(' → '))),
        i.newFailures.length ? h('p', { class: 'mt-2 text-sm' }, h('strong', {}, t('insights.newFailures') + ': '), i.newFailures.join(', ')) : null,
        i.fixed.length ? h('p', { class: 'mt-1 text-sm' }, h('strong', {}, t('insights.fixed') + ': '), i.fixed.join(', ')) : null,
        i.healedInRun?.length ? h('p', { class: 'mt-1 text-sm' }, h('strong', {}, t('insights.healedInRun') + ': '), i.healedInRun.map((x) => x.testKey).join(', ')) : null,
        i.slowest.length ? h('p', { class: 'mt-1 text-sm' }, h('strong', {}, t('insights.slowest') + ': '), i.slowest.map((s) => s.testKey + (s.project ? ' [' + s.project + ']' : '') + ' (' + fmtMs(s.durationMs) + ')').join(', ')) : null,
      ),
    );
  };

  let latest = 0; // answers of older requests (for example after changing the number of runs quickly) are dropped
  const load = async (withLlm) => {
    const mine = ++latest;
    const q = '?lang=' + lang + '&runs=' + runsSel.value;
    try {
      const base = await api('/api/insights' + q);
      const verdict = withLlm ? await api('/api/insights/llm' + q, { method: 'POST' }) : undefined;
      if (mine !== latest) return;
      draw(base, verdict);
      if (verdict) out.querySelector('#llm-report')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (verdict) toast(base.runs.length === 0 ? t('insights.nothingToAnalyze') : t('insights.analyzed'), base.runs.length === 0 ? 'info' : 'ok');
    } catch (e) {
      toast(e.status === 409 ? t('insights.noLlm') : e.message, 'error');
    }
  };
  llmBtn.addEventListener('click', async () => {
    llmBtn.disabled = true;
    llmBtn.textContent = t('insights.analyzing');
    await load(true);
    llmBtn.textContent = t('insights.withLlm');
    llmBtn.disabled = !info.llm.ready;
  });
  runsSel.addEventListener('change', () => load(false));

  root.append(
    h(
      'div',
      { class: 'space-y-4' },
      card(
        h('h2', { class: 'mb-1 text-lg font-semibold' }, t('insights.title')),
        h('p', { class: 'mb-3 text-sm text-slate-600 dark:text-slate-300' }, t('insights.intro')),
        h('div', { class: 'flex flex-wrap items-center gap-3' }, runsSel, h('button', { class: btnGhost, onClick: () => load(false) }, t('insights.refresh')), llmBtn, llmHint),
      ),
      out,
    ),
  );
  await load(false);
}
