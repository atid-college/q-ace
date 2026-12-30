// Settings: edits the project's .env file and the code style in q-ace.config.json. Secret values are never sent to the browser: a secret field is empty, and
// typing into it replaces the stored value (empty = keep it).
import { api } from '../api.js';
import { clear, h } from '../dom.js';
import { setLeaveGuard } from '../guard.js';
import { t } from '../i18n.js';
import { btnGhost, btnPrimary, card, icon, iconBtn, inputCls, toast } from '../ui.js';

// Models offered for each provider (anything else can be typed with "Other..."). openai-compatible has no fixed list.
const MODELS = {
  anthropic: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  openai: ['gpt-5-mini'],
  gemini: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'],
  'openai-compatible': [],
  openrouter: [],
  codex: [],
  copilot: ['claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-5.5', 'gpt-6.2-sol', 'gpt-5.4'],
  kiro: [],
  'claude-code': ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
};
const OTHER = '__other__';
// Fields with a format the pages that use them rely on.
const FIELD_KINDS = { numeric: new Set(['Q_ACE_HEAL_PRIMARY_MS', 'Q_ACE_HEAL_FALLBACK_MS']), url: new Set(['BASE_URL', 'Q_ACE_BASE_URL']) };

const GROUPS = [
  { id: 'llm', title: 'settings.group.llm', hint: 'settings.group.llmHint' },
  { id: 'app', title: 'settings.group.app', hint: 'settings.group.appHint' },
  { id: 'heal', title: 'settings.group.heal', hint: 'settings.group.healHint' },
];

