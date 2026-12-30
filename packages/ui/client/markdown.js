// A small Markdown reader for the bundled user manual: headings, paragraphs, lists, tables, quotes, code blocks and
// inline code, bold and links. It builds DOM nodes (text only through textContent), never HTML strings.
import { h } from './dom.js';

const INLINE = /(`[^`]+`)|\*\*((?:`[^`]*`|[^*])+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

export function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(h('code', { dir: 'ltr', class: 'md-code' }, m[1].slice(1, -1)));
    else if (m[2]) out.push(h('strong', {}, inline(m[2])));
    // Only web addresses become links; other files of the repository are not served by the UI.
    else if (/^https?:\/\//i.test(m[4])) out.push(h('a', { href: m[4], target: '_blank', rel: 'noreferrer', class: 'underline' }, m[3]));
    else out.push(m[3]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

const BLOCK_START = /^(#{1,4}\s|```|\||>\s?|[-*]\s|\d+\.\s)/;

/** Returns the blocks of a Markdown text in order; headings carry their `level` and plain `title`. */
export function blocks(source) {
  const lines = source.split(/\r?\n/);
  const out = [];
  let i = 0;
  const take = (test) => {
    const group = [];
    while (i < lines.length && test(lines[i])) group.push(lines[i++]);
    return group;
  };
  while (i < lines.length) {
    const line = lines[i];
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (!line.trim()) i++;
    else if (heading) {
      i++;
      const level = heading[1].length;
      out.push({ level, title: heading[2].replace(/[`*]/g, ''), el: h('h' + level, { class: 'md-h' + level }, inline(heading[2])) });
    } else if (line.startsWith('```')) {
      i++;
      const code = take((l) => !l.startsWith('```'));
      i++;
      out.push({ el: h('pre', { dir: 'ltr', class: 'md-pre' }, h('code', {}, code.join('\n'))) });
    } else if (line.startsWith('|')) {
      const rows = take((l) => l.startsWith('|')).filter((l) => !/^\|[\s:|-]+\|?$/.test(l)).map(cells);
      const [head = [], ...body] = rows;
      out.push({
        el: h(
          'div',
          { class: 'md-table' },
          h('table', {}, h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, inline(c))))), h('tbody', {}, body.map((r) => h('tr', {}, r.map((c) => h('td', {}, inline(c))))))),
        ),
      });
    } else if (line.startsWith('>')) {
      const quote = take((l) => l.startsWith('>')).map((l) => l.replace(/^>\s?/, ''));
      out.push({ el: h('blockquote', { class: 'md-quote' }, inline(quote.join(' '))) });
    } else if (/^([-*]|\d+\.)\s/.test(line)) {
      const ordered = /^\d/.test(line);
      const items = take((l) => (ordered ? /^\d+\.\s/ : /^[-*]\s/).test(l)).map((l) => l.replace(/^([-*]|\d+\.)\s+/, ''));
      out.push({ el: h(ordered ? 'ol' : 'ul', { class: ordered ? 'md-ol' : 'md-ul' }, items.map((x) => h('li', {}, inline(x)))) });
    } else {
      const text = [lines[i++], ...take((l) => l.trim() && !BLOCK_START.test(l))];
      out.push({ el: h('p', {}, inline(text.join(' '))) });
    }
  }
  return out;
}
