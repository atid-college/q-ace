// All visible strings come from locales/en.json and locales/he.json. Hebrew switches the page to dir="rtl".
const KEY = 'q-ace.lang';
let dict = {};
let fallback = {};
export let lang = 'en';

async function load(name) {
  const r = await fetch('/locales/' + name + '.json', { cache: 'no-store' });
  return r.ok ? r.json() : {};
}

export async function initI18n() {
  const saved = localStorage.getItem(KEY);
  lang = saved === 'he' || saved === 'en' ? saved : navigator.language?.startsWith('he') ? 'he' : 'en';
  fallback = await load('en');
  await apply();
}

async function apply() {
  dict = lang === 'en' ? fallback : await load(lang);
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr';
  document.title = t('app.title');
}

export async function setLang(next) {
  lang = next;
  localStorage.setItem(KEY, next);
  await apply();
}

/** Translates a key; {name} placeholders are filled from `params`. Unknown keys show the key itself. */
export function t(key, params) {
  let s = dict[key] ?? fallback[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) s = s.replaceAll('{' + k + '}', String(v));
  return s;
}
