// Fuel, bingo, live mass, ground service (refuel + rearm + repair) at LOWI. Optional module (init / update).
//
//  · Mass: plane.mass = EMPTY + internal fuel + stores (missiles.js stock, bombs.js stock + FAEB 950 kg, gun rounds counted here from the bus
//    'gunFire' events). flight.js uses state.mass (falls back to FM.mass without this module).
//  · Fuel flow = thrust × TSFC: TSFC from the EJ200 data (dry ~22 g/kN·s, reheat ~49 g/kN·s), rising with Mach (ram drag),
//    at least the idle flow while the engines run. Full internal fuel at 600 m (tests/unit/fuel.test.mjs): ~4 min of continuous
//    full reheat (M 1.1, ~22 kg/s), ~21 min at max dry (M 0.9), ~28 min at 70 % (~1,000 km/h), ~25 min mixed with 5 % reheat;
//    every further 5 % of the time in reheat costs ~3-4 min.
//  · 0 fuel: plane.flameout (flight.js: the engines spool down to 0 thrust, the jet glides). HUD: FUEL cell (kg + minutes at the
//    current flow), BINGO / FUEL LOW / FLAMEOUT annunciators + timed master warnings.
//  · Bingo = fuel for the way back to LOWI (distance × route factor at cruise flow) + landing reserve.
//  · Ground service (not in the landing check ride): stopped (< 1 m/s) on the runway / apron at LOWI with something to fill → SERVICE_T s of refuelling with a
//    progress message, then missiles / bombs / gun / flares+chaff refilled and the airframe repaired; works in every mode.
//  · Limits: settings.fuel 'real' | 'unlimited' (save profile); unset = by difficulty (easy → unbegrenzt, normal / hard →
//    realistisch). Race mode and the tutorial never burn fuel. Landing check (mode 'landing') starts with LANDING_FUEL.
//  · Bus: 'bingo' {fuel, dist, need}, 'fuelLow' {fuel}, 'fuelOut' {}, 'refuel' {kg, fuel, mode}.
//  · ctx.fuel = { state, FUEL, limited(), setting(), setSetting(v), refill(), mass(), bingoKg(), total (kg burnt, all flights),
//    fast (debug burn multiplier, ?fuelfast=N) }. Pure maths exported for tests/unit/fuel.test.mjs.
import { ctx, THREE } from './ctx.js';
import { save } from './save.js';
import { L, de } from './i18n.js';
import { FM } from './flight.js';
import { FAEB } from './faeb.js';

const clamp = THREE.MathUtils.clamp;
// ---------------------------------------------------------------- constants (sources / reasoning in the comments)
export const FUEL = {
  emptyKg: 11000,        // Eurofighter Typhoon basic empty mass ~11,000 kg (manufacturer / RAF fact sheet)
  internalKg: 4996,      // internal fuel ~4,996 kg (manufacturer data; no drop tanks in the game)
  missileKg: 120,        // per missile: game mix of IRIS-T (87 kg), AMRAAM (152 kg), Meteor (190 kg)
  bombKg: 230,           // per bomb: 500-lb class (GBU-12 Paveway II ~227 kg)
  faebKg: FAEB.massKg,   // the FAEB on the centreline pylon: 950 kg, 2,000-lb class fuel-air bomb (faeb.js)
  gunRounds: 150,        // Mauser BK-27: 150 rounds
  roundKg: 0.52,         // 27×145 mm round ~516 g
  tsfcDry: 22,           // g/(kN·s) ≈ 0.78 lb/(lbf·h): EJ200 at max dry (published 21-23)
  tsfcAb: 49,            // g/(kN·s) ≈ 1.73 lb/(lbf·h): EJ200 at max reheat
  machK: 0.5,            // TSFC × (1 + machK·M): ram drag raises the specific consumption with flight Mach
  idleFlow: 0.12,        // kg/s, both engines at ground idle (~430 kg/h)
  cruiseV: 230,          // m/s (~830 km/h) economical transit for the bingo estimate
  cruiseFlow: 1.6,       // kg/s at that transit (thrust ≈ drag ≈ 50 kN at ~3 km: 50 kN × 22 × 1.35 g/kN·s ≈ 1.5 kg/s)
  routeK: 1.2,           // valleys / approach: the way home is ~20 % longer than the straight line
  reserveKg: 400,        // landing reserve (~4 min at cruise flow)
  lowKg: 800,            // FUEL LOW caution (~16 %)
  serviceT: 6,           // s for the ground service
  serviceR: 450,         // m from the runway centreline segment that counts as "at LOWI" (runway + apron)
  landingFuel: 1500,     // kg at the start of the landing check ride (a typical recovery fuel)
};

