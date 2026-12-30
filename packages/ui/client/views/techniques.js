import { h } from '../dom.js';
import { t } from '../i18n.js';
import { inputCls } from '../ui.js';

const IDS = ['positive-negative', 'boundary', 'equivalence', 'edge', 'decision-table', 'state-transition', 'pairwise', 'use-case', 'error-guessing', 'security', 'smoke'];
const base = 'rounded-full border px-3 py-1 text-sm ';
const off = base + 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700';
const on = base + 'border-indigo-300 bg-indigo-100 font-medium text-indigo-800 dark:border-indigo-500 dark:bg-indigo-950 dark:text-indigo-200';

/** Toggle buttons for the testing techniques, and a free text. value() lists the chosen ids, instructions() the text; onChange runs after every change. */
export function techniquePicker(onChange) {
  const chosen = new Set();
  const buttons = new Map();
  const draw = () => {
    for (const [id, b] of buttons) {
      const pressed = id === 'all' ? chosen.size === IDS.length : chosen.has(id);
      b.className = pressed ? on : off;
      b.setAttribute('aria-pressed', String(pressed));
    }
  };
  const toggle = (id) => {
    if (id === 'all') {
      const every = chosen.size === IDS.length;
      for (const x of IDS) every ? chosen.delete(x) : chosen.add(x);
    } else if (!chosen.delete(id)) chosen.add(id);
    draw();
    onChange?.();
  };
  for (const id of [...IDS, 'all']) buttons.set(id, h('button', { type: 'button', title: t('techniques.' + id + '.about'), onClick: () => toggle(id) }, t('techniques.' + id)));
  draw();
  const own = h('textarea', { class: inputCls + ' mt-1 w-full', rows: '3', maxlength: '1000', dir: 'auto', placeholder: t('techniques.ownPlaceholder') });
  own.addEventListener('input', () => onChange?.());
  const el = h(
    'div',
    { role: 'group', 'aria-label': t('techniques.title') },
    h('div', { class: 'text-sm' }, t('techniques.title')),
    h('div', { class: 'mt-1 flex flex-wrap gap-2' }, [...buttons.values()]),
    h('p', { class: 'mt-1 text-xs text-slate-500 dark:text-slate-400' }, t('techniques.hint')),
    h('label', { class: 'mt-3 block text-sm' }, t('techniques.own'), own),
  );
  return { el, value: () => IDS.filter((id) => chosen.has(id)), instructions: () => own.value.trim() };
}
