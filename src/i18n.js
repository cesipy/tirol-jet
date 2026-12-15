// Language: English by default, German on request (settings sheet -> Language, saved as settings.lang; ?lang=de|en forces one
// for this visit). The choice is fixed at load: changing it saves and reloads the page.
//   import { L, de, lang } from './i18n.js';
//   L('Free flight', 'Freiflug')            -> the text for the current language (German = the original wording)
//   de                                       -> true in German (for the rare place that needs more than a string)
// Static text in index.html is written in English; an element with data-de="…" gets that as its innerHTML in German,
// data-de-title / data-de-aria-label / data-de-placeholder replace those attributes (applied once below, before the other
// modules look elements up or attach listeners - main.js imports this module first). Keep data-de on leaf-like elements:
// replacing innerHTML recreates the children.
import { save } from './save.js';

const hasDoc = typeof document !== 'undefined' && !!document.querySelectorAll && !!document.documentElement, hasLoc = typeof location !== 'undefined';
const q = hasLoc ? new URLSearchParams(location.search).get('lang') : null;
export const lang = q === 'de' || q === 'en' ? q : save.get('settings.lang', 'en') === 'de' ? 'de' : 'en';
export const de = lang === 'de';
export const L = (en, deText) => de && deText !== undefined ? deText : en;
export function setLang(l) {
  if (l !== 'de' && l !== 'en') return;
  save.set('settings.lang', l); save.flush?.();
  if (hasLoc) { const u = new URL(location.href); u.searchParams.delete('lang'); location.replace(u.toString()); }
}

export function applyDom(root = document) {
  if (!de) return;
  for (const el of root.querySelectorAll('[data-de]')) el.innerHTML = el.dataset.de;
  for (const a of ['title', 'aria-label', 'placeholder']) for (const el of root.querySelectorAll(`[data-de-${a}]`)) el.setAttribute(a, el.getAttribute(`data-de-${a}`));
}
if (hasDoc) {
  document.documentElement.lang = lang;
  applyDom();
  for (const b of document.querySelectorAll('#setLang [data-v]')) b.classList.toggle('on', b.dataset.v === lang);
  document.getElementById('setLang')?.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b && b.dataset.v !== lang) setLang(b.dataset.v); });
}
