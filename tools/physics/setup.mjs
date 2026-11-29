// Minimal browser-ish globals for importing game modules in node. Import this first (after register.mjs).
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
globalThis.window ??= globalThis;
const noop = () => {};
const el = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : el()), apply: () => el(), set: () => true });
globalThis.document ??= { createElement: () => el(), getElementById: () => el(), body: el(), addEventListener: noop };
globalThis.addEventListener ??= noop;
globalThis.requestAnimationFrame ??= noop;
globalThis.innerWidth ??= 1440; globalThis.innerHeight ??= 900; globalThis.devicePixelRatio ??= 1;
// load a data/*.js file (classic script that sets window.X)
export function loadData(name) {
  vm.runInThisContext(readFileSync(new URL(`../../data/${name}.js`, import.meta.url), 'utf8'), { filename: name + '.js' });
}
