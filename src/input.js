import { ctx } from './ctx.js';
const keys = {};
const handlers = [], releaseHandlers = [];
// Letter keys follow the label printed on the keyboard (e.key), not the physical US position (e.code):
// on a German QWERTZ keyboard "Z" (flares) and "Y" (target) are swapped physically. Other keys keep e.code.
const codeOf = e => (e.key && e.key.length === 1 && /[a-z]/i.test(e.key)) ? 'Key' + e.key.toUpperCase() : e.code;
addEventListener('keydown', e => {
  const code = codeOf(e);
  keys[code] = true;
  if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(code)) e.preventDefault();
  if (!e.repeat) handlers.forEach(h => h(code, e));
});
addEventListener('keyup', e => { const code = codeOf(e); const was = keys[code]; keys[code] = false; keys[e.code] = false; if (was) releaseHandlers.forEach(h => h(code, e)); });
addEventListener('blur', () => { for (const k in keys) if (keys[k]) { keys[k] = false; releaseHandlers.forEach(h => h(k, null)); } });
export const input = {
  keys,
  key: (...codes) => codes.some(c => keys[c]),
  onPress: fn => handlers.push(fn),   // fn(code, event) — fired once per key press; code is layout-aware for letters
  onRelease: fn => releaseHandlers.push(fn),   // fn(code, event|null) — key released (null: window lost focus while held)
};
ctx.input = input;
