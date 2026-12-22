// Import FIRST in every unit test (before any dynamic import of src/ modules).
// Registers the 'three' resolver and installs minimal browser-ish globals.
import { register } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
register('./hooks.mjs', import.meta.url);

globalThis.window ??= globalThis;
const noop = () => {};
// a do-anything DOM stub: every property access / call returns another stub
const el = () => new Proxy(function () {}, {
  get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : el()),
  apply: () => el(), construct: () => el(), set: () => true,
});
globalThis.document ??= { createElement: () => el(), getElementById: () => el(), body: el(), addEventListener: noop, activeElement: null };
globalThis.addEventListener ??= noop;
globalThis.removeEventListener ??= noop;
globalThis.requestAnimationFrame ??= noop;
globalThis.innerWidth ??= 1280; globalThis.innerHeight ??= 720; globalThis.devicePixelRatio ??= 1;
globalThis.localStorage ??= { getItem: () => null, setItem: noop, removeItem: noop };
if (!globalThis.location) globalThis.location = { search: '', hash: '', href: 'http://localhost/' };

export const ROOT = new URL('../../', import.meta.url);
export const SRC = new URL('src/', ROOT);
export const hasSrc = name => existsSync(new URL(name, SRC));
export const hasData = name => existsSync(new URL(`data/${name}.js`, ROOT));
// load a data/*.js file (classic script that sets window.X); returns false if missing
export function loadData(name) {
  const u = new URL(`data/${name}.js`, ROOT);
  if (!existsSync(u)) return false;
  vm.runInThisContext(readFileSync(u, 'utf8'), { filename: name + '.js' });
  // binary payloads the game fetches (data/terrain.bin, data/forest.bin): read from disk here
  const g = globalThis[name.toUpperCase()];
  if (g && typeof g.bin === 'string' && !g.buf) { const b = readFileSync(new URL(g.bin, ROOT)); g.buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
  if (g && typeof g.relief === 'string' && !g.reliefBuf) { const b = readFileSync(new URL(g.relief, ROOT)); g.reliefBuf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
  return true;
}
export const readSrc = name => readFileSync(new URL(name, SRC), 'utf8');
// import a src module, or return null (with reason) if it's missing / throws on import
// A module that EXISTS but fails to import (syntax error, throw at load) is a real failure: it is recorded in
// importFailures and every test file calls assertImports() so the run goes red instead of silently skipping.
export const importFailures = [];
export async function tryImport(name) {
  if (!hasSrc(name)) return { mod: null, err: `src/${name} not present yet` };
  try { return { mod: await import(new URL(name, SRC).href), err: null }; }
  catch (e) { const err = `import src/${name} failed: ${String(e.stack || e).split('\n').slice(0, 4).join(' | ')}`; importFailures.push(err); return { mod: null, err }; }
}
export async function assertImports(test) {
  const { default: assert } = await import('node:assert/strict');
  test('all src modules used by this file import cleanly', () => assert.deepEqual(importFailures, []));
}
