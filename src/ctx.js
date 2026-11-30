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
};
