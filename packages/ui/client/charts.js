// Small charts without a library: HTML bars and one SVG line. Time runs left to right in both languages.
import { h } from './dom.js';

// Status colors are fixed (good / warning / critical); they always come with a legend or a symbol, never color alone.
export const STATUS_FILL = {
  passed: 'bg-[#0aac23]',
  flaky: 'bg-[#fbb315]',
  failed: 'bg-[#dc3c3d]',
  timedOut: 'bg-[#dc3c3d]',
  skipped: 'bg-slate-300 dark:bg-slate-600',
};
export const STATUS_MARK = { passed: '✓', flaky: '~', failed: '✕', timedOut: '✕', skipped: '–' };
export const SERIES_FILL = 'bg-[#257de0] dark:bg-[#338ced]';

const muted = 'text-slate-500 dark:text-slate-400';

// One tooltip for all charts. It is shown on hover and on keyboard focus.
let tip;
const hideTip = () => tip?.remove();
const showTip = (target, lines) => {
  hideTip();
  tip = h(
    'div',
    { class: 'pointer-events-none fixed z-[55] max-w-xs rounded-lg bg-slate-900 px-3 py-2 text-xs text-white shadow-xl ring-1 ring-white/10', role: 'tooltip' },
    lines.map((l, i) => h('div', { class: i === 0 ? 'font-semibold' : 'text-slate-200', dir: 'auto' }, l)),
  );
  document.body.append(tip);
  const r = target.getBoundingClientRect();
  const box = tip.getBoundingClientRect();
  tip.style.left = Math.max(8, Math.min(window.innerWidth - box.width - 8, r.left + r.width / 2 - box.width / 2)) + 'px';
  tip.style.top = (r.top - box.height - 8 < 8 ? r.bottom + 8 : r.top - box.height - 8) + 'px';
};
window.addEventListener('hashchange', hideTip);
window.addEventListener('scroll', hideTip, true);

/** Adds the tooltip (and a spoken label) to a mark. With `onClick` the mark is a button. */
function mark(lines, attrs, onClick, ...children) {
  const el = h(onClick ? 'button' : 'div', { ...attrs, ...(onClick ? { type: 'button' } : { tabindex: '0', role: 'img' }), 'aria-label': lines.join(', ') }, ...children);
  el.addEventListener('pointerenter', () => showTip(el, lines));
  el.addEventListener('focus', () => showTip(el, lines));
  el.addEventListener('pointerleave', hideTip);
  el.addEventListener('blur', hideTip);
  if (onClick) el.addEventListener('click', () => { hideTip(); onClick(); });
  return el;
}

export const legend = (items) => h('div', { class: 'flex flex-wrap items-center gap-3 text-xs ' + muted }, items.map(([fill, label]) => h('span', { class: 'flex items-center gap-1.5' }, h('span', { class: 'inline-block size-2.5 rounded-sm ' + fill }), label)));

export const statTile = (label, value, note) =>
  h(
    'div',
    { class: 'rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5 dark:border-slate-700/70 dark:bg-slate-800/80' },
    h('div', { class: 'text-xs ' + muted }, label),
    h('div', { class: 'mt-1 text-2xl font-semibold', dir: 'ltr' }, h('bdi', {}, value)),
    note ? h('div', { class: 'mt-0.5 text-xs ' + muted }, note) : null,
  );

/** Y axis labels, hairline gridlines and the x range under a plot. `ticks` are the labels from top to bottom. */
function frame(ticks, plot, first, last) {
  return h(
    'div',
    { dir: 'ltr' },
    h(
      'div',
      { class: 'flex gap-2' },
      h('div', { class: 'flex h-36 w-10 shrink-0 flex-col justify-between text-end text-[10px] leading-none tabular-nums ' + muted, 'aria-hidden': 'true' }, ticks.map((x) => h('span', {}, x))),
      h(
        'div',
        { class: 'relative h-36 min-w-0 flex-1' },
        h('div', { class: 'absolute inset-0 flex flex-col justify-between', 'aria-hidden': 'true' }, ticks.map(() => h('div', { class: 'border-t border-slate-200/80 dark:border-slate-700/70' }))),
        plot,
      ),
    ),
    h('div', { class: 'mt-1 flex justify-between ps-12 text-[10px] tabular-nums ' + muted }, h('span', {}, first), h('span', {}, last)),
  );
}