// ---------------------------------------------------------------- pure maths
// kg/s for thrust (N), spooled engine fraction (1 = max dry, FM.abFactor = max reheat) and Mach
export function fuelFlow(thrustN, engine, mach = 0, abFactor = FM.abFactor) {
  if (!(engine > 0.005)) return 0;   // flamed out / spooled down
  const ab = clamp((engine - 1) / (abFactor - 1), 0, 1);
  const tsfc = (FUEL.tsfcDry + (FUEL.tsfcAb - FUEL.tsfcDry) * ab) * (1 + FUEL.machK * clamp(mach || 0, 0, 1.6));
  return Math.max(FUEL.idleFlow, Math.max(0, thrustN) / 1000 * tsfc / 1000);
}
export const storesKg = ({ missiles = 0, bombs = 0, faeb = 0, rounds = 0 } = {}) => missiles * FUEL.missileKg + bombs * FUEL.bombKg + faeb * FUEL.faebKg + rounds * FUEL.roundKg;
export const massOf = (fuel, stores) => FUEL.emptyKg + Math.max(0, fuel) + storesKg(stores);
// fuel (kg) needed to get back to LOWI from dist (m, straight line) and land with the reserve
export const bingoFuel = dist => FUEL.reserveKg + Math.max(0, dist) * FUEL.routeK / FUEL.cruiseV * FUEL.cruiseFlow;
// minutes left at flow (kg/s); Infinity without flow
export const minutesLeft = (fuel, flow) => (flow > 1e-6 ? Math.max(0, fuel) / flow / 60 : Infinity);
// limits on? setting 'real' | 'unlimited' | undefined (= by difficulty), mode, tutorial
export function limitsOn(setting, difficulty, mode, tutorial = false) {
  if (mode === 'race' || tutorial || !mode) return false;
  const s = setting === 'real' || setting === 'unlimited' ? setting : difficulty === 'easy' ? 'unlimited' : 'real';
  return s === 'real';
}

// ---------------------------------------------------------------- game state
const S = { fuel: FUEL.internalKg, rounds: FUEL.gunRounds, flow: 0, total: 0, bingo: false, low: false, out: false,
  svc: null, svcDone: false, prevAlive: true, warn: '', warnT: 0, msgT: 0 };
let fast = Math.max(1, +new URLSearchParams(globalThis.location?.search || '').get('fuelfast') || 1);
const setting = () => { const v = save.get('settings.fuel'); return v === 'real' || v === 'unlimited' ? v : (ctx.game.difficulty === 'easy' ? 'unlimited' : 'real'); };
const limited = () => limitsOn(save.get('settings.fuel'), ctx.game.difficulty, ctx.game.mode, !!ctx.tutorialActive);
const stores = () => ({ missiles: ctx.missiles?.stock ?? 0, bombs: ctx.bombs?.stock ?? 0, faeb: ctx.bombs?.faebStock ?? 0, rounds: S.rounds });
const startFuel = mode => (mode === 'landing' ? FUEL.landingFuel : FUEL.internalKg);
function rwDist(p) {   // horizontal distance to the runway centreline segment (m)
  const R = ctx.world.RUNWAY, dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L2 = dx * dx + dz * dz;
  const t = clamp(((p.x - R.a.x) * dx + (p.z - R.a.z) * dz) / L2, 0, 1);
  return Math.hypot(p.x - R.a.x - dx * t, p.z - R.a.z - dz * t);
}
function lowiDist(p) { const R = ctx.world.RUNWAY; return Math.hypot(p.x - (R.a.x + R.b.x) / 2, p.z - (R.a.z + R.b.z) / 2); }
function warn(txt, secs) { S.warn = txt; S.warnT = secs; }
function resetFlags() { S.bingo = S.low = S.out = false; S.svc = null; S.svcDone = false; S.warn = ''; S.warnT = 0; if (ctx.plane) ctx.plane.flameout = false; }
function refill(fuel = startFuel(ctx.game.mode)) { S.fuel = fuel; S.rounds = FUEL.gunRounds; resetFlags(); }

