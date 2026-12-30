// Styled in-page dialogs and toasts. The app never uses the browser's native alert/confirm/prompt dialogs.
import { h } from './dom.js';
import { t } from './i18n.js';

const btn = 'rounded-lg px-3.5 py-1.5 text-sm font-medium transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-900 active:scale-[0.98] disabled:opacity-50';
export const btnPrimary = btn + ' bg-indigo-600 text-white shadow-sm shadow-indigo-600/25 hover:bg-indigo-500';
export const btnDanger = btn + ' bg-red-600 text-white shadow-sm shadow-red-600/25 hover:bg-red-500';
export const btnGhost = btn + ' border border-slate-200 bg-white/80 text-slate-700 shadow-sm hover:border-slate-300 hover:bg-white dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:hover:border-slate-600 dark:hover:bg-slate-700';
export const inputCls = 'rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-900 shadow-sm transition-shadow placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100';

// Inline SVG icons (24x24, stroke). Each value is the list of path "d" strings.
const ICONS = {
  globe: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M3 12h18', 'M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z'],
  sun: ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'],
  moon: ['M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z'],
  upload: ['M12 16V4', 'm7 9 5-5 5 5', 'M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3'],
  import: ['M12 3v12', 'm7 10 5 5 5-5', 'M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2'],
  compass: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'm15.5 8.5-2 5-5 2 2-5 5-2Z'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z'],
  book: ['M4 19.5V5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2v0a1.5 1.5 0 0 0 1.5 1.5H20', 'M8 7h8M8 11h6'],
  eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  eyeOff: ['M3 3l18 18', 'M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4', 'M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 4.2-.9', 'M9.9 9.9a3 3 0 0 0 4.2 4.2'],
  trash: ['M3 6h18', 'M8 6V4h8v2', 'M6 6l1 14h10l1-14', 'M10 11v5M14 11v5'],
  chevronDown: ['M6 9l6 6 6-6'],
};
/** Icon element for use inside buttons. Decorative: give the button itself an aria-label. */
export function icon(name, cls = 'h-5 w-5') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', cls + ' shrink-0');
  for (const d of ICONS[name] ?? []) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

/** Square icon-only button with a tooltip and an accessible name. */
export const iconBtn = (name, label, onClick, cls = btnGhost) => h('button', { class: cls + ' !px-2.5', title: label, 'aria-label': label, onClick }, icon(name));

/**
 * Opens a modal. Esc cancels; a click on the backdrop does nothing. `body(close)` and `buttons(close)` build the content.
 * Resolves with the value passed to close(value); Esc resolves undefined.
 * With `fill` the dialog has a fixed height: the title and the buttons stay in place and the body scrolls its own parts.
 */