/** Line of a 0-1 rate. `points` are [{value, label, lines, onClick}], oldest first; a null value leaves a gap. */
export function rateChart(points) {
  const ns = 'http://www.w3.org/2000/svg';
  const x = (i) => ((i + 0.5) / points.length) * 100;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'absolute inset-0 h-full w-full overflow-visible');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', points.map((p, i) => (p.value === null ? null : x(i) + ',' + (100 - p.value * 100))).filter(Boolean).join(' '));
  line.setAttribute('fill', 'none');
  line.setAttribute('class', 'stroke-[#257de0] dark:stroke-[#338ced]');
  line.setAttribute('stroke-width', '2');
  line.setAttribute('stroke-linejoin', 'round');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(line);
  // Each run owns a full-height column, so the target is much bigger than the dot.
  const hits = h(
    'div',
    { class: 'absolute inset-0 flex' },
    points.map((p) => {
      const dot = p.value === null ? null : h('span', { class: 'absolute inset-x-0 mx-auto size-2 translate-y-1/2 rounded-full ring-2 ring-white dark:ring-slate-800 ' + SERIES_FILL });
      if (dot) dot.style.bottom = p.value * 100 + '%';
      return mark(p.lines, { class: 'relative h-full min-w-0 flex-1 hover:bg-slate-500/10 focus-visible:bg-slate-500/10' }, p.onClick, dot);
    }),
  );
  return frame(['100%', '75%', '50%', '25%', '0%'], h('div', { class: 'absolute inset-0' }, svg, hits), points[0]?.label, points.at(-1)?.label);
}

/** Stacked columns. `columns` are [{label, parts: [{value, fill}], lines, onClick}], parts listed bottom first. */
export function columnChart(columns, format = String) {
  const max = Math.max(1, ...columns.map((c) => c.parts.reduce((s, p) => s + p.value, 0)));
  const plot = h(
    'div',
    { class: 'absolute inset-0 flex items-stretch gap-0.5' },
    columns.map((c) =>
      mark(
        c.lines,
        { class: 'flex h-full min-w-0 flex-1 flex-col-reverse items-center gap-px hover:bg-slate-500/10 focus-visible:bg-slate-500/10' },
        c.onClick,
        c.parts
          .filter((p) => p.value > 0)
          .map((p, i, all) => {
            const seg = h('span', { class: 'block w-full max-w-6 shrink-0 ' + (i === all.length - 1 ? 'rounded-t ' : '') + p.fill });
            seg.style.height = 'max(2px, calc(' + (p.value / max) * 100 + '% - 1px))';
            return seg;
          }),
      ),
    ),
  );
  return frame([format(max), format(max / 2), format(0)], plot, columns[0]?.label, columns.at(-1)?.label);
}

/** Horizontal bars with the name and value written out. `items` are [{label, value, text, fill, lines}]. */
export function barList(items, max = Math.max(1, ...items.map((i) => i.value))) {
  return h(
    'ul',
    { class: 'space-y-2.5' },
    items.map((i) => {
      const bar = h('span', { class: 'block h-2 rounded-e ' + (i.fill ?? SERIES_FILL) });
      bar.style.width = Math.max(1, (i.value / max) * 100) + '%';
      return h(
        'li',
        {},
        mark(
          i.lines ?? [i.label, i.text],
          { class: 'block rounded' },
          undefined,
          h('div', { class: 'flex items-baseline justify-between gap-3 text-xs' }, h('span', { class: 'truncate', dir: 'auto' }, i.label), h('span', { class: 'shrink-0 tabular-nums ' + muted }, i.text)),
          h('div', { class: 'mt-1 rounded-e bg-slate-100 dark:bg-slate-700/60' }, bar),
        ),
      );
    }),
  );
}

/** Tests (rows) by runs (columns). `rows` are [{label, cells: [{status, lines, onClick} | null]}]. */
export function statusMatrix(rows) {
  return h(
    'div',
    { class: 'overflow-x-auto' },
    h(
      'div',
      { class: 'min-w-[36rem] space-y-1' },
      rows.map((r) =>
        h(
          'div',
          { class: 'flex items-center gap-3' },
          h('span', { class: 'w-64 shrink-0 truncate text-xs', dir: 'auto', title: r.label }, r.label),
          h(
            'div',
            { class: 'flex min-w-0 flex-1 gap-0.5', dir: 'ltr' },
            r.cells.map((c) =>
              c
                ? mark(c.lines, { class: 'flex h-5 min-w-0 max-w-6 flex-1 items-center justify-center rounded-sm text-[10px] font-bold ' + (c.status === 'flaky' ? 'text-slate-900 ' : c.status === 'skipped' ? 'text-slate-700 dark:text-slate-100 ' : 'text-white ') + STATUS_FILL[c.status] }, c.onClick, STATUS_MARK[c.status])
                : h('span', { class: 'h-5 min-w-0 max-w-6 flex-1 rounded-sm border border-dashed border-slate-200 dark:border-slate-700' }),
            ),
          ),
        ),
      ),
    ),
  );
}
