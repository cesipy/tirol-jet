import { ctx } from './ctx.js';
const keys = {};
const handlers = [];
// Letter keys follow the label printed on the keyboard (e.key), not the physical US position (e.code):
// on a German QWERTZ keyboard "Z" (flares) and "Y" (target) are swapped physically. Other keys keep e.code.
const codeOf = e => (e.key && e.key.length === 1 && /[a-z]/i.test(e.key)) ? 'Key' + e.key.toUpperCase() : e.code;
addEventListener('keydown', e => {
  const code = codeOf(e);
  keys[code] = true;
  if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(code)) e.preventDefault();
  if (!e.repeat) handlers.forEach(h => h(code, e));
});
addEventListener('keyup', e => { keys[codeOf(e)] = false; keys[e.code] = false; });
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
export const input = {
  keys,
  key: (...codes) => codes.some(c => keys[c]),
  onPress: fn => handlers.push(fn),   // fn(code, event) — fired once per key press; code is layout-aware for letters
};
ctx.input = input;
