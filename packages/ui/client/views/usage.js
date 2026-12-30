import { api } from '../api.js';
import { clear, fmtNum, fmtUsd, h } from '../dom.js';
import { t } from '../i18n.js';
import { badge, btnDanger, btnGhost, btnPrimary, card, confirmDialog, inputCls, table, toast } from '../ui.js';

const stat = (label, value) => card(h('div', { class: 'text-sm text-slate-500 dark:text-slate-400' }, label), h('div', { class: 'mt-1 text-2xl font-semibold' }, value));

// Kept while the app is open, so moving between pages does not lose the filter. Either a quick choice (`last`) or two dates
// ("YYYY-MM-DD" or empty).
const range = { from: '', to: '', last: '' };
/** The quick choices, as the moment each one starts: today from midnight, the others a number of hours back from now. */
const hoursAgo = (n) => new Date(Date.now() - n * 3600_000);
const LAST = { today: () => new Date(new Date().setHours(0, 0, 0, 0)), day: () => hoursAgo(24), week: () => hoursAgo(7 * 24), month: () => hoursAgo(30 * 24) };

/** The start of a day in the user's time zone, `plus` days later. */
const dayStart = (day, plus = 0) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + plus).toISOString();
};

export async function usageView(root) {
  const query = new URLSearchParams();
  if (range.last) query.set('from', LAST[range.last]().toISOString());
  if (range.from) query.set('from', dayStart(range.from));
  if (range.to) query.set('to', dayStart(range.to, 1)); // the "to" day is included
  const filtered = Boolean(range.from || range.to || range.last);
  const u = await api('/api/usage' + (filtered ? '?' + query : ''));
  clear(root);
  const empty = u.calls === 0 && !u.saved;

  const dateInput = (key) => {
    const input = h('input', { class: inputCls + ' mt-1 block', type: 'date', value: range[key] });
    input.addEventListener('change', () => {
      range[key] = input.value;
      range.last = '';
      usageView(root);
    });
    return h('label', { class: 'block text-sm' }, t('usage.' + key), input);
  };
  const showAll = () => {
    range.from = range.to = range.last = '';
    usageView(root);
  };
  const quick = (key) =>
    h(
      'button',
      {
        type: 'button',
        class: range.last === key ? btnPrimary : btnGhost,
        'aria-pressed': String(range.last === key),
        onClick: () => {
          range.from = range.to = '';
          range.last = key;
          usageView(root);
        },
      },
      t('usage.last.' + key),
    );
  const reset = async () => {
    if (!(await confirmDialog({ title: t('usage.resetTitle'), message: t('usage.resetMessage'), confirmText: t('usage.reset'), danger: true }))) return;
    try {
      await api('/api/usage', { method: 'DELETE' });
    } catch (e) {
      toast(e.message, 'error');
      return;
    }
    toast(t('usage.resetDone'));
    showAll();
  };

  const toolbar = card(
    h(
      'div',
      { class: 'flex flex-wrap items-end gap-3' },
      Object.keys(LAST).map(quick),
      dateInput('from'),
      dateInput('to'),
      filtered ? h('button', { class: btnGhost, onClick: showAll }, t('usage.showAll')) : null,
      h('button', { class: btnDanger + ' ms-auto', onClick: reset, disabled: empty && !filtered }, t('usage.reset')),
    ),
  );

  if (empty) {
    root.append(h('div', { class: 'space-y-4' }, toolbar, card(h('h2', { class: 'mb-1 text-lg font-semibold' }, t('usage.title')), h('p', { class: 'text-slate-500 dark:text-slate-400' }, t(filtered ? 'usage.noneInRange' : 'usage.none')))));
    return;
  }
  root.append(
    h(
      'div',
      { class: 'space-y-4' },
      toolbar,
      h('div', { class: 'grid gap-4 sm:grid-cols-3' }, stat(t('usage.calls'), fmtNum(u.calls)), stat(t('usage.cost'), fmtUsd(u.totalCostUsd)), stat(t('usage.saved'), u.saved ? fmtNum(u.saved.steps) + ' ' + t('usage.steps') : '–')),
      u.saved ? card(h('p', { class: 'text-sm' }, t('usage.savedNote', { tokens: fmtNum(u.saved.tokens), cost: fmtUsd(u.saved.costUsd), model: u.saved.model }))) : null,
      card(
        h('h2', { class: 'mb-2 text-lg font-semibold' }, t('usage.byModel')),
        table(
          [t('usage.model'), t('usage.calls'), t('usage.input'), t('usage.cached'), t('usage.output'), t('usage.cost')],
          u.byModel.map((m) => [h('span', {}, m.model, ' ', m.estimated ? badge(t('usage.estimated'), 'amber') : null), fmtNum(m.calls), fmtNum(m.inputTokens), fmtNum(m.cachedTokens), fmtNum(m.outputTokens), fmtUsd(m.costUsd)]),
        ),
        u.byModel.some((m) => m.model.startsWith('claude-code/')) ? h('p', { class: 'mt-2 text-xs text-slate-500 dark:text-slate-400' }, t('usage.subscriptionNote')) : null,
      ),
      card(
        h('h2', { class: 'mb-2 text-lg font-semibold' }, t('usage.byCommand')),
        table(
          [t('usage.command'), t('usage.calls'), t('usage.input'), t('usage.output')],
          u.byCommand.map((c) => [c.command, fmtNum(c.calls), fmtNum(c.inputTokens), fmtNum(c.outputTokens)]),
        ),
      ),
    ),
  );
}
