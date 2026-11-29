// Node module-resolution hooks so the browser ES modules in src/ run unchanged under node:
//  * bare 'three' / 'three/addons/...' -> tests/node_modules/three (the browser uses an import map)
//  * every .js under src/ is loaded as an ES module (the project root has no package.json "type": "module")
// Same approach as tools/physics/hooks.mjs, but self-contained so tests don't depend on that folder.
const THREE_URL = new URL('../node_modules/three/build/three.module.js', import.meta.url).href;
const ADDONS = new URL('../node_modules/three/examples/jsm/', import.meta.url).href;
const SRC = new URL('../../src/', import.meta.url).href;
export async function resolve(spec, context, next) {
  if (spec === 'three') return { url: THREE_URL, shortCircuit: true };
  if (spec.startsWith('three/addons/')) return { url: ADDONS + spec.slice('three/addons/'.length), shortCircuit: true };
  return next(spec, context);
}
export async function load(url, context, next) {
  if (url.startsWith(SRC) && url.endsWith('.js')) return next(url, { ...context, format: 'module' });
  return next(url, context);
}
