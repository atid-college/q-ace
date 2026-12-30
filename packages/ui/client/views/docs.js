// The user manual (docs/user-manual.<lang>.md, copied into the client at build time) with contents and search.
import { clear, h, put } from '../dom.js';
import { lang, t } from '../i18n.js';
import { blocks } from '../markdown.js';
import { card, inputCls } from '../ui.js';

/** Splits the manual into the intro and one entry per "##" section, each with its "###"/"####" parts. */
function outline(source) {
  const intro = [];
  const sections = [];
  let section;
  let part;
  for (const b of blocks(source.replace(/^(English|Hebrew) version:.*$/m, ''))) {
    if (b.level === 2) {
      section = { title: b.title, el: h('section', { class: 'scroll-mt-24' }, b.el), parts: [], own: null };
      section.own = h('div', {});
      section.el.append(section.own);
      sections.push(section);
      part = undefined;
    } else if (b.level === 3 && section) {
      part = { title: b.title, el: h('div', { class: 'scroll-mt-24' }, b.el) };
      section.parts.push(part);
      section.el.append(part.el);
    } else if (part) part.el.append(b.el);
    else if (section) section.own.append(b.el);
    else intro.push(b.el);
  }
  return { intro, sections };
}

export async function docsView(root) {
  clear(root);
  const res = await fetch('/docs/user-manual.' + (lang === 'he' ? 'he' : 'en') + '.md');
  if (!res.ok) {
    root.append(card(h('p', {}, t('docs.missing'))));
    return;
  }
  const { intro, sections } = outline(await res.text());
  const introBox = h('div', {}, intro);
  const nothing = h('p', { class: 'text-sm text-slate-500 dark:text-slate-400', hidden: true }, t('docs.noMatch'));
  const toc = h('ul', { class: 'space-y-1 text-sm' });

  const link = (title, el, cls) =>
    h('button', { class: 'block w-full rounded-md px-2 py-1 text-start hover:bg-slate-900/5 dark:hover:bg-white/10 ' + cls, onClick: () => el.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, title);

  const draw = (query) => {
    const q = query.trim().toLowerCase();
    const has = (el) => !q || el.textContent.toLowerCase().includes(q);
    clear(toc);
    introBox.hidden = Boolean(q);
    let shown = 0;
    for (const s of sections) {
      const heading = s.el.firstElementChild;
      const whole = has(heading);
      s.own.hidden = !(whole || has(s.own));
      for (const p of s.parts) p.el.hidden = !(whole || has(p.el));
      const parts = s.parts.filter((p) => !p.el.hidden);
      s.el.hidden = !whole && s.own.hidden && parts.length === 0;
      if (s.el.hidden) continue;
      shown++;
      put(toc, h('li', {}, link(s.title, s.el, 'font-semibold'), parts.length ? h('ul', { class: 'ms-3' }, parts.map((p) => h('li', {}, link(p.title, p.el, 'text-slate-600 dark:text-slate-300')))) : null));
    }
    nothing.hidden = shown > 0;
  };

  const search = h('input', { class: inputCls + ' w-full', type: 'search', placeholder: t('docs.search'), 'aria-label': t('docs.search'), onInput: () => draw(search.value) });
  root.append(
    h(
      'div',
      { class: 'grid gap-4 md:grid-cols-[17rem_minmax(0,1fr)]' },
      h('aside', { class: 'space-y-3 md:sticky md:top-20 md:max-h-[calc(100vh-6rem)] md:self-start md:overflow-auto' }, search, h('nav', { 'aria-label': t('docs.contents') }, toc)),
      card(h('article', { class: 'md' }, introBox, sections.map((s) => s.el), nothing)),
    ),
  );
  draw('');
}
