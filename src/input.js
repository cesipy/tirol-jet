import { ctx } from './ctx.js';
const keys = {};
const handlers = [], releaseHandlers = [];
// Letter keys follow the label printed on the keyboard (e.key), not the physical US position (e.code):
// on a German QWERTZ keyboard "Z" (flares) and "Y" (target) are swapped physically. Other keys keep e.code.
const codeOf = e => (e.key && e.key.length === 1 && /[a-z]/i.test(e.key)) ? 'Key' + e.key.toUpperCase() : e.code;
const down = new Map();   // physical key (e.code) -> the code it went down as: Alt / Shift may change e.key before the key comes up again
const release = (code, e) => { if (!keys[code]) return; keys[code] = false; releaseHandlers.forEach(h => h(code, e)); };
const releaseAll = () => { down.clear(); for (const k in keys) release(k, null); };
const SCROLL = ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];   // would scroll the page
// Tab selects targets in flight; in the menu (and on the debrief card) it moves the keyboard focus as on any page
const flying = () => !!ctx.game.mode && (!ctx.game.paused || !!ctx.photo?.active);
addEventListener('keydown', e => {
  // Cmd / Ctrl + key belongs to the browser (reload, copy, new tab ...), it is no game key. macOS reports no keyup for keys let go
  // while Cmd is down: release everything held, or they would stick
  if (e.key === 'Meta') { releaseAll(); return; }
  if (e.metaKey || e.ctrlKey) return;
  const code = codeOf(e);
  keys[code] = true; if (e.code) down.set(e.code, code);
  if (code === 'Tab' ? flying() : SCROLL.includes(code) && !e.target?.closest?.('#menu')) e.preventDefault();   // (Space / arrows work the menu's buttons and lists)
  if (!e.repeat) handlers.forEach(h => h(code, e));
});
addEventListener('keyup', e => {
  if (e.key === 'Meta') { releaseAll(); return; }
  const code = down.get(e.code) || codeOf(e); down.delete(e.code);
  release(code, e);
});
addEventListener('blur', releaseAll);
export const input = {
  keys,
  key: (...codes) => codes.some(c => keys[c]),
  onPress: fn => handlers.push(fn),   // fn(code, event) — fired once per key press; code is layout-aware for letters
  onRelease: fn => releaseHandlers.push(fn),   // fn(code, event|null) — key released (null: window lost focus while held)
};
ctx.input = input;