export function modal({ title, body, buttons, focus, wide = false, fill = false }) {
  return new Promise((resolve) => {
    const previous = document.activeElement;
    const overlay = h('div', { class: 'fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm', role: 'presentation' });
    const close = (value) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      previous?.focus?.();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(undefined);
      } else if (e.key === 'Tab') {
        const items = [...dialog.querySelectorAll('button, input, select, textarea')].filter((x) => !x.disabled && x.getClientRects().length > 0);
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    const titleId = 'm' + Math.random().toString(36).slice(2);
    const dialog = h(
      'div',
      { class: 'w-full rounded-2xl border border-slate-200/70 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 ' + (fill ? 'flex h-[min(46rem,92vh)] max-w-5xl flex-col' : 'max-h-[90vh] overflow-auto ' + (wide ? 'max-w-3xl' : 'max-w-md')), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('h2', { id: titleId, class: 'mb-2 text-lg font-semibold' }, title),
      body(close),
      h('div', { class: 'mt-4 flex shrink-0 justify-end gap-2' }, buttons(close)),
    );
    overlay.append(dialog);
    document.body.append(overlay);
    document.addEventListener('keydown', onKey, true);
    (focus?.(dialog) ?? dialog.querySelector('button'))?.focus();
  });
}

/** Yes/no question. With `danger` the Cancel button has the focus, so Enter never destroys something by accident. */
export function confirmDialog({ title, message, confirmText, danger = false }) {
  let cancelBtn;
  let okBtn;
  return modal({
    title,
    body: () => h('p', { class: 'text-sm text-slate-600 dark:text-slate-300' }, message),
    buttons: (close) => [
      (cancelBtn = h('button', { class: btnGhost, onClick: () => close(false) }, t('common.cancel'))),
      (okBtn = h('button', { class: danger ? btnDanger : btnPrimary, onClick: () => close(true) }, confirmText ?? t('common.ok'))),
    ],
    focus: () => (danger ? cancelBtn : okBtn),
  }).then((v) => v === true);
}

/** Asks for one line of text. Resolves with the text, or undefined when cancelled. */
export function promptDialog({ title, label, value = '', confirmText }) {
  let input;
  return modal({
    title,
    body: (close) => {
      input = h('input', { class: inputCls + ' mt-1 w-full', value, onKeydown: (e) => {
        if (e.key !== 'Enter' || !input.value.trim()) return;
        e.preventDefault(); // otherwise the Enter would also press the button that gets the focus back when the dialog closes
        close(input.value.trim());
      } });
      return h('label', { class: 'block text-sm' }, label, input);
    },
    buttons: (close) => [
      h('button', { class: btnGhost, onClick: () => close(undefined) }, t('common.cancel')),
      h('button', { class: btnPrimary, onClick: () => input.value.trim() && close(input.value.trim()) }, confirmText ?? t('common.ok')),
    ],
    focus: () => input,
  });
}

let toastHost;
/** Non-blocking message that disappears by itself. kind: ok | error | info. */
export function toast(message, kind = 'ok', ms) {
  if (!toastHost) {
    toastHost = h('div', { class: 'fixed bottom-4 end-4 z-[60] flex flex-col gap-2', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const color = kind === 'error' ? 'bg-red-600' : kind === 'info' ? 'bg-slate-700' : 'bg-emerald-600';
  const el = h('div', { class: 'max-w-sm cursor-pointer rounded-xl px-4 py-2.5 text-sm text-white shadow-xl ' + color, onClick: () => el.remove() }, message);
  toastHost.append(el);
  setTimeout(() => el.remove(), ms ?? (kind === 'error' ? 7000 : 3500));
}

const TONES = {
  slate: 'bg-slate-100 text-slate-700 ring-slate-500/20 dark:bg-slate-700/60 dark:text-slate-100 dark:ring-slate-400/20',
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-500/15 dark:text-emerald-200 dark:ring-emerald-400/25',
  red: 'bg-red-50 text-red-700 ring-red-600/20 dark:bg-red-500/15 dark:text-red-200 dark:ring-red-400/25',
  amber: 'bg-amber-50 text-amber-700 ring-amber-600/20 dark:bg-amber-500/15 dark:text-amber-200 dark:ring-amber-400/25',
  blue: 'bg-sky-50 text-sky-700 ring-sky-600/20 dark:bg-sky-500/15 dark:text-sky-200 dark:ring-sky-400/25',
};
export const badge = (text, tone = 'slate') => h('span', { dir: 'auto', class: 'inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ' + (TONES[tone] ?? TONES.slate) }, text);

export const card = (...children) => h('div', { class: 'rounded-xl border border-slate-200/80 bg-white p-5 shadow-sm shadow-slate-900/5 dark:border-slate-700/70 dark:bg-slate-800/80' }, ...children);

/** A file input shown as a real button with the chosen file name beside it (the native control looks like plain text). `label` names the input. */
export function filePicker({ accept, label }) {
  const input = h('input', { type: 'file', accept, class: 'hidden', 'aria-label': label });
  const name = h('span', { class: 'min-w-0 flex-1 truncate text-sm text-slate-500 dark:text-slate-400', dir: 'auto', 'aria-live': 'polite' }, t('file.none'));
  const button = h('button', { type: 'button', class: btnGhost + ' flex shrink-0 items-center gap-2', onClick: () => input.click() }, icon('upload', 'h-4 w-4'), t('file.choose'));
  const show = () => { name.textContent = input.files?.[0]?.name ?? t('file.none'); name.title = input.files?.[0]?.name ?? ''; };
  input.addEventListener('change', show);
  return {
    el: h('div', { class: 'mt-1 flex items-center gap-3 rounded-lg border border-dashed border-slate-300 p-2 dark:border-slate-600' }, button, name, input),
    input,
    button,
    reset: () => { input.value = ''; show(); },
  };
}

/** Underlined tabs. `items` is a list of [name, ...label]; `select(name)` marks the tab and calls onSelect. */
export function tabBar(items, onSelect) {
  const buttons = new Map();
  const select = (name) => {
    for (const [key, button] of buttons) {
      const on = key === name;
      button.setAttribute('aria-selected', String(on));
      for (const c of ['border-indigo-600', 'text-indigo-700', 'dark:text-indigo-300']) button.classList.toggle(c, on);
      for (const c of ['border-transparent', 'text-slate-500']) button.classList.toggle(c, !on);
    }
    onSelect(name);
  };
  for (const [name, ...label] of items) buttons.set(name, h('button', { type: 'button', role: 'tab', class: 'flex items-center gap-2 border-b-2 px-3 py-1.5 text-sm font-medium', onClick: () => select(name) }, ...label));
  return { el: h('div', { class: 'flex gap-1 border-b border-slate-200 dark:border-slate-700', role: 'tablist' }, [...buttons.values()]), select };
}

/** Table with a header row; `rows` is an array of arrays of cells (text or nodes). */
export function table(head, rows) {
  return h(
    'div',
    { class: 'overflow-x-auto' },
    h(
      'table',
      { class: 'w-full text-start text-sm' },
      h('thead', {}, h('tr', { class: 'border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500 dark:border-slate-700 dark:text-slate-400' }, head.map((x) => h('th', { class: 'px-3 py-2 text-start font-semibold' }, x)))),
      h('tbody', {}, rows.map((r) => h('tr', { class: 'border-b border-slate-100 transition-colors last:border-0 hover:bg-slate-50 dark:border-slate-700/50 dark:hover:bg-white/5' }, r.map((c) => h('td', { class: 'px-3 py-2.5 align-top' }, c))))),
    ),
  );
}

/** Small bar chart of pass rates (0-1), oldest first. */
export function sparkline(values, label) {
  const w = 6;
  const gap = 2;
  const height = 36;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(values.length * (w + gap)));
  svg.setAttribute('height', String(height));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  values.forEach((v, i) => {
    const bar = document.createElementNS(ns, 'rect');
    const bh = Math.max(2, Math.round(v * height));
    bar.setAttribute('x', String(i * (w + gap)));
    bar.setAttribute('y', String(height - bh));
    bar.setAttribute('width', String(w));
    bar.setAttribute('height', String(bh));
    bar.setAttribute('rx', '1');
    bar.setAttribute('class', v >= 0.999 ? 'fill-emerald-500' : v >= 0.8 ? 'fill-amber-500' : 'fill-red-500');
    svg.append(bar);
  });
  return svg;
}
