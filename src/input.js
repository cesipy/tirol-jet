import { ctx } from './ctx.js';
const keys = {};
const handlers = [];
addEventListener('keydown', e => {
  keys[e.code] = true;
  if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(e.code)) e.preventDefault();
  if (!e.repeat) handlers.forEach(h => h(e.code, e));
});
addEventListener('keyup', e => keys[e.code] = false);
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
export const input = {
  keys,
  key: (...codes) => codes.some(c => keys[c]),
  onPress: fn => handlers.push(fn),   // fn(code, event) — fired once per key press
};
ctx.input = input;
