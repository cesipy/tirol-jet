// Shared game context. Every module imports `ctx` and reads/writes fields on it.
// See ARCHITECTURE.md for the contract.
import * as THREE from 'three';
export { THREE };
export const DEG = Math.PI / 180;
export const ctx = {
  THREE,
  renderer: null, scene: null, camera: null,
  world: null,      // set by world.js
  plane: null,      // set by flight.js
  game: { mode: null, paused: true, view: 'chase', invert: false, t: 0, done: false, msgT: 0 },
  hudHooks: [],     // fn(hx, w, h)   — draw on the 2D HUD canvas (CSS pixels)
  miniHooks: [],    // fn(mx, toMini) — draw on the minimap canvas
  resetHooks: [],
  wind: new THREE.Vector3(),   // air-mass velocity (m/s) at the plane, set by environment.js; flight model uses airspeed = vel - wind
  turbulence: 0,               // 0..1 current turbulence intensity
  targets: [],      // {pos:Vector3, vel:Vector3, radius, alive, kind, hit(source)} — anything guns/missiles can hit   // fn(mode)       — called when a new game starts
  showMsg: () => {}, crash: () => {}, toScreen: null,
  audio: { burst() {}, tone() {} },
  fx: { explode() {} },   // + impact(pos, 'ground'|'roof'|'water') from effects.js (cannon hits)
  // combat polish (see ARCHITECTURE.md): salvo (weapons.js missile salvo lock), gunLead (weapons.js gun pipper solution),
  // eject (effects.js ejection sequence; plane.doomed = integrity 0, stick dead), radioCaption (audio.js callout subtitle)
  salvo: null, gunLead: null, eject: null, radioCaption: null,
  save: null,       // save.js: one localStorage profile 'tiroljet.v1' { get(path, def), set(path, v), exportJSON(), importJSON(text) }
  // event bus (event list + payloads: ARCHITECTURE.md "Event bus"): ctx.on(name, fn) -> unsubscribe, ctx.emit(name, data)
  on: null, emit: null,
};

// ---- event bus: a throwing listener is logged and skipped, it never breaks the emitter or the other listeners.
// '*' listeners see every event as fn(data, name) (debug: ctx.on('*', (d, n) => console.log(n, d))).
const listeners = new Map();   // name -> fn[] (replaced on change, so on / off inside a listener is safe)
function call(l, name, data) {
  for (const fn of l) { try { fn(data, name); } catch (e) { console.error(`ctx.emit('${name}') listener`, e); } }
}
ctx.on = (name, fn) => {
  if (typeof fn !== 'function') return () => {};
  listeners.set(name, [...(listeners.get(name) || []), fn]);
  return () => { const l = listeners.get(name); if (l) listeners.set(name, l.filter(f => f !== fn)); };
};
ctx.emit = (name, data = {}) => {
  const l = listeners.get(name), all = name !== '*' && listeners.get('*');
  if (l) call(l, name, data);
  if (all) call(all, name, data);
  return l ? l.length : 0;
};

// ---- a module update or hook that throws: report it (once per place and message) and carry on, so that one broken module cannot
// freeze the picture for good. main.js and hud.js call this from their loops.
const failures = new Set();
ctx.fail = (where, e) => {
  const k = `${where}: ${e?.message ?? e}`;
  if (failures.has(k)) return;
  failures.add(k);
  if (typeof reportError === 'function') reportError(e); else console.error(k, e);   // reportError: like an uncaught error (tests see it)
};
