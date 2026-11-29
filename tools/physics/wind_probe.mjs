// Samples the environment.js wind field over the real map and prints statistics.
// node --import ./register.mjs wind_probe.mjs
import { loadData } from './setup.mjs';
loadData('terrain'); loadData('buildings');
const { ctx, THREE } = await import('../../src/ctx.js');
const { world } = await import('../../src/world.js');
const env = await import('../../src/environment.js');
ctx.statHooks = []; ctx.hudHooks = []; ctx.resetHooks = [];
await env.init();
console.log('buildings decoded', ctx.env.buildings, 'in', ctx.env.buildMs, 'ms');
const p = new THREE.Vector3(), w = new THREE.Vector3();
const fmt = v => `${v.x.toFixed(1).padStart(5)} ${v.y.toFixed(1).padStart(5)} ${v.z.toFixed(1).padStart(5)} |h|=${Math.hypot(v.x, v.z).toFixed(1)}`;
function at(name, pos, aglList = [2, 50, 300, 1000, 2500]) {
  for (const a of aglList) {
    p.set(pos.x, world.heightAt(pos.x, pos.z) + a, pos.z);
    ctx.windAt(p, w);
    console.log(`${name.padEnd(22)} agl ${String(a).padStart(4)} alt ${Math.round(p.y).toString().padStart(4)}: ${fmt(w)} turb ${ctx.lastTurbAt.toFixed(2)}  dbg v${ctx.env.dbg.valley.toFixed(1)} s${ctx.env.dbg.synoptic.toFixed(1)} f${ctx.env.dbg.foehn.toFixed(1)} oro${ctx.env.dbg.oro.toFixed(1)} th${ctx.env.dbg.thermal.toFixed(1)} σ${ctx.env.dbg.gustSigma.toFixed(1)}`);
  }
}
const R = world.RUNWAY, mid = R.a.clone().lerp(R.b, 0.5);
at('runway mid', mid, [0, 5, 30, 100, 300]);
for (const n of ['Innsbruck', 'Absam', 'Gnadenwald', 'Hafelekar', 'Patscherkofel', 'Bergisel', 'Igls', 'Bettelwurf']) at(n, world.place(n).p);
// statistics on a grid
let maxRw = 0, maxV = 0, maxH = 0, sumT = 0, n = 0, upd = 0;
for (let x = -world.WM / 2 + 500; x < world.WM / 2; x += 400) for (let z = -world.DM / 2 + 500; z < world.DM / 2; z += 400) for (const a of [5, 100, 400, 1200]) {
  p.set(x, world.heightAt(x, z) + a, z); ctx.windAt(p, w);
  maxV = Math.max(maxV, Math.abs(w.y)); maxH = Math.max(maxH, Math.hypot(w.x, w.z)); sumT += ctx.lastTurbAt; n++; if (w.y > 1.5) upd++;
}
for (let t = 0; t <= 1; t += 0.02) for (const off of [-300, 0, 300]) for (const a of [0, 3, 20, 60]) {
  p.copy(R.a).lerp(R.b, t); p.z += off; p.x += off * 0.1; p.y = world.heightAt(p.x, p.z) + a;
  for (let k = 0; k < 20; k++) { ctx.windAt(p, w, k * 3.7); maxRw = Math.max(maxRw, w.length()); }
}
console.log({ samples: n, maxVertical: maxV.toFixed(1), maxHoriz: maxH.toFixed(1), meanTurb: (sumT / n).toFixed(2), liftShare: (upd / n).toFixed(2), maxRunwayLowLevel: maxRw.toFixed(2) });
// time series along a flight path to judge gust smoothness
p.set(mid.x, 900, mid.z); let last = null, maxStep = 0;
for (let k = 0; k < 600; k++) { p.x += 250 / 60; ctx.windAt(p, w, k / 60); if (last) maxStep = Math.max(maxStep, w.distanceTo(last)); last = w.clone(); }
console.log('max per-frame wind change at 250 m/s, 60fps:', maxStep.toFixed(2), 'm/s');
const t0 = performance.now(); for (let k = 0; k < 20000; k++) { p.set(k % 3000, 1500, 200); ctx.windAt(p, w); }
console.log('windAt cost', ((performance.now() - t0) / 20000 * 1000).toFixed(2), 'µs');
// building probe
let hits = 0; const tq = performance.now();
for (let k = 0; k < 200000; k++) { const x = (Math.random() - 0.5) * 8000 + world.place('Innsbruck').p.x, z = (Math.random() - 0.5) * 6000 + world.place('Innsbruck').p.z; p.set(x, world.heightAt(x, z) + 5, z); if (ctx.buildingHit(p)) hits++; }
console.log('buildingHit: random points 5 m AGL in Innsbruck hit', (hits / 2000).toFixed(1), '%; cost', ((performance.now() - tq) / 200).toFixed(2), 'µs');
// building sanity: centroid of a few buildings inside/above
{
  const { ENV } = ctx.env; let ok = 0, tot = 0;
  for (let k = 0; k < 2000; k += 37) {
    // find centroid via buildingTopAt on random points in Innsbruck until we hit a roof
    const c = world.place('Innsbruck').p, x = c.x + (k * 7919 % 4000) - 2000, z = c.z + (k * 104729 % 3000) - 1500;
    const top = ctx.buildingTopAt(x, z); if (top === -Infinity) continue;
    tot++;
    const inside = ctx.buildingHit(new THREE.Vector3(x, top - 1, z)), above = ctx.buildingHit(new THREE.Vector3(x, top + 1, z));
    if (inside && !above) ok++;
  }
  console.log(`building inside/above consistency ${ok}/${tot}`);
  // fly a fake plane low through the city with environment.update and see it crash
  const pl = ctx.plane = { pos: new THREE.Vector3(), fwd: new THREE.Vector3(1, 0, 0), right: new THREE.Vector3(0, 0, 1), alive: true, onGround: false };
  ctx.game = { mode: 'free', paused: false }; let crashed = null; ctx.crash = r => { crashed = r; pl.alive = false; };
  const c = world.place('Innsbruck').p; pl.pos.set(c.x - 3000, 0, c.z);
  for (let f = 0; f < 600 && !crashed; f++) { pl.pos.x += 250 / 30; pl.pos.y = world.heightAt(pl.pos.x, pl.pos.z) + 12; env.update(1 / 30, f / 30); }
  console.log('fake plane at 12 m AGL through Innsbruck:', crashed ? `crashed "${crashed}" at x=${Math.round(pl.pos.x - c.x)} m from centre` : 'no crash');
}
// flight model in the real wind field: neutral stick, 600 km/h, along the Nordkette ridge line and over the valley
{
  const fl = await import('../../src/flight.js').catch(() => null);
  if (fl?.flightStep) {
    for (const [name, alt, from, to] of [['valley 900 m', 900, 'Völs', 'Hall'], ['Nordkette 2600 m', 2600, 'Hafelekar', 'Bettelwurf'], ['Patscherkofel 2400 m', 2400, 'Igls', 'Glungezer']]) {
      const s = fl.makeState(), a = world.place(from).p, b = world.place(to).p, hdg = Math.atan2(b.x - a.x, -(b.z - a.z));
      s.pos.set(a.x, alt, a.z); s.q.setFromEuler(new THREE.Euler(0.03, -hdg, 0, 'YXZ'));
      s.vel.set(Math.sin(hdg), 0, -Math.cos(hdg)).multiplyScalar(167); s.throttle = 0.6; s.engine = 0.65;
      const env = { heightAt: world.heightAt, wind: new THREE.Vector3(), turbulence: 0, rand: Math.random };
      let gMin = 9, gMax = -9, hMin = 1e9, hMax = -1e9, tMax = 0;
      for (let t = 0; t < 40; t += 1 / 60) {
        ctx.windAt(s.pos, env.wind, t); env.turbulence = ctx.lastTurbAt; tMax = Math.max(tMax, env.turbulence);
        const ev = fl.flightStep(s, { roll: Math.max(-1, Math.min(1, -Math.atan2(-s.right.y, s.up.y) * 2.5)) }, env, 1 / 60);
        if (ev.crashed) { console.log(name, 'crashed', ev.crashed); break; }
        gMin = Math.min(gMin, s.gLoad); gMax = Math.max(gMax, s.gLoad); hMin = Math.min(hMin, s.pos.y); hMax = Math.max(hMax, s.pos.y);
      }
      console.log(`flightStep in wind, ${name}: G ${gMin.toFixed(2)}..${gMax.toFixed(2)}, altitude ${Math.round(hMin)}..${Math.round(hMax)} m, max turb ${tMax.toFixed(2)}`);
    }
  }
}