// ---------------------------------------------------------------- ground service at LOWI
function needsService() {
  const m = ctx.missiles, b = ctx.bombs, hp = ctx.player?.health;
  return S.fuel < FUEL.internalKg - 5 || S.rounds < FUEL.gunRounds || (m && m.stock < m.max) || (b && b.max && b.stock < b.max) || (b && b.faebMax && b.faebStock < b.faebMax) || !!ctx.threats?.needsRefill?.() || (hp != null && hp < 100);
}
function service(dt) {
  const P = ctx.plane;
  if (!P.onGround) { if (P.airT > 3) S.svcDone = false; if (S.svc) S.svc = null; return; }
  const here = P.alive && !P.doomed && rwDist(P.pos) < FUEL.serviceR;
  const stopped = (P.gSpeed ?? P.speed) < 1;
  if (S.svc && !stopped) { S.svc = null; ctx.showMsg(L('Refuelling aborted', 'Betankung abgebrochen'), 1.5); return; }
  if (!S.svc) {
    if (S.svcDone || !here || !stopped || P.landRoll || ctx.game.mode === 'landing' || !needsService()) return;   // (check ride: graded stop)
    S.svc = { t: 0, fuel0: S.fuel };
    ctx.audio.tone?.(500, 700, 0.12, 0.05, 'square');
  }
  const v = S.svc; v.t += dt;
  const k = clamp(v.t / FUEL.serviceT, 0, 1), lim = limited();
  if (lim) S.fuel = v.fuel0 + (FUEL.internalKg - v.fuel0) * k;
  if ((S.msgT -= dt) <= 0 && k < 1) {
    S.msgT = 0.25;
    ctx.showMsg(L(`Ground service LOWI · ${Math.round(k * 100)} %<br><span style="font-size:20px">Refuelling · rearming – hold the brake</span>`, `Bodendienst LOWI · ${Math.round(k * 100)} %<br><span style="font-size:20px">Betanken · Aufmunitionieren – Bremse halten</span>`), 0.6);
  }
  if (k < 1) return;
  // done: refill every store the modules keep, repair, flags off
  const kg = Math.round(FUEL.internalKg - v.fuel0);
  S.fuel = Math.max(S.fuel, lim ? FUEL.internalKg : S.fuel); S.rounds = FUEL.gunRounds;
  ctx.missiles?.refill?.(); ctx.bombs?.refill?.(); ctx.threats?.refill?.(); ctx.illumFlares?.reset?.(); ctx.player?.reset?.();
  S.svc = null; S.svcDone = true; S.bingo = S.low = S.out = false; P.flameout = false;
  ctx.showMsg(L(`Refuelled · rearmed · repaired<br><span style="font-size:20px">${lim ? `+${kg.toLocaleString('en-US')} kg fuel · ` : ''}cleared for take-off</span>`, `Betankt · Aufmunitioniert · Repariert<br><span style="font-size:20px">${lim ? `+${kg.toLocaleString('de-AT')} kg Treibstoff · ` : ''}frei zum Start</span>`), 3);
  ctx.audio.tone?.(600, 900, 0.2, 0.06, 'square');
  ctx.emit('refuel', { kg: lim ? kg : 0, fuel: Math.round(S.fuel), mode: ctx.game.mode });
}

// ---------------------------------------------------------------- HUD
const nf = v => Math.round(v).toLocaleString(de ? 'de-AT' : 'en-US');
function statHook() {
  const g = ctx.game, P = ctx.plane;
  if (!g.mode || !P) return '';
  const lim = limited();
  if (!lim) return `<span class="k">FUEL</span><span class="v">${nf(S.fuel)}</span><span class="u">kg · ∞</span>`;
  const m = minutesLeft(S.fuel, S.flow), mt = Number.isFinite(m) ? (m >= 99 ? '99+' : de ? m.toFixed(m < 10 ? 1 : 0).replace('.', ',') : m.toFixed(m < 10 ? 1 : 0)) + ' min' : '–';
  const col = S.out || S.bingo ? '#ff6050' : S.low ? '#ffd040' : '';
  const ann = S.out && !P.onGround ? '<b style="color:#ff6050">FLAMEOUT</b> ' : S.bingo ? '<b style="color:#ff6050">BINGO</b> ' : S.low ? '<b style="color:#ffd040">FUEL LOW</b> ' : '';
  return `${ann}<span class="k">FUEL</span><span class="v"${col ? ` style="color:${col}"` : ''}>${nf(S.fuel)}</span><span class="u">kg · ${mt}</span>`;
}

