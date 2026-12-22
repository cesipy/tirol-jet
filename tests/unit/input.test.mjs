// src/input.js: layout-aware key codes, browser shortcuts, no stuck keys, Tab / Space in the menu.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const L = {};   // the window listeners input.js registers (set before tests/lib/setup.mjs installs its no-op stub)
globalThis.addEventListener = (type, fn) => { (L[type] ||= []).push(fn); };
const { tryImport, assertImports } = await import('../lib/setup.mjs');
const { mod: c } = await tryImport('ctx.js');
const { mod, err } = await tryImport('input.js');
const skip = err || undefined, input = mod?.input, ctx = c?.ctx;

const ev = (code, key, o = {}) => ({ code, key, repeat: false, metaKey: false, ctrlKey: false, prevented: false, preventDefault() { this.prevented = true; }, ...o });
const fire = (type, e) => { for (const f of L[type]) f(e); return e; };
const down = (code, key, o) => fire('keydown', ev(code, key, o)), up = (code, key, o) => fire('keyup', ev(code, key, o));
const presses = [], releases = [];
input?.onPress(code => presses.push(code)); input?.onRelease(code => releases.push(code));
const clear = () => { fire('blur', {}); presses.length = releases.length = 0; Object.assign(ctx.game, { mode: null, paused: true }); ctx.photo = null; };
const inMenu = { target: { closest: s => (s.includes('#menu') ? {} : null) } }, onPage = { target: { closest: () => null } };

test('letters follow the printed label, other keys the physical code', { skip }, () => {
  clear();
  down('KeyY', 'z'); assert.ok(input.key('KeyZ')); assert.ok(!input.key('KeyY')); up('KeyY', 'z'); assert.ok(!input.key('KeyZ'));
  down('Digit9', '9'); assert.deepEqual(presses, ['KeyZ', 'Digit9']); up('Digit9', '9');
  assert.deepEqual(releases, ['KeyZ', 'Digit9']);
});
test('Cmd / Ctrl + key is left to the browser: no game key, no preventDefault', { skip }, () => {
  clear(); Object.assign(ctx.game, { mode: 'free', paused: false });
  for (const o of [{ metaKey: true }, { ctrlKey: true }]) for (const [code, key] of [['KeyC', 'c'], ['KeyV', 'v'], ['KeyR', 'r'], ['Tab', 'Tab']]) {
    const e = down(code, key, o);
    assert.equal(e.prevented, false, `${key} not blocked`); assert.ok(!input.key(code), `${code} not held`);
  }
  assert.deepEqual(presses, []);
});
test('keys held when Cmd goes down are released (macOS sends no keyup for them)', { skip }, () => {
  clear();
  down('KeyW', 'w'); down('ShiftLeft', 'Shift'); assert.ok(input.key('KeyW'));
  down('MetaLeft', 'Meta', { metaKey: true });
  assert.ok(!input.key('KeyW') && !input.key('ShiftLeft')); assert.deepEqual(releases.sort(), ['KeyW', 'ShiftLeft']);
  up('MetaLeft', 'Meta'); down('KeyW', 'w'); assert.ok(input.key('KeyW'), 'works again afterwards');
});
test('no stuck key when a modifier changes the character before the release', { skip }, () => {
  clear();
  down('KeyY', 'z'); up('KeyY', 'Ω');            // QWERTZ, Alt pressed in between
  assert.ok(!input.key('KeyZ') && !input.key('KeyY')); assert.deepEqual(releases, ['KeyZ']);
});
test('Ctrl pressed while a key is held does not make it stick', { skip }, () => {
  clear();
  down('KeyA', 'a'); down('ControlLeft', 'Control', { ctrlKey: true }); up('KeyA', 'a', { ctrlKey: true });
  assert.ok(!input.key('KeyA'));
});
test('Tab: target selection in flight, keyboard focus in the menu', { skip }, () => {
  clear();
  assert.equal(down('Tab', 'Tab', inMenu).prevented, false, 'start menu'); up('Tab', 'Tab');
  Object.assign(ctx.game, { mode: 'free', paused: true });
  assert.equal(down('Tab', 'Tab', onPage).prevented, false, 'pause menu / debrief card'); up('Tab', 'Tab');
  ctx.game.paused = false; assert.equal(down('Tab', 'Tab', onPage).prevented, true, 'flying'); up('Tab', 'Tab');
  Object.assign(ctx.game, { paused: true }); ctx.photo = { active: true }; assert.equal(down('Tab', 'Tab', onPage).prevented, true, 'photo mode');
});
test('Space and arrows never scroll the page, but work the controls of the menu', { skip }, () => {
  clear();
  for (const [code, key] of [['Space', ' '], ['ArrowDown', 'ArrowDown']]) {
    assert.equal(down(code, key, onPage).prevented, true); up(code, key);
    assert.equal(down(code, key, inMenu).prevented, false); up(code, key);
  }
});

await assertImports(test);