export async function settingsView(root) {
  clear(root);
  let data;
  try {
    data = await api('/api/settings');
  } catch (e) {
    // an older "q-ace ui" process that was started before this page existed answers 404
    throw e.status === 404 ? new Error(t('settings.restart')) : e;
  }
  const info = await api('/api/info').catch(() => null);
  const rows = []; // { key, secret, original, set, input, removed, isCustom, keyInput }

  /** A setting: its name above its control, so it fits a card that is half the page wide. */
  const field = (id, name, ...controls) => h('div', { class: 'space-y-1' }, h('label', { for: id, class: 'block font-mono text-xs font-medium text-slate-600 dark:text-slate-300' }, h('bdi', { dir: 'ltr' }, name)), h('div', { class: 'flex items-center gap-2' }, ...controls));

  // Q_ACE_MODEL: a list that depends on the chosen provider, plus "Other..." for a model that is not listed.
  const modelRow = (f) => {
    const row = { key: f.key, secret: false, original: f.value ?? '', set: f.set, removed: false, isCustom: false };
    const id = 'set-' + f.key;
    const select = h('select', { id, class: inputCls + ' min-w-0 flex-1', dir: 'ltr' });
    const text = h('input', { class: inputCls + ' min-w-0 flex-1 font-mono', type: 'text', dir: 'ltr', placeholder: t('settings.modelName'), 'aria-label': t('settings.modelName') });
    const providerOf = () => rows.find((r) => r.key === 'Q_ACE_PROVIDER')?.input.value || info?.llm.provider || 'gemini';
    const listed = () => MODELS[providerOf()] ?? [];
    const value = () => (listed().length === 0 || select.value === OTHER ? text.value.trim() : select.value);
    const syncText = () => {
      const free = listed().length === 0 || select.value === OTHER;
      text.hidden = !free;
      select.hidden = listed().length === 0;
    };
    // keep = the value to keep selected when it is still valid for the provider ('' = the provider's default)
    const fill = (keep, forceKeep) => {
      const list = listed();
      select.replaceChildren(h('option', { value: '' }, t('settings.modelDefault')), ...list.map((m) => h('option', { value: m }, m)));
      const unknown = keep !== '' && !list.includes(keep);
      if (list.length > 0 && unknown && forceKeep) select.append(h('option', { value: keep }, t('settings.modelCurrent', { model: keep })));
      select.append(h('option', { value: OTHER }, t('settings.modelOther')));
      if (list.length === 0) text.value = unknown || forceKeep ? keep : '';
      select.value = keep === '' || (unknown && !forceKeep) ? '' : keep;
      syncText();
    };
    fill(row.original, true);
    select.addEventListener('change', () => {
      syncText();
      if (select.value === OTHER) text.focus();
    });
    // a model of the old provider means nothing for the new one: keep it only when it is also in the new list
    const provider = rows.find((r) => r.key === 'Q_ACE_PROVIDER');
    provider?.input.addEventListener('change', () => {
      const cur = value();
      fill(listed().includes(cur) ? cur : '', false);
    });
    row.input = { get value() { return value(); } };
    rows.push(row);
    return field(id, f.key, select, text);
  };

  const fieldRow = (f) => {
    if (f.key === 'Q_ACE_MODEL') return modelRow(f);
    const row = { key: f.key, secret: Boolean(f.secret), original: f.value ?? '', set: f.set, removed: false, isCustom: false };
    const id = 'set-' + f.key;
    let input;
    if (f.options) {
      input = h('select', { id, class: inputCls + ' w-full', dir: 'ltr' }, h('option', { value: '' }, t('settings.notSet')), ...f.options.map((o) => h('option', { value: o, selected: row.original === o }, o)));
    } else if (f.secret) {
      input = h('input', { id, class: inputCls + ' min-w-0 flex-1 font-mono', type: 'password', autocomplete: 'new-password', dir: 'auto', placeholder: f.set ? t('settings.keepSecret') : t('settings.notSet') });
    } else {
      input = h('input', { id, class: inputCls + ' min-w-0 flex-1 font-mono', type: 'text', inputmode: f.numeric ? 'numeric' : null, dir: 'ltr', value: row.original, placeholder: t('settings.notSet') });
    }
    row.input = input;
    rows.push(row);
    const tools = [];
    if (f.secret) {
      const reveal = iconBtn('eye', t('settings.reveal'), () => {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        reveal.replaceChildren(icon(show ? 'eyeOff' : 'eye'));
      });
      tools.push(reveal);
      if (f.set) {
        const state = h('span', { class: 'shrink-0 whitespace-nowrap text-xs text-emerald-600 dark:text-emerald-400' }, t('settings.isSet'));
        const clearBtn = iconBtn('trash', t('settings.clearValue'), () => {
          row.removed = !row.removed;
          input.disabled = row.removed;
          state.textContent = row.removed ? t('settings.willClear') : t('settings.isSet');
          state.className = 'shrink-0 whitespace-nowrap text-xs ' + (row.removed ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400');
        });
        tools.push(clearBtn);
        return field(id, f.key, input, ...tools, state);
      }
    }
    return field(id, f.key, input, ...tools);
  };

  // ---- custom variables ----
  const customBox = h('div', { class: 'space-y-2' });
  const customRow = (v) => {
    const row = { key: v?.key ?? '', secret: Boolean(v?.secret), original: v?.value ?? '', set: Boolean(v?.set), removed: false, isCustom: true, existing: Boolean(v) };
    row.keyInput = h('input', { class: inputCls + ' w-full font-mono', dir: 'ltr', placeholder: 'MY_VARIABLE', value: row.key, disabled: row.existing, 'aria-label': t('settings.varName') });
    row.input = h('input', { class: inputCls + ' w-full font-mono', dir: 'ltr', type: row.secret ? 'password' : 'text', autocomplete: 'new-password', value: row.secret ? '' : row.original, placeholder: row.secret && row.set ? t('settings.keepSecret') : t('settings.value'), 'aria-label': t('settings.value') });
    rows.push(row);
    const el = h('div', { class: 'grid items-center gap-2 sm:grid-cols-[14rem_1fr_auto]' }, row.keyInput, row.input);
    el.append(
      iconBtn('trash', t('settings.removeVar'), () => {
        if (!row.existing) {
          rows.splice(rows.indexOf(row), 1);
          el.remove();
          return;
        }
        row.removed = !row.removed;
        row.input.disabled = row.removed;
        el.classList.toggle('opacity-50', row.removed);
      }),
    );
    customBox.append(el);
    if (!v) row.keyInput.focus();
    // a new variable whose name looks secret is masked as soon as the name is typed
    row.keyInput.addEventListener('input', () => {
      if (row.existing) return;
      row.secret = /(KEY|SECRET|PASSWORD|PASS|TOKEN|CREDENTIAL)/i.test(row.keyInput.value);
      row.input.type = row.secret ? 'password' : 'text';
    });
  };

  const section = (g) => card(h('h2', { class: 'text-lg font-semibold' }, t(g.title)), h('p', { class: 'mb-3 text-sm text-slate-500 dark:text-slate-400' }, t(g.hint)), h('div', { class: 'space-y-3' }, data.fields.filter((f) => f.group === g.id).map(fieldRow)));
  const [llmCard, appCard, healCard] = GROUPS.map(section);
  for (const v of data.custom) customRow(v);

  // ---- code style (q-ace.config.json, not .env) ----
  const styleSelect = h(
    'select',
    { id: 'set-codeStyle', class: inputCls + ' w-full' },
    ['standard', 'pom'].map((v) => h('option', { value: v, selected: data.codeStyle === v }, t('settings.codeStyle.' + v))),
  );
  const styleCard = card(
    h('h2', { class: 'text-lg font-semibold' }, t('settings.group.code')),
    h('p', { class: 'mb-3 text-sm text-slate-500 dark:text-slate-400' }, t('settings.group.codeHint')),
    field('set-codeStyle', 'codeStyle', styleSelect),
  );
  const newStyle = () => (styleSelect.value === data.codeStyle ? undefined : styleSelect.value);

  // ---- LLM healing during the run (q-ace.config.json too) ----
  const llm = data.llmHeal;
  const check = (id, checked, label) => {
    const input = h('input', { id, type: 'checkbox', class: 'size-4 shrink-0', checked });
    return { input, el: h('label', { for: id, class: 'flex items-center gap-2 text-sm' }, input, h('span', {}, label)) };
  };
  const llmOn = check('set-llmHeal-enabled', llm.enabled, t('settings.llmHeal.enabled'));
  const llmCI = check('set-llmHeal-inCI', llm.inCI, t('settings.llmHeal.inCI'));
  const llmResult = h('select', { id: 'set-llmHeal-onHeal', class: inputCls + ' w-full' }, ['pass', 'fail'].map((v) => h('option', { value: v, selected: llm.onHeal === v }, t('settings.llmHeal.' + v))));
  const llmMax = h('input', { id: 'set-llmHeal-maxPerRun', class: inputCls + ' w-full', type: 'text', inputmode: 'numeric', dir: 'ltr', value: String(llm.maxPerRun) });
  const labelled = (id, label, control) => h('div', { class: 'space-y-1' }, h('label', { for: id, class: 'block text-sm font-medium text-slate-600 dark:text-slate-300' }, label), control);
  const llmHealCard = card(
    h('h2', { class: 'text-lg font-semibold' }, t('settings.group.llmHeal')),
    h('p', { class: 'mb-3 text-sm text-slate-500 dark:text-slate-400' }, t('settings.group.llmHealHint')),
    h('div', { class: 'space-y-3' }, llmOn.el, labelled('set-llmHeal-onHeal', t('settings.llmHeal.onHeal'), llmResult), labelled('set-llmHeal-maxPerRun', t('settings.llmHeal.maxPerRun'), llmMax), llmCI.el),
  );
  const llmValue = () => ({ enabled: llmOn.input.checked, onHeal: llmResult.value, inCI: llmCI.input.checked, maxPerRun: Number(llmMax.value.trim()) });
  const newLlmHeal = () => {
    const v = llmValue();
    return Object.keys(v).some((k) => v[k] !== llm[k]) ? v : undefined;
  };

  /** What saving would change: { set, unset }, or { error } when a value cannot be saved. */
  const collect = () => {
    const set = {};
    const unset = [];
    const seen = new Set();
    for (const r of rows) {
      const key = r.isCustom && !r.existing ? r.keyInput.value.trim() : r.key;
      if (r.isCustom && !r.existing && key === '') continue; // an empty new row is ignored
      if (r.isCustom && !r.existing && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { error: t('settings.badName', { key }) };
      if (seen.has(key)) return { error: t('settings.duplicate', { key }) };
      seen.add(key);
      const typed = r.input.value.trim();
      if (r.removed) {
        if (r.set || r.original !== '') unset.push(key);
      } else if (r.secret) {
        if (typed !== '') set[key] = typed;
      } else if (typed !== r.original) {
        if (typed === '') {
          if (r.set || r.original !== '') unset.push(key);
        } else set[key] = typed;
      }
      if (!r.removed && key in set && /^\d+$/.test(set[key]) === false && FIELD_KINDS.numeric.has(key)) return { error: t('settings.badNumber', { key }) };
      if (!r.removed && key in set && FIELD_KINDS.url.has(key) && !/^https?:\/\/\S+$/i.test(set[key])) return { error: t('settings.badUrl', { key }) };
    }
    return { set, unset };
  };
  setLeaveGuard(() => {
    const c = collect();
    return Boolean(c.error) || Object.keys(c.set).length > 0 || c.unset.length > 0 || newStyle() !== undefined || newLlmHeal() !== undefined;
  });

  const save = async () => {
    const { set, unset, error } = collect();
    if (error) return toast(error, 'error');
    const codeStyle = newStyle();
    const llmHeal = newLlmHeal();
    if (llmHeal && !(Number.isInteger(llmHeal.maxPerRun) && llmHeal.maxPerRun > 0)) return toast(t('settings.badNumber', { key: t('settings.llmHeal.maxPerRun') }), 'error');
    if (Object.keys(set).length === 0 && unset.length === 0 && !codeStyle && !llmHeal) return toast(t('settings.nothing'), 'info');
    try {
      await api('/api/settings', { method: 'PUT', body: { set, unset, codeStyle, llmHeal } });
      const turnedOn = llmHeal && llmHeal.enabled !== llm.enabled;
      toast(t(codeStyle ? 'settings.savedCompile' : turnedOn ? 'settings.savedCompileHeal' : 'settings.saved'));
      await settingsView(root);
    } catch (e) {
      toast(e.message, 'error');
    }
  };

  root.append(
    h(
      'div',
      { class: 'space-y-4' },
      card(
        h('div', { class: 'flex flex-wrap items-center justify-between gap-3' }, h('div', {}, h('h1', { class: 'text-xl font-semibold' }, t('settings.title')), h('p', { class: 'text-sm text-slate-500 dark:text-slate-400' }, t('settings.intro', { file: data.file }))), h('button', { class: btnPrimary, onClick: save }, t('common.save'))),
        data.gitignored ? null : h('p', { class: 'mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-500/15 dark:text-amber-200' }, t('settings.notIgnored')),
        data.exists ? null : h('p', { class: 'mt-3 text-sm text-slate-500 dark:text-slate-400' }, t('settings.willCreate', { file: data.file })),
      ),
      // Two columns on wide screens, the most used first: row by row, LLM and app, then code style and healing.
      h('div', { class: 'grid gap-4 lg:grid-cols-2' }, llmCard, appCard, styleCard, healCard, llmHealCard),
      card(
        h('h2', { class: 'text-lg font-semibold' }, t('settings.group.custom')),
        h('p', { class: 'mb-3 text-sm text-slate-500 dark:text-slate-400' }, t('settings.group.customHint')),
        customBox,
        h('button', { class: btnGhost + ' mt-3', onClick: () => customRow(undefined) }, '+ ' + t('settings.addVar')),
      ),
      h('div', { class: 'flex justify-end' }, h('button', { class: btnPrimary, onClick: save }, t('common.save'))),
    ),
  );
}