// ---------------------------------------------------------------- init / update
export function init() {
  ctx.fuel = {
    state: S, FUEL, limited, setting, refill, bingoKg: () => bingoFuel(lowiDist(ctx.plane.pos)),
    setSetting(v) { if (v === 'real' || v === 'unlimited') save.set('settings.fuel', v); else save.del('settings.fuel'); },
    mass: () => massOf(S.fuel, stores()), get total() { return S.total; },
    get fast() { return fast; }, set fast(n) { fast = Math.max(1, +n || 1); },
  };
  ctx.resetHooks.push(mode => { refill(startFuel(mode)); S.prevAlive = true; });
  ctx.on('gunFire', () => { if (S.rounds > 0) S.rounds--; });
  ctx.statHooks?.push(statHook);
  const prevWarn = ctx.warning;
  ctx.warning = () => {
    const w = prevWarn?.(); if (w) return w;
    const P = ctx.plane;
    if (!P?.alive || !ctx.game.mode || S.warnT <= 0) return '';
    return S.warn;
  };
  if (ctx.plane) ctx.plane.mass = massOf(S.fuel, stores());
}
export function update(dt) {
  const g = ctx.game, P = ctx.plane;
  if (!g.mode || !P) return;
  if (P.alive && !S.prevAlive) refill(startFuel(g.mode));   // new jet after a crash: full tanks
  S.prevAlive = P.alive;
  if (!g.paused && P.alive) {
    if (S.warnT > 0) S.warnT -= dt;
    const flow = fuelFlow(P.thrust, P.engine, P.mach);
    S.flow += (flow - S.flow) * (1 - Math.exp(-dt / 1.5));
    const lim = limited(), burn = Math.min(lim ? S.fuel : Infinity, flow * dt * fast);
    S.total += burn;
    if (lim) S.fuel = Math.max(0, S.fuel - burn);
    if (lim && S.fuel <= 0 && !S.out) {
      S.out = true; P.flameout = true;
      warn('FLAMEOUT', 8);
      ctx.showMsg(L('Engines out – fuel exhausted<br><span style="font-size:20px">Glide · find the nearest field</span>', 'Triebwerke aus – Treibstoff leer<br><span style="font-size:20px">Gleitflug · nächstes Feld suchen</span>'), 4);
      ctx.emit('fuelOut', {});
    } else if (S.fuel > 0 && S.out) { S.out = false; P.flameout = false; }
    if (!lim && P.flameout) P.flameout = false;
    // bingo: just enough for the way home (airborne only), re-armed once well above it again
    if (lim && !P.onGround) {
      const dist = lowiDist(P.pos), need = bingoFuel(dist);
      if (!S.bingo && S.fuel > 0 && S.fuel <= need) {
        S.bingo = true; warn('BINGO FUEL', 6);
        ctx.showMsg(L(`BINGO FUEL<br><span style="font-size:20px">Return to Innsbruck · ${(dist / 1000).toFixed(0)} km · ${nf(S.fuel)} kg</span>`, `BINGO FUEL<br><span style="font-size:20px">Zurück nach Innsbruck · ${(dist / 1000).toFixed(0)} km · ${nf(S.fuel)} kg</span>`), 4);
        ctx.radioCaption = { text: L(`Bingo fuel – steer Innsbruck, ${(dist / 1000).toFixed(0)} km`, `Bingo Fuel – Kurs Innsbruck, ${(dist / 1000).toFixed(0)} km`), kind: 'tower', at: performance.now() };
        ctx.emit('bingo', { fuel: Math.round(S.fuel), dist: Math.round(dist), need: Math.round(need) });
      } else if (S.bingo && S.fuel > need + 250) S.bingo = false;
      if (!S.low && S.fuel > 0 && S.fuel <= FUEL.lowKg) {
        S.low = true; if (!S.bingo || S.warnT <= 0) warn('FUEL LOW', 5);
        ctx.emit('fuelLow', { fuel: Math.round(S.fuel) });
      }
    }
    if (S.low && S.fuel > FUEL.lowKg + 200) S.low = false;
    service(dt);
  }
  P.mass = massOf(S.fuel, stores());
}
export const _test = { S, service, needsService };
