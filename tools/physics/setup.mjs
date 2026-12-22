// Minimal browser-ish globals for importing game modules in node. Import this first (after register.mjs).
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
globalThis.window ??= globalThis;
const noop = () => {};
const el = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : el()), apply: () => el(), construct: () => el(), set: () => true });
globalThis.document ??= { createElement: () => el(), getElementById: () => el(), body: el(), addEventListener: noop, activeElement: null };
globalThis.addEventListener ??= noop; globalThis.removeEventListener ??= noop;
if (!globalThis.location) globalThis.location = { search: '', hash: '', href: 'http://localhost/' };
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: noop, removeItem: noop }, configurable: true, writable: true });   // (newer Node versions bring their own, which warns)
globalThis.requestAnimationFrame ??= noop;
globalThis.innerWidth ??= 1440; globalThis.innerHeight ??= 900; globalThis.devicePixelRatio ??= 1;
// load a data/*.js file (classic script that sets window.X)
export function loadData(name) {
  vm.runInThisContext(readFileSync(new URL(`../../data/${name}.js`, import.meta.url), 'utf8'), { filename: name + '.js' });
  // binary payloads the game fetches (data/terrain.bin): read from disk here
  const g = globalThis[name.toUpperCase()];
  if (g && typeof g.bin === 'string' && !g.buf) { const b = readFileSync(new URL(`../../${g.bin}`, import.meta.url)); g.buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
}
