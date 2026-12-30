// Tiny DOM helpers. All text goes through textContent, so nothing from the project or the tests can inject markup.
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = Boolean(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** Like el.append(...children), but null, undefined and false are skipped (a plain append would print the word "null"). */
export const put = (el, ...children) => append(el, children);

export function clear(el) {
  el.replaceChildren();
  return el;
}

export const fmtTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};
export const fmtMs = (ms) => (ms >= 60000 ? (ms / 60000).toFixed(1) + 'm' : (ms / 1000).toFixed(1) + 's');
export const fmtNum = (n) => Number(n).toLocaleString();
export const fmtUsd = (n) => (n === undefined || n === null ? '–' : '$' + (n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)));
export const firstLine = (s) => (s ?? '').split('\n').find((l) => l.trim())?.trim().slice(0, 220) ?? '';

/** An ArrayBuffer as base64, for uploading a file inside JSON. */
export const toBase64 = (buffer) => {
  let bin = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
