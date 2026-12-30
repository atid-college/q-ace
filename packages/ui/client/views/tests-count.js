import { h } from '../dom.js';
import { t } from '../i18n.js';
import { inputCls } from '../ui.js';

/**
 * "Tests per page / requirement": automatic, or a number from 1 to 30. `value()` is 'auto', the number, or undefined when the
 * number is not valid. `fields` are the inputs, for change listeners.
 */
export function testsCount(labelKey, autoKey, fixedKey, numberKey) {
  const mode = h('select', { class: inputCls }, h('option', { value: 'auto' }, t(autoKey)),h('option', { value: 'fixed' }, t(fixedKey)));
  const number = h('input', { class: inputCls + ' hidden w-20', type: 'number', min: '1', max: '30', step: '1', value: '5', 'aria-label': t(numberKey) });
  mode.addEventListener('change', () => number.classList.toggle('hidden', mode.value !== 'fixed'));
  return {
    el: h('label', { class: 'block text-sm' }, t(labelKey), h('div', { class: 'mt-1 flex flex-wrap items-center gap-2' }, mode, number)),
    fields: [mode, number],
    focus: () => number.focus(),
    value: () => {
      if (mode.value === 'auto') return 'auto';
      const n = Number(number.value);
      return Number.isInteger(n) && n >= 1 && n <= 30 ? n : undefined;
    },
  };
}
