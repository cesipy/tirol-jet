// Combat mode "Luftkampf · Alarmrotte" (game.mode 'combat'): waves of fictional enemy forces ("Feindkräfte") of the fictional
// exercise "Übung Alpenschild". Optional module (auto-loaded by main.js): export init() + update(dt, now).
//
// Wave director: wave n is announced with a poster banner (ctx.showMsg) + radio lines, then its units spawn; when all are
// destroyed (or escaped, bombers) a short breather follows. waveSpec(n):
//   n % 8 == 4   "boss": armoured train on the Unterinntalbahn (wave 4, 12, 20, ...; see below), 1-2 bandits
//   n % 8 == 0   "boss": a fortified radar/SAM complex with a fighter escort (wave 8, 16, ...; from wave 16 one is an ace)
//   n % 4 == 3   "Bomberverband / Gunship-Eskorte" (wave 3, 7, 11, ...): 1-3 bombers (difficulty / wave scaled) on a leg across
//                the map to a remote valley drop point and out again, escorted by min(diff().maxAir, 1-2) aces
//   n % 5 == 0   "Nachteinsatz" (night op): if it is not already night and sky.js' setTimeOfDay is there, the wave fades to
//                "Blue hour" (radio line) and the previous time of day comes back when the wave is cleared / on reset
//   other waves: helis, convoys, bandits; from wave 6 every even regular wave one of the bandits is an ace
// Units (all procedural low-poly, generic / fictional designs):
//   fighter  "BANDIT"  delta-wing jet; dogfight AI (engage = lag/lead pursuit, defensive = break turns + reversals,
//                      extend = unload and run), cannon bursts, now and then a missile; drops flares against missiles.
//                      Now and then (one at a time, plain bandits only) it goes for the AI wingman instead of the player.
//   ace      "ASS"     same airframe, red nose / fin / wing tips. Higher g, quicker reactions, more flares, keeps its energy
//                      (unloads below ~215 m/s), lag pursuit far off the tail -> lead pursuit with the player's own turn
//                      (smoothed player acceleration) close in, rolling scissors when defensive, missiles more often.
//                      Beatable: speed only changes through the energy equation, so a hard player deceleration (Cobra,
//                      plane.cobra.active, or > ~22 m/s² of braking) with the AI close behind commits it to an overshoot
//                      (1-2.6 s flying on, no gun; aces try a high yo-yo) -> the player gets a shot.
//   bomber   "BOMBER"  twin-engine high-wing transport / gunship (~32 m span, T-tail, spinning props), 140 m/s, 3.3-3.7 km
//                      MSL and >= 1.4 km above the terrain ahead; flies BOMBER_LEGS (entry -> remote drop point -> exit,
//                      never a town); escapes (no points) when it leaves the map. Dorsal turret (upper hemisphere) + tail
//                      turret (63° rear cone) fire tracer bursts at the player (or the wingman) within ~1.5 km, difficulty-
//                      scaled accuracy. 360 HP (3 missiles; missile hits on bombers / aces count once per frame), engine
//                      smoke below 65 %, fire below 35 %, burning spiralling wreck with secondary explosions.
//   heli               attack helicopter flying low along side valleys; terrain-masked (it is only in ctx.targets while the
//                      player has line of sight or is within 1.5 km); pops up and fires unguided rocket salvos.
//   vehicle / aa       convoy of 4-6 armoured vehicles on valley tracks, one mobile flak vehicle (tracer bursts < ~3 km).
//   sam / radar / aa   boss complex: radar (guides the SAMs), 3 SAM launchers, 2 flak guns.
//   train    armoured supply train (fictional): 8 cars, each its own target (u.train = the train, u.ci = car index):
//            kind 'train' variant loco ("LOK", 260 HP) / armor / cargo / radar ("RADARWAGEN": guides the SAM car),
//            kind 'aa' variant 'car' ("FLAKWAGEN" x2, aa logic) and kind 'sam' variant 'car' ("SAM-WAGEN"). Pools are keyed
//            kind:variant ('train:loco', 'aa:car', ...). Runs westwards on the real Unterinntalbahn (OSM, tools/build_rail.py):
//            the remote stretch from the east map edge (x 16.9 km) to the short tunnel / gallery at x 11.4 km, z -3.4 km
//            (escape point, before Fritzens / Wattens; outside the building data bbox, >= 1.6 km from every town in
//            world.places). Cars keep a 22 m pitch along the track, pitch with the terrain; destroyed cars derail (off the
//            rails, keeled over, burning) and are dragged along; a destroyed loco brakes the train to a stop. Loco exhaust
//            plume, smoke from damaged cars. If the loco reaches the portal the train escapes: every car is gone, the wave
//            fails (no bonus, no life lost, S.waveFailed) and the director moves on. Mission panel: distance + time to the
//            tunnel, radio warnings at 2 min / 1 min / 30 s; minimap: dashed track ahead + portal.
// Searchlights: with nightFactor >= 0.35 (dusk, blue hour, night) every live flak (convoy, boss, train) gets a pooled beam
// (8 additive cone meshes, built hidden in init(), no THREE lights): slow sweeping search; locks on and tracks the player
// (≤ 0.7 rad/s) while the player is inside the beam (2.6 km) or within 2.5 km, with line of sight (lock held 2.5 s);
// a locked flak fires 1.6 x as accurately (unlocked at night 0.6 x). The beam stays visible even when its flak is hidden.
// Ground units only use pre-computed routes / sites in remote side valleys (least-cost valley-floor paths computed offline
// from the terrain; checked: >= 1.6 km from every town centre in world.places and >= 400 m from every OSM building in the
// data set; most of them lie outside the building data bbox). Units only ever shoot at the player (and the AI wingman).
// Every visible unit is in ctx.targets (kind, pos, vel, radius, alive, name, hit(src, dmg), combat: true), so the cannon,
// missiles and bombs of the existing modules work unchanged. Membership is kept by syncTarget(u): alive && !hidden && !masked.
//
// Night rule: with ctx.timeOfDay.nightFactor > 0.5, GROUND units (vehicle, aa, sam, radar; the heli while < 250 m AGL) are
// hidden (u.hidden): not in ctx.targets (no lock / cycling / gun lead / HUD label), not on the minimap, mission panel shows
// "versteckt – Leuchtfallschirm (2) werfen" - unless ctx.illumFlares?.illuminates(pos) (parachute flares, other module),
// or the jet is within ~1.2 km (a bit more at dusk), or the unit gives itself away (flak burst, SAM launch, bomb blast within
// 600 m). Once seen it stays revealed for REVEAL_T = 3 s (no lock flicker). Bombs landing next to a hidden unit still hurt it.
//
// AI wingman (wingman.js): target.hit('wingman', dmg) applies damage normally; a wingman kill ends the unit for the wave,
// shows "ROTTE" in the kill feed, scores 50 % (no combo, no kill cam, no hit marker) and counts in S.wingKills.
// ctx.combat.enemyAir() -> live, visible enemy air targets (fighter, ace, bomber, heli) = their ctx.targets entries (reused
// array). Enemy fighters / bomber turrets shoot at ctx.wingman (if .alive and .pos; .vel optional) and call ctx.wingman.hit(dmg).
//
// Player feedback: kill feed (top right), combo multiplier (kills within 8 s), hit markers at the gun cross, score + best
// (localStorage 'tiroljet_combat_best'), kill cam (U, default on): on a missile kill of an air unit 1.2 s of slow motion
// (ctx.timeScale, multiplied into the simulation dt by main.js) with the camera on the explosion; never below 150 m AGL.
// Rearm / repair: stop on the Innsbruck runway after a sortie (fuel.js ground service; own fallback rearm() without it).
// 3 losses -> game over debrief card; Esc -> menu.
// ctx.combatIntensity 0..1 (enemies engaged, shots / missiles at the player) for audio / music.
//
// Debug: ?combatfast=N runs this module's simulation N x per frame; ctx.combat = { state, units, startWave(n), killAll(src),
// setFast(n), stats, missionText(), enemyAir(), waveSpec(n), isHidden(u), train, beams, spawnFighter(kind) }.
// Unit tests: export _test (internals) and searchlightSees(origin, dir, target, los) (pure lock rule).
import { ctx, THREE, DEG } from './ctx.js';
import { save } from './save.js';
import { L, de } from './i18n.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { faebCatches } from './faeb.js';

const V3 = THREE.Vector3;
const Q = new URLSearchParams(location.search);
let FAST = Math.max(1, +Q.get('combatfast') || 1);

// ---------------------------------------------------------------- tuning
const DIFF = {   // ctx.game.difficulty
  easy: { n: 0.75, acc: 0.6, dmg: 0.7, g: 5.5, react: 1.4, flak: 0.75, maxAir: 2, decoy: 0.12, cd: 1.5, lead: 0.75, jink: 0.45, range: 0.85 },
  normal: { n: 1, acc: 1, dmg: 1, g: 6.5, react: 1, flak: 1, maxAir: 2, decoy: 0.25, cd: 1, lead: 0.9, jink: 0.7, range: 1 },
  hard: { n: 1.3, acc: 1.3, dmg: 1.25, g: 7.5, react: 0.7, flak: 1.25, maxAir: 3, decoy: 0.35, cd: 0.7, lead: 1, jink: 0.9, range: 1.15 },
};
const diff = () => DIFF[ctx.game.difficulty] || DIFF.normal;
const ACE = { g: 1.5, react: 0.6, decoy: 0.25, acc: 1.3, cd: 0.6 };   // ace bonus over diff(): +g, × reaction time, +decoy, × acc, × cooldowns
const HP = { fighter: 100, ace: 170, bomber: 360, heli: 60, vehicle: 60, aa: 70, sam: 80, radar: 150, train: 140 }, HP_LOCO = 260;
const GUN_DMG = { fighter: 14, ace: 12, bomber: 9, heli: 22, vehicle: 12, aa: 14, sam: 12, radar: 8, train: 9 };
const MSL_DMG = { radar: 90, bomber: 120 };   // default 100
const PTS = { fighter: 300, ace: 600, bomber: 800, heli: 200, vehicle: 100, aa: 150, sam: 200, radar: 400, train: 150 }, PTS_LOCO = 600;
const NAME = { fighter: 'BANDIT', ace: 'ASS', bomber: 'BOMBER', heli: 'HELI', vehicle: 'PANZER', aa: 'FLAK', sam: 'SAM', radar: 'RADAR', train: 'WAGEN' };
const RADIUS = { fighter: 9, ace: 9, bomber: 17, heli: 8, vehicle: 5, aa: 5, sam: 6, radar: 8, train: 9 };
const RWR_KIND = { fighter: 'fighter', ace: 'fighter', bomber: 'bomber', heli: 'heli', vehicle: 'vehicle', aa: 'aa', sam: 'sam', radar: 'sam', train: 'vehicle' };
const SRC = { gun: 'GUN', missile: 'MSL', bomb: 'BMB', faeb: 'FAEB', wingman: L('FALKE 2', 'ROTTE') };
const NAME_EN = { ASS: 'ACE', PANZER: 'TANK', WAGEN: 'CAR', LOK: 'LOCO', PANZERWAGEN: 'ARMOURED CAR', 'GÜTERWAGEN': 'FREIGHT CAR', RADARWAGEN: 'RADAR CAR', FLAKWAGEN: 'FLAK CAR', 'SAM-WAGEN': 'SAM CAR' };
const showName = n => de ? n : NAME_EN[n] || n;   // display name of a unit (u.name stays German: identifier)
const WING_SHARE = 0.5;                                      // score share of a wingman kill
const JET = k => k === 'fighter' || k === 'ace';
const AIR_KIND = { fighter: true, ace: true, bomber: true, heli: true };
const GROUND_KIND = { vehicle: true, aa: true, sam: true, radar: true, train: true };
const NIGHT_ON = 0.5, NIGHT_VIS_R = 1200, REVEAL_T = 3, HELI_LOW = 250;   // night rule (see header)
const HIDDEN_HINT = L('hidden – drop an illumination flare (2)', 'versteckt – Leuchtfallschirm (2) werfen');
const TURRET_R = 1500, BOMBER_V = 140;
const LIVES = 3, COMBO_T = 8, BREATHER = 10, SAFE_R = 2000, GRACE = 12;
const KILLCAM_T = 1.2, KILLCAM_SCALE = 0.3, KILLCAM_AGL = 150;

// Routes (world x/z metres, valley floor, ~200 m spacing). Computed offline (least-cost path over the terrain grid,
// slope-penalised, towns penalised) and trimmed to the remote parts. Smoothed into a dense polyline at init.
const ROUTES = {
  gleirsch: { name: 'Gleirschtal', convoy: true, pts: [-11318,-10670,-11186,-10837,-10981,-10899,-10773,-10963,-10592,-11054,-10384,-11067,-10203,-11178,-9995,-11188,-9788,-11205,-9581,-11203,-9373,-11140,-9166,-11110,-8958,-11107,-8777,-11015,-8569,-10964,-8362,-10938,-8155,-10879,-7947,-10877,-7740,-10850,-7532,-10800,-7325,-10714,-7117,-10682,-6910,-10644,-6703,-10644,-6495,-10644,-6288,-10644,-6080,-10672,-5873,-10721,-5665,-10792,-5458,-10791,-5251,-10811,-5043,-10748,-4836,-10747,-4628,-10741,-4421,-10659,-4239,-10558,-4032,-10503,-3824,-10464,-3617,-10456,-3410,-10406,-3228,-10278,-3050,-10184,-2915,-9995,-2763,-9841,-2634,-9660] },
  halltal: { name: 'Halltal', convoy: false, pts: [-1102,-6547,-947,-6702,-784,-6706,-583,-6681,-383,-6735,-168,-6745,-237,-6596,-353,-6500,-506,-6382,-686,-6337,-688,-6144,-551,-5999,-350,-5982,-143,-6013,65,-6005,272,-5981,465,-5912,655,-5865,833,-5762] },
  lizum: { name: 'Wattener Lizum', convoy: true, pts: [13433,10436,13366,10229,13335,10021,13419,9835,13570,9684,13470,9524,13357,9347,13308,9140,13195,8958,13168,8751,13133,8543,13080,8336,12951,8175,12826,7999,12726,7817,12692,7610,12663,7403,12615,7195,12622,6988,12513,6806,12459,6599,12459,6391,12459,6184,12405,5977,12295,5795,12278,5588,12306,5380,12414,5199,12483,4991,12485,4913] },
  wipptal: { name: L('Wipptal access road', 'Wipptal-Zufahrt'), convoy: true, pts: [-1543,9850,-1724,9985,-1921,10085,-2114,10196,-2310,10293,-2502,10333,-2710,10272,-2843,10099,-2946,9918,-3032,9710,-3139,9529,-3280,9347,-3407,9189,-3438,9013,-3615,8880,-3733,8699,-3826,8518,-3912,8336,-3980,8129,-4030,7921,-4032,7714] },
};
// boss sites: open, low-relief spots in remote valleys (same spots bombs.js validated for its free-mode sites)
const BOSS_SITES = [
  { name: 'Wattener Lizum', x: 10159, z: 9693 },
  { name: 'Gleirschtal', x: -8702, z: -11018 },
  { name: 'Halltal', x: -104, z: -6012 },
];
// bomber legs: entry (map edge) -> remote drop point (valley sites above, never a town) -> exit (map edge); world x/z metres
const BOMBER_LEGS = [
  { name: 'Karwendel', site: 'Wattener Lizum', pts: [[-12500, -11300], [10159, 9693], [14600, 11600]] },
  { name: L('Lower Inn valley', 'Unterinntal'), site: 'Halltal', pts: [[14600, -11000], [-104, -6012], [-15600, -3500]] },
  { name: L('Stubai Alps', 'Stubaier Alpen'), site: 'Gleirschtal', pts: [[-15000, 9500], [-8702, -11018], [-13500, -12300]] },
];
// Armoured train: the real Unterinntalbahn (OSM railway=rail usage=main, tools/build_rail.py), the remote stretch east of
// Fritzens: from x 16.9 km (the east edge of the original 5 x 4 tile map; since the 2026-12 extension the map reaches x 23 km,
// so the train now appears in the open near Terfens / Vomp - extending the line east would run it past Schwaz) westwards to the short tunnel / gallery at x 11.4 km (escape point, before
// Fritzens / Wattens). This part lies outside the building data bbox and >= 1.6 km from every town in world.places.
// Points from east to west, ~150 m spacing; the last point is the tunnel portal.
const TRAIN_LINE = [16948,-6971,16867,-6845,16786,-6718,16705,-6592,16625,-6465,16544,-6339,16463,-6213,16382,-6086,16302,-5960,16221,-5833,16140,-5707,16059,-5581,15979,-5454,15898,-5328,15817,-5201,15737,-5075,15642,-4959,15528,-4863,15397,-4791,15254,-4748,15106,-4731,14957,-4747,14807,-4762,14658,-4777,14509,-4789,14359,-4778,14215,-4738,14070,-4698,13926,-4657,13782,-4617,13637,-4577,13493,-4536,13348,-4496,13204,-4455,13059,-4415,12916,-4370,12778,-4311,12649,-4236,12525,-4151,12404,-4063,12283,-3974,12162,-3886,12041,-3797,11920,-3709,11799,-3620,11677,-3532,11543,-3465,11425,-3401];
const TRAIN_START = 900;            // m along the line (from the east edge) where the train appears
const TRAIN_CARS = ['loco', 'aa', 'armor', 'sam', 'cargo', 'radar', 'aa', 'cargo'];   // car roles front -> back
const TRAIN_GAP = 22;               // car pitch (m)
const HELI_ROUTES = ['halltal', 'wipptal', 'gleirsch', 'lizum'];
const CONVOY_ROUTES = ['gleirsch', 'lizum', 'wipptal'];

// ---------------------------------------------------------------- temporaries (no allocations in the frame loop)
const _a = new V3(), _b = new V3(), _c = new V3(), _d = new V3(), _e = new V3(), _f = new V3(), _u = new V3(), _r = new V3();
const _h = new V3(), _q = new THREE.Quaternion(), _m4 = new THREE.Matrix4(), NEGZ = new V3(0, 0, -1), UP = new V3(0, 1, 0);
const _w = new V3(), _g = new V3(), ZERO = new V3(), _q2 = new THREE.Quaternion();
const pAcc = new V3(), _pv = new V3();   // smoothed player acceleration (m/s²) for the aces' lead + the overshoot cue
let pvOk = false, pDecel = 0;
const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = THREE.MathUtils.clamp;
const night = () => clamp(ctx.timeOfDay?.nightFactor || 0, 0, 1);
const hdr = (r, g, b, k) => new THREE.Color().setRGB(r, g, b).multiplyScalar(k);
const partQ = () => { const p = ctx.quality?.particles; return typeof p === 'number' ? clamp(p, 0.3, 1) : 0.7; };

// exact height of the rendered terrain triangle (same as bombs.js): vehicles sit on the surface
function triHeight(x, z) {
  const w = ctx.world, W = w.W, H = w.H, hts = w.hts;
  let fi = (x - w.X0) / w.cell - 0.5, fj = (z - w.Z0) / w.cell - 0.5;
  fi = Math.max(0, Math.min(W - 1.001, fi)); fj = Math.max(0, Math.min(H - 1.001, fj));
  const i = fi | 0, j = fj | 0, a = fi - i, b = fj - j, k = j * W + i;
  const h00 = hts[k], h10 = hts[k + 1], h01 = hts[k + W], h11 = hts[k + W + 1];
  return a + b <= 1 ? h00 + a * (h10 - h00) + b * (h01 - h00) : h11 + (1 - a) * (h01 - h11) + (1 - b) * (h10 - h11);
}
function losClear(a, b, lift = 0) {
  const d = Math.hypot(b.x - a.x, b.z - a.z), n = Math.min(48, Math.max(4, Math.ceil(d / 150))), h = ctx.world.heightAt;
  for (let i = 1; i < n; i++) {
    const t = i / n;
    if (h(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t) > a.y + lift + (b.y - a.y - lift) * t) return false;
  }
  return true;
}
function runwayDist(p) {
  const R = ctx.world.RUNWAY, dx = R.b.x - R.a.x, dz = R.b.z - R.a.z, L2 = dx * dx + dz * dz;
  const t = clamp(((p.x - R.a.x) * dx + (p.z - R.a.z) * dz) / L2, 0, 1);
  return Math.hypot(p.x - R.a.x - dx * t, p.z - R.a.z - dz * t);
}
const emit = (x, y, z, vx, vy, vz, life, s0, s1, r, g, b, a, glow, coolT, drag, acc) => { const e = ctx.bombs?.emit; if (e) e(x, y, z, vx, vy, vz, life, s0, s1, r, g, b, a, glow, coolT, drag, acc); };
const boom = (p, s, g) => { if (ctx.missiles?.boom) ctx.missiles.boom(p, s, g); else ctx.fx.explode(p, 60, 8, 0xffaa55, 90 * s); };

// ---------------------------------------------------------------- state
const S = {
  wave: 0, phase: 'idle', t: 0, region: '', score: 0, best: 0, losses: 0, over: false, overT: 0,
  combo: 0, comboT: 0, lastKill: -1e9, simT: 0, sinceSpawn: 0, prevAlive: true, airborneSince: false,
  kills: { fighter: 0, ace: 0, bomber: 0, heli: 0, vehicle: 0, aa: 0, sam: 0, radar: 0, train: 0 }, wavesCleared: 0, wingKills: 0, escaped: 0, aceQueue: 0,
  waveFailed: false, nightForced: false, todPrev: 0, spec: null,
  gunRounds: 0, gunHits: 0, mslFired: 0, mslHits: 0, bmbDropped: 0, bmbHits: 0, mslHitFrame: -1, bmbHitFrame: -1, frame: 0,
  fighterQueue: 0, fighterSpawnT: 0, bossAlive: false, bossName: '',
  marker: 0, markerKill: false, killcam: true, aiMs: 0, aiMax: 0, cam: null, intensity: 0, rearmed: false,
};
const units = [];                         // every pooled unit
const pool = { fighter: [], ace: [], bomber: [], heli: [], vehicle: [], aa: [], sam: [], radar: [] };   // + train variants 'train:loco', 'aa:car', ...
const convoys = [];                       // { route, v, haltT, alert, list: [units] }
const feed = [];                          // kill feed { t, text }
const radio = [];                         // queued radio lines (strings) + current
let radioCur = '', radioT = 0;
let root, decor, overlay, routes = {};

// =====================================================================================================================
// Geometry (merged per material) + materials
// =====================================================================================================================
const nonIdx = g => { g = g.index ? g.toNonIndexed() : g; g.deleteAttribute('uv'); return g; };
const merge = list => mergeGeometries(list.map(nonIdx));
const box = (w, h, d, x = 0, y = 0, z = 0) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
const cylZ = (rT, rB, len, seg, x, y, z, open = false) => new THREE.CylinderGeometry(rT, rB, len, seg, 1, open).rotateX(Math.PI / 2).translate(x, y, z);   // top radius at +Z
function flatXZ(pts, t) {   // horizontal plate from (x, z) outline, thickness t downwards
  const s = new THREE.Shape(); s.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  return new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: false }).rotateX(Math.PI / 2);
}
function flatZY(pts, t) {   // vertical plate from (z, y) outline, thickness t across x (centred)
  const s = new THREE.Shape(); s.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  return new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(t / 2, 0, 0);
}
const M = {};
const G = {};
let glowTex;
function glowTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.25, 'rgba(255,220,170,0.8)'); g.addColorStop(0.6, 'rgba(255,140,50,0.2)'); g.addColorStop(1, 'rgba(255,90,0,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
}
function buildAssets() {
  const std = (color, r = 0.6, m = 0.2) => new THREE.MeshStandardMaterial({ color, roughness: r, metalness: m, flatShading: true });
  M.jet = std(0x6f7468, 0.55, 0.35); M.jetDark = std(0x2c3034, 0.45, 0.5); M.stripe = std(0xc9a227, 0.5, 0.1);
  M.glass = std(0x1a242c, 0.15, 0.8); M.olive = std(0x4c5538, 0.75, 0.1); M.camo = std(0x5d5f45, 0.8, 0.1);
  M.sand = std(0x9a8b68, 0.95, 0); M.dark = std(0x26292a, 0.7, 0.4); M.charred = std(0x161412, 1, 0); M.net = std(0x3e4630, 1, 0);
  M.white = std(0xd9d6cc, 0.6, 0.1);
  M.nozzle = new THREE.MeshBasicMaterial({ color: hdr(1.0, 0.55, 0.22, 4.5), fog: false });
  glowTex = glowTexture();
  M.engGlow = new THREE.SpriteMaterial({ map: glowTex, color: hdr(1.0, 0.62, 0.3, 3.2), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });
  M.rocketGlow = new THREE.SpriteMaterial({ map: glowTex, color: hdr(1.0, 0.7, 0.35, 5), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });
  M.flare = new THREE.SpriteMaterial({ map: glowTex, color: hdr(1.0, 0.85, 0.6, 7), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false });
  M.tracer = new THREE.MeshBasicMaterial({ color: hdr(1.0, 0.45, 0.12, 7), fog: false });
  M.flakTracer = new THREE.MeshBasicMaterial({ color: hdr(1.0, 0.75, 0.3, 6), fog: false });
  M.aceRed = std(0x9c1418, 0.45, 0.25); M.bomber = std(0x626a60, 0.6, 0.3); M.prop = std(0x1b1d1e, 0.5, 0.4);
  M.rust = std(0x5b4636, 0.85, 0.2); M.tarp = std(0x56583c, 0.95, 0);
  M.beam = new THREE.MeshBasicMaterial({ vertexColors: true, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: true });

  // ---- "Bandit": fictional single-engine delta (15 m), nose -Z
  G.fJet = merge([
    cylZ(0.62, 0.8, 10, 10, 0, 0, 0.5),
    new THREE.ConeGeometry(0.8, 4, 10).rotateX(-Math.PI / 2).translate(0, 0, -6.5),
    flatXZ([[0, -2.6], [5.8, 4.1], [5.8, 4.9], [-5.8, 4.9], [-5.8, 4.1]], 0.18).translate(0, 0.05, 0),
    flatZY([[2.0, 0.6], [5.3, 0.6], [5.6, 3.7], [4.7, 3.7]], 0.16),
    box(0.65, 0.85, 3.4, 0.98, -0.2, 0.1), box(0.65, 0.85, 3.4, -0.98, -0.2, 0.1),
  ]);
  G.fDark = merge([cylZ(0.6, 0.54, 0.9, 10, 0, 0, 5.95, true), box(0.5, 0.06, 2.2, 0, -0.82, 0.5)]);
  G.fGlass = merge([new THREE.SphereGeometry(0.55, 10, 6).scale(1, 0.85, 2.8).translate(0, 0.55, -3.6)]);
  G.fStripe = merge([box(0.2, 0.55, 1.1, 0, 3.25, 5.15), box(1.2, 0.2, 0.5, 5.2, 0, 4.55), box(1.2, 0.2, 0.5, -5.2, 0, 4.55)]);
  G.fNozzle = nonIdx(new THREE.CircleGeometry(0.5, 10).translate(0, 0, 6.38));
  // ace markings: red nose tip, red fin, red wing tips (slightly proud of the base surfaces)
  G.aceRed = merge([
    new THREE.ConeGeometry(0.37, 1.7, 10).rotateX(-Math.PI / 2).translate(0, 0, -7.66),
    flatZY([[2.0, 0.6], [5.3, 0.6], [5.6, 3.7], [4.7, 3.7]], 0.2),
    flatXZ([[4.4, 2.0], [5.85, 4.05], [5.85, 4.95], [4.4, 4.95]], 0.22).translate(0, 0.07, 0),
    flatXZ([[-4.4, 2.0], [-5.85, 4.05], [-5.85, 4.95], [-4.4, 4.95]], 0.22).translate(0, 0.07, 0),
  ]);

  // ---- "Bomber": fictional twin-engine high-wing transport / gunship (32 m span, 25 m long), nose -Z, T-tail
  G.bBody = merge([
    cylZ(1.45, 1.75, 15, 12, 0, 0, 0.5),
    new THREE.SphereGeometry(1.75, 12, 8).scale(1, 0.92, 1.7).translate(0, -0.05, -7),
    cylZ(0.45, 1.45, 8.5, 12, 0, 0.55, 12.2),
    flatXZ([[0, -2.4], [16, -0.7], [16, 0.9], [0, 2.1], [-16, 0.9], [-16, -0.7]], 0.38).translate(0, 2.05, -0.6),
    flatZY([[11, 1.1], [15.6, 1.1], [16.6, 7.0], [14.0, 7.0]], 0.32),
    flatXZ([[0, 13.4], [5.6, 14.9], [5.6, 16.1], [-5.6, 16.1], [-5.6, 14.9]], 0.26).translate(0, 7.1, 0),
    cylZ(0.8, 0.95, 6.2, 10, 5.6, 1.15, -0.9), cylZ(0.8, 0.95, 6.2, 10, -5.6, 1.15, -0.9),
    box(1.2, 1.0, 4.6, 1.75, -1.1, 0.6), box(1.2, 1.0, 4.6, -1.75, -1.1, 0.6),
  ]);
  G.bDark = merge([
    new THREE.ConeGeometry(0.42, 1.0, 8).rotateX(-Math.PI / 2).translate(5.6, 1.15, -4.5),
    new THREE.ConeGeometry(0.42, 1.0, 8).rotateX(-Math.PI / 2).translate(-5.6, 1.15, -4.5),
    cylZ(0.55, 0.6, 0.5, 10, 5.6, 1.15, 2.45, true), cylZ(0.55, 0.6, 0.5, 10, -5.6, 1.15, 2.45, true),
    cylZ(0.07, 0.07, 1.6, 6, 0.18, 0.62, 17.2), cylZ(0.07, 0.07, 1.6, 6, -0.18, 0.62, 17.2),
  ]);
  G.bGlass = merge([
    box(2.0, 0.7, 1.5, 0, 0.95, -7.6).rotateX(0),
    new THREE.SphereGeometry(0.85, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 1.55, 5.2),
    new THREE.SphereGeometry(0.62, 10, 8).scale(1, 1, 1.3).translate(0, 0.6, 16.4),
  ]);
  G.bStripe = merge([box(0.36, 0.7, 1.6, 0, 6.4, 15.6), box(1.4, 0.42, 1.2, 15.3, 2.0, -0.3), box(1.4, 0.42, 1.2, -15.3, 2.0, -0.3)]);
  G.bProp = merge([box(0.3, 3.8, 0.08, 0, 0, 0), box(0.3, 3.8, 0.08, 0, 0, 0).rotateZ(Math.PI / 2)]);
  G.bTurGuns = merge([cylZ(0.06, 0.07, 1.8, 6, 0.2, 0.25, -1.0), cylZ(0.06, 0.07, 1.8, 6, -0.2, 0.25, -1.0)]);

  // ---- armoured train (cars 18 m, nose -Z); bogies shared by every car
  G.tBogie = merge([box(2.5, 0.9, 3.2, 0, 0.55, -6), box(2.5, 0.9, 3.2, 0, 0.55, 6), box(2.9, 0.35, 17.6, 0, 1.15, 0)]);
  G.tLoco = merge([
    box(3.0, 2.8, 15.5, 0, 2.7, 0.8), box(3.0, 1.0, 3.2, 0, 4.6, -5.2),
    flatZY([[-9.2, 1.3], [-6.8, 1.3], [-6.8, 4.1], [-7.8, 4.1]], 3.0),
    box(0.7, 1.1, 0.7, 0, 4.6, 4.0), box(2.2, 0.5, 6, 0, 4.3, 2.2),
  ]);
  G.tArmor = merge([box(3.0, 2.5, 16.5, 0, 2.6, 0), box(2.2, 0.9, 3.2, 0, 4.3, -2), box(0.35, 0.35, 2.6, 0, 4.4, -4.6), box(2.6, 0.25, 15.5, 0, 3.95, 0)]);
  G.tFlat = merge([box(3.0, 0.4, 17.4, 0, 1.5, 0)]);
  G.tCargo = merge([box(2.4, 1.6, 3.2, 0, 2.5, -5.2), box(2.4, 1.9, 4.4, 0, 2.65, 0), box(2.4, 1.4, 3.2, 0, 2.4, 5.4)]);
  G.tBags = merge([box(3.0, 1.1, 0.7, 0, 2.2, -8.4), box(3.0, 1.1, 0.7, 0, 2.2, 8.4), box(0.6, 1.1, 16, 1.2, 2.2, 0), box(0.6, 1.1, 16, -1.2, 2.2, 0)]);
  G.tCab = merge([box(2.6, 2.2, 5.0, 0, 2.8, 4.8), box(2.0, 1.2, 3.2, 0, 2.3, -5)]);

  // ---- searchlight beam: open cone, apex at the origin, 2.6 km along -Z, colour fades to black (additive)
  {
    const L = 2600, g = new THREE.CylinderGeometry(70, 0.7, L, 18, 6, true).translate(0, L / 2, 0).rotateX(-Math.PI / 2);
    const pos = g.attributes.position, col = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) { const t = -pos.getZ(i) / L, k = 0.5 * (1 - t) ** 1.6; col[i * 3] = k; col[i * 3 + 1] = k * 0.94; col[i * 3 + 2] = k * 0.8; }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.deleteAttribute('uv'); g.deleteAttribute('normal');
    G.beam = g; G.beamL = L;
  }

  // ---- attack helicopter (16 m), nose -Z
  G.hBody = merge([
    box(1.3, 1.7, 7, 0, 0, -0.5), box(1.1, 1.2, 1.6, 0, -0.15, -4.7),
    cylZ(0.25, 0.5, 7, 8, 0, 0.35, 5.6), box(0.15, 1.9, 1.1, 0, 1.15, 9.0), box(2.4, 0.1, 0.7, 0, 0.6, 8.6),
    box(4.4, 0.12, 0.9, 0, -0.15, 0.2), box(0.6, 0.6, 2.4, 0.65, 1.0, 0.4), box(0.6, 0.6, 2.4, -0.65, 1.0, 0.4),
  ]);
  G.hDark = merge([cylZ(0.24, 0.24, 1.7, 8, 2.05, -0.42, 0.2), cylZ(0.24, 0.24, 1.7, 8, -2.05, -0.42, 0.2),
    box(0.2, 0.9, 0.2, 0, -1.05, -1.5), box(1.6, 0.08, 0.12, 0, -1.5, -1.5), box(0.12, 1.1, 0.12, 0, 1.55, 0.2), cylZ(0.12, 0.12, 1.4, 6, 0, -0.9, -5.4)]);
  G.hGlass = merge([box(1.0, 0.75, 3.3, 0, 0.9, -2.5)]);
  G.hRotor = merge([0, 1, 2, 3].map(k => box(0.38, 0.05, 7.2, 0, 0, 3.6).rotateY(k * Math.PI / 2)).concat([cylZ(0.3, 0.3, 0.3, 8, 0, 0, 0).rotateX(Math.PI / 2)]));
  G.hTail = merge([box(0.05, 1.7, 0.22, 0, 0, 0), box(0.05, 0.22, 1.7, 0, 0, 0)]);

  // ---- armoured vehicle (8x8 APC, 7 m)
  const wheels = []; for (const x of [-1.45, 1.45]) for (const z of [-2.3, -0.8, 0.8, 2.3]) wheels.push(new THREE.CylinderGeometry(0.55, 0.55, 0.45, 10).rotateZ(Math.PI / 2).translate(x, 0.55, z));
  G.vHull = merge([flatZY([[-3.3, 0.6], [3.3, 0.6], [3.3, 1.95], [-1.9, 2.0], [-3.4, 1.15]], 2.8), box(1.25, 0.6, 1.5, 0, 2.3, 0.4), box(0.4, 0.4, 0.6, 0.9, 2.15, 2.4)]);
  G.vDark = merge([...wheels, cylZ(0.07, 0.07, 2.3, 6, 0, 2.38, -1.4)]);
  // ---- mobile flak (tracked); turret is a separate group (yaw), barrels pitch with the turret
  G.aHull = merge([box(3.0, 1.2, 6.4, 0, 1.05, 0), box(2.9, 0.5, 1.4, 0, 0.9, -3.2).rotateX(0)]);
  G.aTracks = merge([box(0.62, 1.0, 6.6, 1.65, 0.55, 0), box(0.62, 1.0, 6.6, -1.65, 0.55, 0)]);
  G.aTurret = merge([box(2.3, 1.1, 2.5, 0, 0, 0), box(0.5, 0.5, 0.8, 1.35, 0.1, -0.4), box(0.5, 0.5, 0.8, -1.35, 0.1, -0.4)]);
  G.aGuns = merge([cylZ(0.09, 0.11, 3.2, 6, 1.35, 0.1, -2.4), cylZ(0.09, 0.11, 3.2, 6, -1.35, 0.1, -2.4)]);
  G.aDish = merge([box(1.5, 0.8, 0.12, 0, 0, 0), box(0.12, 0.6, 0.12, 0, -0.6, 0)]);
  // ---- SAM launcher truck: chassis + cab + wheels, launcher box (pitch group) with 4 tubes
  const tw = []; for (const x of [-1.25, 1.25]) for (const z of [-2.6, 0.8, 2.4]) tw.push(new THREE.CylinderGeometry(0.6, 0.6, 0.45, 10).rotateZ(Math.PI / 2).translate(x, 0.6, z));
  G.sChassis = merge([box(2.5, 0.9, 7.2, 0, 1.1, 0), box(2.4, 1.7, 1.8, 0, 1.95, -3.3)]);
  G.sDark = merge(tw);
  G.sTubes = merge([box(0.6, 0.6, 5.4, 0.33, 0.33, 0), box(0.6, 0.6, 5.4, -0.33, 0.33, 0), box(0.6, 0.6, 5.4, 0.33, -0.33, 0), box(0.6, 0.6, 5.4, -0.33, -0.33, 0)]);
  // ---- radar: cabin + mast + rotating antenna
  G.rBase = merge([box(3.2, 2.4, 4.2, 0, 1.2, 0), box(1.4, 1.2, 1.4, 2.4, 0.6, 1.2)]);
  G.rMast = merge([new THREE.CylinderGeometry(0.22, 0.42, 10, 8).translate(0, 7.4, 0)]);
  G.rDish = merge([box(5.6, 2.2, 0.22, 0, 0, 0), box(0.18, 0.18, 1.6, 0, 0, -0.8), box(0.5, 0.5, 0.4, 0, 0, -1.6)]);
}

// =====================================================================================================================
// Units
// =====================================================================================================================
function mesh(geo, mat, parent) { const m = new THREE.Mesh(geo, mat); m.userData.mat = mat; parent.add(m); return m; }
function makeUnit(kind, variant = '') {
  const g = new THREE.Group(); g.visible = false; root.add(g);
  const u = {
    kind, variant, g, name: NAME[kind], pos: g.position, vel: new V3(), alive: false, active: false, hp: 0, idx: 0, wave: 0, meshes: [],
    // air
    fdir: new V3(0, 0, -1), pfdir: new V3(0, 0, -1), upv: new V3(0, 1, 0), V: 220, n: 1, ai: 0, aiT: 0, safeT: 0, extendT: 0, jinkT: 0, side: 1,
    los: false, losT: 0, burst: 0, burstCd: 0, tracerT: 0, mslCd: 0, evadeT: 0, evDir: new V3(), reactT: -1, threatM: null, lastM: null,
    decoyM: null, flareN: 0, flareT: 0, flares: 6, cap: new V3(), capA: 0, warnT: 2.5, falling: false, fv: new V3(), spin: 0, smokeT: 0,
    // ground / heli path
    route: null, s: 0, dir: 1, yaw: 0, baseY: 0, hState: 0, hT: 0, hCd: 0, salvo: 0, salvoT: 0, masked: true, inTargets: false, prev: new V3(),
    convoy: null, turret: null, guns: null, dish: null, wreckT: 0, rotor: null, tail: null, glow: null, registered: false, rwrId: '', rwr: null,
    // night rule / ace / escort / wingman / bomber / train / searchlight
    hidden: false, revealUntil: -1, nvT: 0, mslFrame: -1, overT: 0, yoyo: false, escort: null, tgtW: false, tgtT: 0, losP: false,
    leg: null, legI: 0, off: new V3(), cruise: 3500, dropped: false, props: null, tur: null, secT: 0, train: null, ci: 0, sl: null,
  };
  const P = g;
  if (kind === 'fighter' || kind === 'ace') {
    for (const [geo, mat] of [[G.fJet, M.jet], [G.fDark, M.jetDark], [G.fGlass, M.glass], [G.fStripe, kind === 'ace' ? M.aceRed : M.stripe], [G.fNozzle, M.nozzle]]) u.meshes.push(mesh(geo, mat, P));
    if (kind === 'ace') u.meshes.push(mesh(G.aceRed, M.aceRed, P));
    u.glow = new THREE.Sprite(M.engGlow); u.glow.position.set(0, 0, 6.6); u.glow.scale.setScalar(2.6); P.add(u.glow);
  } else if (kind === 'bomber') {
    for (const [geo, mat] of [[G.bBody, M.bomber], [G.bDark, M.dark], [G.bGlass, M.glass], [G.bStripe, M.stripe]]) u.meshes.push(mesh(geo, mat, P));
    u.props = [];
    for (const x of [5.6, -5.6]) { const pr = mesh(G.bProp, M.prop, P); pr.position.set(x, 1.15, -4.05); u.props.push(pr); u.meshes.push(pr); }
    u.turret = new THREE.Group(); u.turret.position.set(0, 1.7, 5.2); P.add(u.turret); u.meshes.push(mesh(G.bTurGuns, M.dark, u.turret));
    u.tur = [
      { arc: 'dorsal', off: new V3(0, 2.0, 5.2), burst: 0, burstCd: 0, tracerT: 0 },
      { arc: 'tail', off: new V3(0, 0.6, 17.4), burst: 0, burstCd: 0, tracerT: 0 },
    ];
  } else if (kind === 'train' || variant === 'car') {
    u.meshes.push(mesh(G.tBogie, M.dark, P));
    if (kind === 'train') {
      if (variant === 'loco') u.meshes.push(mesh(G.tLoco, M.olive, P));
      else if (variant === 'armor') u.meshes.push(mesh(G.tArmor, M.camo, P));
      else {
        u.meshes.push(mesh(G.tFlat, M.rust, P));
        if (variant === 'cargo') u.meshes.push(mesh(G.tCargo, M.tarp, P));
        else { u.meshes.push(mesh(G.tCab, M.camo, P)); u.dish = new THREE.Group(); u.dish.position.set(0, 6.2, 4.8); P.add(u.dish); u.meshes.push(mesh(G.rDish, M.white, u.dish)); }
      }
    } else {
      u.meshes.push(mesh(G.tFlat, M.rust, P), mesh(G.tBags, M.sand, P));
      if (kind === 'aa') {
        u.turret = new THREE.Group(); u.turret.position.y = 2.6; P.add(u.turret);
        u.meshes.push(mesh(G.aTurret, M.camo, u.turret));
        u.guns = new THREE.Group(); u.turret.add(u.guns); u.meshes.push(mesh(G.aGuns, M.dark, u.guns));
        u.dish = new THREE.Group(); u.dish.position.set(0, 1.1, 0.9); u.turret.add(u.dish); u.meshes.push(mesh(G.aDish, M.dark, u.dish));
      } else {
        u.turret = new THREE.Group(); u.turret.position.set(0, 2.9, 1.0); u.turret.rotation.x = 0.55; P.add(u.turret);
        u.meshes.push(mesh(G.sTubes, M.olive, u.turret));
      }
    }
  } else if (kind === 'heli') {
    for (const [geo, mat] of [[G.hBody, M.olive], [G.hDark, M.dark], [G.hGlass, M.glass]]) u.meshes.push(mesh(geo, mat, P));
    u.rotor = mesh(G.hRotor, M.dark, P); u.rotor.position.set(0, 2.05, 0.2); u.meshes.push(u.rotor);
    u.tail = mesh(G.hTail, M.dark, P); u.tail.position.set(0.25, 1.2, 9.25); u.meshes.push(u.tail);
  } else if (kind === 'vehicle') {
    for (const [geo, mat] of [[G.vHull, M.camo], [G.vDark, M.dark]]) u.meshes.push(mesh(geo, mat, P));
  } else if (kind === 'aa') {
    for (const [geo, mat] of [[G.aHull, M.camo], [G.aTracks, M.dark]]) u.meshes.push(mesh(geo, mat, P));
    u.turret = new THREE.Group(); u.turret.position.y = 2.2; P.add(u.turret);
    u.meshes.push(mesh(G.aTurret, M.camo, u.turret));
    u.guns = new THREE.Group(); u.turret.add(u.guns); u.meshes.push(mesh(G.aGuns, M.dark, u.guns));
    u.dish = new THREE.Group(); u.dish.position.set(0, 1.1, 0.9); u.turret.add(u.dish); u.meshes.push(mesh(G.aDish, M.dark, u.dish));
  } else if (kind === 'sam') {
    for (const [geo, mat] of [[G.sChassis, M.camo], [G.sDark, M.dark]]) u.meshes.push(mesh(geo, mat, P));
    u.turret = new THREE.Group(); u.turret.position.set(0, 2.4, 1.0); u.turret.rotation.x = 0.55; P.add(u.turret);
    u.meshes.push(mesh(G.sTubes, M.olive, u.turret));
  } else if (kind === 'radar') {
    for (const [geo, mat] of [[G.rBase, M.camo], [G.rMast, M.dark]]) u.meshes.push(mesh(geo, mat, P));
    u.dish = new THREE.Group(); u.dish.position.y = 12.8; P.add(u.dish); u.meshes.push(mesh(G.rDish, M.white, u.dish));
  }
  if (variant) u.name = VNAME[variant] || (variant === 'car' ? (kind === 'aa' ? 'FLAKWAGEN' : 'SAM-WAGEN') : NAME[kind]);
  u.target = { pos: u.pos, vel: u.vel, radius: variant === 'loco' ? 10 : RADIUS[kind], alive: false, kind, combat: true, name: u.name, label: showName(u.name), hit: (src, dmg) => damage(u, src, dmg) };
  u.rwrId = 'combat_' + kind + units.length;
  u.rwr = { pos: u.pos, vel: u.vel, kind: RWR_KIND[kind] || kind, state: 'search', guns: false };
  units.push(u); (pool[poolKey(kind, variant)] ||= []).push(u);
  return u;
}
const VNAME = { loco: 'LOK', armor: 'PANZERWAGEN', cargo: 'GÜTERWAGEN', radar: 'RADARWAGEN' };
const poolKey = (kind, variant) => variant ? kind + ':' + variant : kind;
function freeUnit(kind, variant = '') { for (const u of pool[poolKey(kind, variant)] || []) if (!u.active) return u; return null; }
function activate(u, wave) {
  u.active = true; u.alive = true; u.hp = u.variant === 'loco' ? HP_LOCO : HP[u.kind]; u.wave = wave; u.falling = false; u.wreckT = 0; u.g.visible = true;
  u.target.alive = true; u.g.rotation.set(0, 0, 0); u.g.quaternion.identity();
  u.hidden = false; u.revealUntil = -1; u.nvT = 0; u.mslFrame = -1; u.overT = 0; u.escort = null; u.tgtW = false; u.train = null; u.boss = false;
  for (const m of u.meshes) m.material = m.userData.mat;
  if (u.glow) u.glow.visible = true;
  addTarget(u);
}
// ctx.targets membership: alive units that are neither night-hidden nor terrain-masked (heli)
function syncTarget(u) {
  if (!u.alive) return;
  if (!u.hidden && !(u.kind === 'heli' && u.masked) && !u.inTunnel) addTarget(u); else removeTarget(u);
}
function addTarget(u) { if (!u.inTargets) { ctx.targets.push(u.target); u.inTargets = true; } }
function removeTarget(u) {
  if (!u.inTargets) return;
  const i = ctx.targets.indexOf(u.target); if (i >= 0) ctx.targets.splice(i, 1);
  u.inTargets = false;
}
function deactivate(u) {
  u.active = false; u.alive = false; u.target.alive = false; u.g.visible = false; u.falling = false; u.hidden = false; u.inTunnel = false;
  removeTarget(u); rwr(u, false); releaseBeam(u);
}
function rwr(u, on, state) {
  const T = ctx.threats;
  if (on) { u.rwr.state = state || 'search'; if (!u.registered) { T?.registerThreat?.(u.rwrId, u.rwr); u.registered = true; } }
  else if (u.registered) { T?.unregisterThreat?.(u.rwrId); u.registered = false; }
}

// ---- routes: dense smoothed polyline (8 m steps)
const STEP = 8;
function buildRoutes() {
  for (const [key, r] of Object.entries({ ...ROUTES, train: { name: 'Unterinntalbahn', convoy: false, pts: TRAIN_LINE } })) {
    const pts = []; for (let i = 0; i < r.pts.length; i += 2) pts.push(new V3(r.pts[i], 0, r.pts[i + 1]));
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    const L = curve.getLength(), n = Math.max(2, Math.round(L / STEP));
    const sp = curve.getSpacedPoints(n), X = new Float32Array(n + 1), Z = new Float32Array(n + 1);
    for (let i = 0; i <= n; i++) { X[i] = sp[i].x; Z[i] = sp[i].z; }
    routes[key] = { key, name: r.name, convoy: r.convoy, X, Z, n, L: n * STEP };
  }
}
function routeAt(r, s, out) {   // position at arc length s (clamped) -> out (y = 0); returns segment index
  const f = clamp(s / STEP, 0, r.n - 0.001), i = f | 0, t = f - i;
  out.x = r.X[i] + (r.X[i + 1] - r.X[i]) * t; out.z = r.Z[i] + (r.Z[i + 1] - r.Z[i]) * t; out.y = 0;
  return i;
}
function routeDir(r, s, out) {
  const i = clamp((s / STEP) | 0, 0, r.n - 1), dx = r.X[i + 1] - r.X[i], dz = r.Z[i + 1] - r.Z[i], l = Math.hypot(dx, dz) || 1;
  out.set(dx / l, 0, dz / l); return out;
}

// =====================================================================================================================
// Pooled projectiles + effects
// =====================================================================================================================
const tracers = [], rockets = [], flares = [], emsl = [];
let trIdx = 0;
function fireTracer(from, aim, tof, hit, dmg, mat, src, onW = false) {
  const tr = tracers[trIdx]; trIdx = (trIdx + 1) % tracers.length;
  tr.m.material = mat; tr.m.position.copy(from);
  tr.v.copy(aim).sub(from).divideScalar(Math.max(tof, 0.05));
  tr.m.quaternion.setFromUnitVectors(NEGZ, _r.copy(tr.v).normalize());
  tr.m.visible = true; tr.on = true; tr.age = 0; tr.tof = tof; tr.hit = hit; tr.dmg = dmg; tr.hp.copy(aim); tr.src = src; tr.life = tof + 0.8; tr.w = onW;
}
function updateTracers(dt) {
  const P = ctx.plane, h = ctx.world.heightAt;
  for (const tr of tracers) {
    if (!tr.on) continue;
    tr.age += dt; tr.m.position.addScaledVector(tr.v, dt);
    if (tr.hit && tr.age >= tr.tof) {
      tr.hit = false;
      if (tr.w) {   // round aimed at the AI wingman
        const W = ctx.wingman;
        if (W?.alive && W.pos && W.pos.distanceTo(_a.copy(tr.hp).addScaledVector(W.vel || ZERO, tr.age - tr.tof)) < 22) {
          W.hit?.(tr.dmg, tr.src); tr.on = false; tr.m.visible = false; continue;
        }
      } else if (P.alive && P.pos.distanceTo(_a.copy(tr.hp).addScaledVector(P.vel, tr.age - tr.tof)) < 22) {
        hurtPlayer(tr.dmg, tr.src, tr.m.position);
        ctx.audio.at?.(P.pos, 'impact', 0.8);
        tr.on = false; tr.m.visible = false; continue;
      }
    }
    if (tr.age > tr.life || tr.m.position.y < h(tr.m.position.x, tr.m.position.z)) { tr.on = false; tr.m.visible = false; }
  }
}
function fireRocket(u) {
  const r = rockets.find(x => !x.on); if (!r) return;
  const P = ctx.plane, D = diff();
  r.pos.copy(u.pos).addScaledVector(_a.set(u.salvo % 2 ? 2.05 : -2.05, -0.4, 0).applyQuaternion(u.g.quaternion), 1);
  const dist = r.pos.distanceTo(P.pos), tof = dist / 520;
  _b.copy(P.pos).addScaledVector(P.vel, tof * 0.95);
  _b.y += 0.5 * 9.81 * tof * tof * 0.35;   // drop compensation
  r.vel.copy(_b).sub(r.pos).normalize();
  const sp = 0.014 / D.acc;   // dispersion (rad)
  r.vel.x += rnd(-sp, sp); r.vel.y += rnd(-sp, sp); r.vel.z += rnd(-sp, sp);
  r.vel.normalize().multiplyScalar(520).add(u.vel);
  r.on = true; r.t = 0; r.lastEmit.copy(r.pos); r.minD = 1e9;
  r.m.visible = true; r.sp.visible = true;
  ctx.audio.at?.(r.pos, 'launch', 0.5);
}
function updateRockets(dt) {
  const P = ctx.plane, h = ctx.world.heightAt, D = diff();
  for (const r of rockets) {
    if (!r.on) continue;
    r.t += dt; r.vel.y -= 9.81 * 0.35 * dt;
    _c.copy(r.pos); r.pos.addScaledVector(r.vel, dt);
    r.m.position.copy(r.pos); r.m.quaternion.setFromUnitVectors(NEGZ, _a.copy(r.vel).normalize());
    r.sp.position.copy(r.pos).addScaledVector(_a, -0.9);
    r.sp.scale.setScalar(2 + ctx.camera.position.distanceTo(r.pos) * 0.004);
    if ((r.lastEmit.distanceToSquared(r.pos)) > 100) { emit(r.pos.x, r.pos.y, r.pos.z, rnd(-1, 1), rnd(-1, 1), rnd(-1, 1), rnd(1.6, 2.4), 1, 5, 0.8, 0.8, 0.82, 0.45, 1, 0.08, 0.6, 0.3); r.lastEmit.copy(r.pos); }
    // proximity fuse against the player (closest approach on this step's segment)
    if (P.alive) {
      _d.copy(r.pos).sub(_c); const len = _d.length(); _d.divideScalar(len || 1);
      const t = clamp(_e.copy(P.pos).sub(_c).dot(_d), 0, len), md = _e.copy(_c).addScaledVector(_d, t).distanceTo(P.pos);
      if (md < 20) { boom(_e, 0.45); hurtPlayer(Math.round(rnd(14, 24) * D.dmg * (1 - md / 30)), 'rocket', _e); r.on = false; r.m.visible = r.sp.visible = false; continue; }
    }
    if (r.pos.y < h(r.pos.x, r.pos.z)) { r.pos.y = h(r.pos.x, r.pos.z) + 1; boom(r.pos, 0.35, true); r.on = false; r.m.visible = r.sp.visible = false; continue; }
    if (r.t > 7) { boom(r.pos, 0.3); r.on = false; r.m.visible = r.sp.visible = false; }
  }
}
function dropFlare(u) {
  const f = flares.find(x => !x.on); if (!f) return;
  f.on = true; f.t = 0; f.pos.copy(u.pos);
  f.vel.copy(u.vel).multiplyScalar(0.55).add(_a.set(rnd(-25, 25), rnd(-30, -5), rnd(-25, 25)));
  f.sp.visible = true; f.sp.position.copy(f.pos);
  ctx.audio.at?.(u.pos, 'flare', 0.8);
}
function updateFlares(dt) {
  for (const f of flares) {
    if (!f.on) continue;
    f.t += dt; f.vel.y -= 9.81 * dt; f.vel.multiplyScalar(1 - 1.2 * dt);
    f.pos.addScaledVector(f.vel, dt); f.sp.position.copy(f.pos);
    const k = f.t / 3.2; f.sp.scale.setScalar((6 + ctx.camera.position.distanceTo(f.pos) * 0.004) * (1 - k * 0.6) * rnd(0.85, 1.15));
    if (Math.random() < 0.6) emit(f.pos.x, f.pos.y, f.pos.z, rnd(-1, 1), rnd(0, 2), rnd(-1, 1), rnd(1.5, 2.5), 1.2, 5, 0.85, 0.85, 0.86, 0.35, 0, 0, 0.8, 0.2);
    if (k >= 1) { f.on = false; f.sp.visible = false; }
  }
}

// ---- enemy missile: via threats.js when it is live (RWR, flares, its damage model); otherwise a simpler fallback here
function launchMissile(from, vel) {
  const T = ctx.threats;
  if (T?.launchEnemyMissile && T.active?.()) {
    const m = T.launchEnemyMissile(from, vel);
    if (m) return true;
  }
  const m = emsl.find(x => !x.on); if (!m) return false;
  let n = 0; for (const x of emsl) if (x.on) n++;
  if (n >= 2) return false;
  m.on = true; m.t = 0; m.pos.copy(from); m.vel.copy(vel); if (m.vel.lengthSq() < 100) m.vel.set(0, 60, 0);
  m.guided = true; m.lostT = 0; m.checkT = 0; m.lastEmit.copy(from); m.mesh.visible = true; m.sp.visible = true;
  ctx.audio.at?.(from, 'launch', 0.9);
  ctx.threats?.registerThreat?.(m.id, m.rwr);
  return true;
}
function updateEnemyMissiles(dt) {
  const P = ctx.plane, D = diff(), h = ctx.world.heightAt;
  for (const m of emsl) {
    if (!m.on) continue;
    m.t += dt;
    let sp = m.vel.length();
    sp += m.t < 4 ? 140 * dt : -(4 + sp * sp * 1.1e-5) * dt;
    sp = Math.min(sp, 680);
    const dir = _a.copy(m.vel).divideScalar(Math.max(sp, 1));
    _b.set(0, 0, 0);
    if (m.guided && P.alive) {
      const r = _c.copy(P.pos).sub(m.pos), dist = r.length();
      if ((m.checkT -= dt) <= 0) {
        m.checkT = 0.2;
        if (!losClear(m.pos, P.pos)) m.lostT += 0.2; else m.lostT = 0;
        const pv = P.vel.length(), radial = pv > 1 ? Math.abs(P.vel.dot(r) / (dist * pv)) : 1;
        if (radial < 0.3 && Math.random() < 0.08) m.guided = false;   // beamed: lost in the notch
        if (m.lostT > 0.6) m.guided = false;                          // terrain masked
        // player flares (threats.js keeps them; pull the missile off with 30 % per flare in the seeker cone)
        for (const f of ctx.threats?.flares || []) {
          if (!f.alive || !(f.t < 0.2)) continue;   // each fresh flare is looked at once (checks run every 0.2 s)
          _d.copy(f.pos).sub(m.pos); const fd = _d.length();
          if (_d.dot(dir) / fd > 0.86 && Math.random() < 0.3) m.guided = false;
        }
      }
      if (m.guided) {
        const vr = _d.copy(P.vel).sub(m.vel), vc = -r.dot(vr) / dist;
        if (r.dot(dir) / dist < 0.5 || (vc < 0 && dist > 80)) m.guided = false;
        else {
          const om = _e.copy(r).cross(vr).divideScalar(dist * dist);
          r.divideScalar(dist);
          _b.copy(om).cross(r).multiplyScalar(3.5 * vc); _b.addScaledVector(dir, -_b.dot(dir)); _b.y += 9.81 * 0.8;
          const lim = 18 * 9.81 * Math.min(1, sp / 320), al = _b.length();
          if (al > lim) _b.multiplyScalar(lim / al);
          sp -= al * 0.012 * dt * 9.81;   // turning costs energy
        }
        if (dist < 28) { boom(m.pos, 0.8); hurtPlayer(Math.round((70 - dist) * D.dmg), 'missile', m.pos); endMissile(m); continue; }
      }
    }
    m.vel.copy(dir).multiplyScalar(sp).addScaledVector(_b, dt); m.vel.y -= 9.81 * (m.guided ? 0.8 : 0.4) * dt; m.vel.setLength(sp);
    m.pos.addScaledVector(m.vel, dt);
    m.mesh.position.copy(m.pos); m.mesh.quaternion.setFromUnitVectors(NEGZ, _a.copy(m.vel).normalize());
    m.sp.position.copy(m.pos).addScaledVector(_a, -1.6); m.sp.scale.setScalar(3 + ctx.camera.position.distanceTo(m.pos) * 0.006);
    if (m.lastEmit.distanceToSquared(m.pos) > 64) { emit(m.pos.x, m.pos.y, m.pos.z, rnd(-1, 1), rnd(-1, 1), rnd(-1, 1), rnd(3.5, 5), 1.4, 9, 0.86, 0.86, 0.88, 0.5, 0.7, 0.07, 0.6, 0.2); m.lastEmit.copy(m.pos); }
    m.rwr.state = m.guided ? 'launch' : 'search';
    if (m.pos.y < h(m.pos.x, m.pos.z)) { boom(m.pos, 0.6, true); endMissile(m); continue; }
    if (m.t > 30 || (m.t > 6 && sp < 220)) { boom(m.pos, 0.5); endMissile(m); }
  }
}
function endMissile(m) { m.on = false; m.mesh.visible = false; m.sp.visible = false; ctx.threats?.unregisterThreat?.(m.id); }
const fallbackMissileOnPlayer = () => { for (const m of emsl) if (m.on && m.guided) return true; return false; };

// =====================================================================================================================
// Player damage, hit / kill handling, score
// =====================================================================================================================
function hurtPlayer(amount, source, at) {
  if (!(amount > 0) || !ctx.plane.alive) return;
  S.hurtT = 1;
  if (ctx.player?.damage) ctx.player.damage(amount, source, at);
  else { S.health = (S.health ?? 100) - amount; ctx.emit('damage', { amount, source, health: Math.max(0, S.health) }); if (S.health <= 0) { S.health = 100; ctx.crash('Shot down!'); } }
}
function bombDamage(u) {   // graded by the distance to the newest crater (bombs.js adds it right before the blast damage)
  let best = null, bt = 1e9;
  for (const c of ctx.bombs?.craters || []) if (c.used && c.t < bt) { bt = c.t; best = c; }
  if (!best || bt > 0.5) return 100;
  const d = Math.hypot(best.x - u.pos.x, best.z - u.pos.z);
  return d < 25 ? 160 : d < 60 ? 90 : 50;
}
function damage(u, src, dmg) {
  if (!u.alive) return;
  // a missile's direct hit + its splash arrive in the same frame: count once on the big / tough units
  if (src === 'missile' && (u.kind === 'bomber' || u.kind === 'ace' || u.kind === 'train')) { if (u.mslFrame === S.frame) return; u.mslFrame = S.frame; }
  if (dmg == null) dmg = src === 'gun' ? GUN_DMG[u.kind] : src === 'missile' ? (MSL_DMG[u.kind] ?? 100) : src === 'bomb' ? bombDamage(u) : src === 'wingman' ? GUN_DMG[u.kind] * 2 : 30;
  u.hp -= dmg;
  const wing = src === 'wingman';
  if (src === 'gun') S.gunHits++;
  else if (src === 'missile' && S.mslHitFrame !== S.frame) { S.mslHits++; S.mslHitFrame = S.frame; }
  else if (src === 'bomb' && S.bmbHitFrame !== S.frame) { S.bmbHits++; S.bmbHitFrame = S.frame; }
  if (!wing) { S.marker = 0.18; S.markerKill = false; }
  if (GROUND_KIND[u.kind] || u.kind === 'heli') reveal(u, REVEAL_T);
  if (u.hp > 0) {
    ctx.fx.explode(u.pos, 6, 5, 0xffdd88, 25);
    emit(u.pos.x, u.pos.y + 1, u.pos.z, 0, 3, 0, 2.5, 3, 14, 0.2, 0.19, 0.18, 0.7, 0.5, 0.15, 1, 0.3);
    if (JET(u.kind) && u.ai !== AI_DEF && !(u.kind === 'ace' && Math.random() < 0.4)) setAi(u, AI_DEF);
    if (u.kind === 'bomber') escortsEngage(u, false);
    if (u.convoy) { u.convoy.haltT = 4; u.convoy.alert = true; }
    if (u.train) u.train.alert = true;
    return;
  }
  kill(u, src);
}
function escortsEngage(b, free) {
  for (const k of ['ace', 'fighter']) for (const e of pool[k]) {
    if (e.escort !== b) continue;
    if (free) e.escort = null;
    if (e.alive && e.ai === AI_CAP) setAi(e, AI_ENG);
  }
}
const unitName = u => showName(u.name || NAME[u.kind]);
function kill(u, src) {
  u.alive = false; u.target.alive = false; rwr(u, false);
  const wing = src === 'wingman', base = u.variant === 'loco' ? PTS_LOCO : PTS[u.kind];
  let pts;
  if (wing) {   // AI wingman: the unit is gone for the wave, half the points, no combo / marker / kill cam
    S.wingKills++; pts = Math.round(base * WING_SHARE); S.score += pts;
    addFeed(`${SRC.wingman} ⟶ ${unitName(u)} ${u.idx} · +${pts}`);
  } else {
    S.kills[u.kind]++;
    const now = S.simT;
    S.combo = now - S.lastKill < COMBO_T ? Math.min(S.combo + 1, 4) : 1;
    S.lastKill = now; S.comboT = COMBO_T;
    pts = base * S.combo;
    S.score += pts;
    addFeed(`${SRC[src] || 'HIT'} ⟶ ${unitName(u)} ${u.idx} · +${pts}${S.combo > 1 ? ` ×${S.combo}` : ''}`);
    S.marker = 0.45; S.markerKill = true;
    ctx.audio.tone(520, 880, 0.18, 0.1, 'triangle');
  }
  ctx.emit('kill', { what: u.variant === 'loco' ? 'train' : u.kind, by: src, pts, combat: true });
  releaseBeam(u);
  if (AIR_KIND[u.kind]) {
    const big = u.kind === 'bomber';
    u.falling = true; u.fv.copy(u.vel).multiplyScalar(big ? 0.9 : 0.7);
    u.spin = (big ? rnd(0.25, 0.55) : rnd(2, 4.5)) * (Math.random() < 0.5 ? -1 : 1); u.secT = rnd(0.6, 1.5);
    boom(u.pos, big ? 1.6 : JET(u.kind) ? 1.3 : 1.0);
    if (u.glow) u.glow.visible = false;
    if (wing) sayRadio(L('EDELWEISS 2: Splash — one for the flight!', 'EDELWEISS 2: Splash — Abschuss für die Rotte!'));
    else if (u.kind === 'fighter') sayRadio(Math.random() < 0.5 ? 'EDELWEISS 1: Splash one!' : L('ALPENSCHILD: Hit confirmed — bandit is burning.', 'ALPENSCHILD: Treffer bestätigt — Bandit brennt.'));
    else if (u.kind === 'ace') sayRadio(L('ALPENSCHILD: The ace is down — great flying, Edelweiss 1!', 'ALPENSCHILD: Das Ass ist unten — starker Flug, Edelweiss 1!'));
    else if (big) sayRadio(L('ALPENSCHILD: Bomber burning and going down — kill confirmed!', 'ALPENSCHILD: Bomber brennt und stürzt ab — Abschuss bestätigt!'));
    if (big) escortsEngage(u, true);
    if (src === 'missile') startKillCam(u);
  } else {
    boom(u.pos, u.kind === 'radar' || u.variant === 'loco' ? 1.4 : 1.0, true);
    for (const m of u.meshes) m.material = M.charred;
    u.g.rotation.z += rnd(-0.08, 0.08); u.wreckT = 40;
    if (u.train) { u.derail = rnd(0.5, 1) * (Math.random() < 0.5 ? -1 : 1); u.train.alert = true; }
    if (u.convoy) { u.convoy.haltT = 6; u.convoy.alert = true; }
    if (u.kind === 'radar') sayRadio(L('ALPENSCHILD: Radar destroyed — the SAMs are blind.', 'ALPENSCHILD: Radar zerstört — die SAMs sind blind.'));
    if (u.variant === 'radar') sayRadio(L('ALPENSCHILD: Radar car destroyed — the SAM cars are blind.', 'ALPENSCHILD: Radarwagen zerstört — die SAM-Wagen sind blind.'));
    if (u.variant === 'loco') { sayRadio(L('ALPENSCHILD: Loco hit — the train is stranded! Take out the rest.', 'ALPENSCHILD: Lok getroffen — der Zug bleibt liegen! Rest ausschalten.')); addFeed(L('ARMOURED TRAIN STOPPED', 'PANZERZUG GESTOPPT')); }
  }
  // boss complex destroyed?
  if (S.bossAlive && u.boss && !u.train) {
    let left = 0; for (const x of units) if (x.active && x.alive && x.boss && !x.train) left++;
    if (!left) {
      S.bossAlive = false; S.score += 1000;
      addFeed(L(`SITE ${S.bossName.toUpperCase()} · +1000`, `STELLUNG ${S.bossName.toUpperCase()} · +1000`));
      ctx.showMsg(poster(L('Site destroyed', 'Stellung zerstört'), `${S.bossName} · +1000`), 3);
    }
  }
}
// area kill (bombs.js FAEB): every active, alive unit the blast catches (faeb.js faebCatches: ground units within R, helicopters
// within R below heliAgl; never jets / bombers) is destroyed, hidden (night) units included, units in the tunnel excluded.
// Returns the number of kills. Each one goes through kill(): kill feed, score, 'kill' event with by: src.
function blastKill(p, R, src = 'faeb', heliAgl = 300) {
  let n = 0;
  const F = { killR: R, heliAgl };
  for (const u of units) {
    if (!u.active || !u.alive || u.inTunnel) continue;
    const agl = u.pos.y - ctx.world.heightAt(u.pos.x, u.pos.z);
    if (!faebCatches(u.kind, u.pos.distanceTo(p), agl, F)) continue;
    damage(u, src, 1e4);
    if (!u.alive) n++;
  }
  return n;
}
function addFeed(text) {
  let e = feed.length >= 6 ? feed.shift() : { t: 0, text: '' };
  e.t = 0; e.text = text; feed.push(e);
}
function sayRadio(text) { if (radio.length < 6) radio.push(text); }
const poster = (title, sub) => `<span style="font:900 34px/1 var(--disp);letter-spacing:.05em;text-transform:uppercase;white-space:nowrap">${title}</span>` +
  (sub ? `<br><span style="font:italic 400 19px var(--serif);color:var(--amber)">${sub}</span>` : '');

// =====================================================================================================================
// Fighter AI ("Bandit")
// =====================================================================================================================
const AI_CAP = 0, AI_ENG = 1, AI_DEF = 2, AI_EXT = 3;
let pOmega = 0, pdOk = false, pOk = false, nEngaged = 0, nFiring = 0;
const _pd = new V3();
function setAi(u, s) {
  if (u.ai === s) return;
  u.ai = s; u.aiT = 0; u.safeT = 0; u.jinkT = rnd(1, 2); u.extendT = rnd(5, 8);
  if (s === AI_DEF) { u.side = Math.random() < 0.5 ? -1 : 1; }
}
function spawnFighter(wave, boss, kind = 'fighter', escort = null) {
  const u = freeUnit(kind); if (!u) return null;
  const P = ctx.plane, w = ctx.world;
  // come in from the Karwendel (north) or from the east / south-east, ~11 km from the player, inside the map
  const m = 3500, fromNorth = Math.random() < 0.65 || boss;
  const cx = w.CORE?.hx ?? w.WM / 2, cz = w.CORE?.hz ?? w.DM / 2;
  let x, z;
  if (escort) { _a.set(-escort.fdir.z, 0, escort.fdir.x); const sd = (escort.slotN = (escort.slotN || 0) + 1) % 2 ? 1 : -1; x = escort.pos.x - escort.fdir.x * 500 + _a.x * 450 * sd; z = escort.pos.z - escort.fdir.z * 500 + _a.z * 450 * sd; }
  else if (boss) { x = boss.x + rnd(-2500, 2500); z = boss.z + rnd(-2500, 2500); }
  // (spawn box = the original 33 x 27 km map, world.CORE, so the distances stay as tuned on the larger map)
  else if (fromNorth) { x = clamp(P.pos.x + rnd(-6000, 6000), -cx + m, cx - m); z = -cz + m + rnd(0, 1500); }
  else { x = cx - m - rnd(0, 1500); z = clamp(P.pos.z + rnd(-5000, 5000), -cz + m, cz - m); }
  u.idx = ++S.unitN[kind];
  activate(u, wave);
  u.pos.set(x, escort ? escort.pos.y + 300 : Math.max(w.heightAt(x, z) + 1400, 2900 + rnd(0, 800)), z);
  if (escort) u.fdir.copy(escort.fdir); else u.fdir.copy(P.pos).sub(u.pos).setY(0).normalize();
  u.pfdir.copy(u.fdir); u.upv.set(0, 1, 0);
  u.V = escort ? 190 : 250; u.vel.copy(u.fdir).multiplyScalar(u.V);
  u.ai = -1; setAi(u, escort ? AI_CAP : AI_ENG); u.los = false; u.losT = rnd(0, 0.3);
  const ace = kind === 'ace';
  u.burst = 0; u.burstCd = rnd(1, 3); u.mslCd = rnd(12, 25) * diff().cd * (ace ? ACE.cd : 1); u.evadeT = 0; u.reactT = -1; u.threatM = u.lastM = u.decoyM = null;
  u.flares = ace ? 9 : 6; u.flareN = 0;
  u.warnT = ace ? rnd(3, 4) : rnd(2.2, 3.4); u.cap.set(x, 0, z); u.capA = Math.random() * 6.28;
  u.boss = false; u.escort = escort; u.tgtW = false; u.tgtT = rnd(8, 16); u.overT = 0;
  u.g.quaternion.setFromUnitVectors(NEGZ, u.fdir);
  return u;
}
// is someone else already after the wingman? (at most one bandit at a time: the player stays the main focus)
function wingmanTaken(self) { for (const x of pool.fighter) if (x !== self && x.active && x.alive && x.tgtW) return true; return false; }
// an escort holds its station while the player is far from its bomber and from itself
function escortHold(u, distP) {
  const b = u.escort;
  if (!b || !b.alive || !b.active) return false;
  return b.hp >= HP.bomber && distP > 5000 && ctx.plane.pos.distanceTo(b.pos) > 8000;
}
function fighterStep(u, dt) {
  const P = ctx.plane, w = ctx.world, ace = u.kind === 'ace', D0 = diff();
  if (!u.alive) { if (u.falling) fallStep(u, dt); return; }
  const gMax = D0.g + (ace ? ACE.g : 0), react = D0.react * (ace ? ACE.react : 1), decoy = D0.decoy + (ace ? ACE.decoy : 0);
  const acc = D0.acc * (ace ? ACE.acc : 1), cd = D0.cd * (ace ? ACE.cd : 1);
  // ---- whom to attack: the player; now and then (plain bandits, one at a time) the AI wingman
  const W = ctx.wingman, wOk = !!(W && W.alive && W.pos);
  if ((u.tgtT -= dt) <= 0) {
    u.tgtT = u.tgtW ? rnd(14, 22) : rnd(10, 18);
    u.tgtW = !ace && !u.escort && wOk && pOk && !wingmanTaken(u) && Math.random() < 0.3;
  }
  if (u.tgtW && (!wOk || !pOk)) u.tgtW = false;
  const onW = u.tgtW;
  const TP = onW ? W.pos : P.pos, TV = onW ? (W.vel || ZERO) : P.vel;
  const rel = _a.copy(TP).sub(u.pos), dist = Math.max(rel.length(), 1);
  const relP = onW ? _g.copy(P.pos).sub(u.pos) : rel, distP = onW ? Math.max(relP.length(), 1) : dist;
  if ((u.losT -= dt) <= 0) {
    u.losT = 0.3; u.los = pOk && dist < 14000 && losClear(u.pos, TP);
    u.losP = onW ? pOk && distP < 3000 && losClear(u.pos, P.pos) : u.los;
  }
  u.aiT += dt;
  // ---- incoming player missile (missiles.js): break + flares after a short reaction time; sometimes the flares work
  if (u.reactT < 0 && u.evadeT <= 0) {
    for (const m of ctx.missiles?.missiles || []) {
      if (!m.alive || !m.lit || m.target !== u.target || m === u.lastM) continue;
      const rr = _b.copy(u.pos).sub(m.pos), md = rr.length(), vc = -rr.dot(_c.copy(u.vel).sub(m.vel)) / md;
      if (vc > 40 && md / vc < u.warnT) { u.lastM = m; if (Math.random() < (ace ? 0.97 : 0.9)) { u.reactT = rnd(0.15, 0.5) * react; u.threatM = m; } }
    }
  }
  if (u.reactT >= 0 && (u.reactT -= dt) < 0) {
    const m = u.threatM;
    if (m && m.alive && m.target === u.target) {
      _b.copy(m.pos).sub(u.pos); _b.y = 0; _b.normalize();
      u.evDir.set(-_b.z, 0, _b.x); if (u.evDir.dot(u.fdir) < 0) u.evDir.negate();
      u.evadeT = rnd(2.8, 4);
      const n = Math.min(u.flares, 3); u.flares -= n; u.flareN = n; u.flareT = 0;
      u.decoyM = n > 0 && Math.random() < decoy ? m : null;
    }
    u.threatM = null;
  }
  if (u.flareN > 0 && (u.flareT -= dt) <= 0) {
    dropFlare(u); u.flareN--; u.flareT = rnd(0.15, 0.3);
    if (u.decoyM && u.flareN === 0) { if (u.decoyM.alive && u.decoyM.target === u.target) u.decoyM.target = null; u.decoyM = null; }
  }
  // ---- Cobra / hard braking by the player right in front of a pursuer: it cannot shed its speed (energy equation only),
  // so it is committed to an overshoot for a moment (aces try a high yo-yo out of the plane of the turn)
  if (!onW && u.overT <= 0 && u.ai === AI_ENG && dist < 1000 && P.alive) {
    const closing = -rel.dot(_e.copy(P.vel).sub(u.vel)) / dist;
    if (rel.dot(u.fdir) / dist > 0.7 && closing > 35 && (P.cobra?.active || pDecel > 22)) {
      u.overT = ace ? rnd(0.9, 1.4) : rnd(1.6, 2.6); u.yoyo = ace && Math.random() < 0.7;
    }
  }
  if (u.overT > 0) u.overT -= dt;
  // ---- state machine (defensive reactions always against the player)
  const threat = u.losP && distP < 2500 && relP.dot(u.fdir) / distP < -0.34 && -relP.dot(P.fwd) / distP > 0.9;
  const safe = runwayDist(P.pos) < SAFE_R * 1.5;
  if (!pOk || safe) { if (u.ai !== AI_CAP) setAi(u, AI_CAP); }
  else switch (u.ai) {
    case AI_CAP: if (!escortHold(u, distP)) { setAi(u, AI_ENG); if (u.escort && !S.saidEscort) { S.saidEscort = true; sayRadio(L('ALPENSCHILD: Escort breaking away from the formation — red-nosed ace, watch out!', 'ALPENSCHILD: Begleitschutz löst sich vom Verband — Ass mit roter Nase, Vorsicht!')); } } break;
    case AI_ENG:
      if (threat) setAi(u, AI_DEF);
      else if (u.V < (ace ? 165 : 180) && dist > 700) setAi(u, AI_EXT);
      else if (u.aiT > (ace ? 90 : 70)) setAi(u, AI_EXT);
      break;
    case AI_DEF:
      if (threat) u.safeT = 0; else if ((u.safeT += dt) > (ace ? 1.6 : 2.5)) setAi(u, u.V < 200 ? AI_EXT : AI_ENG);
      break;
    case AI_EXT:
      if (threat && distP < 1500) setAi(u, AI_DEF);
      else if ((u.extendT -= dt) <= 0 && (u.V > (ace ? 250 : 230) || u.extendT < -6)) setAi(u, AI_ENG);
  }
  // ---- wanted direction
  const des = _d; let nMax = gMax, thr = 1;
  const agl = u.pos.y - w.heightAt(u.pos.x, u.pos.z);
  if (u.evadeT > 0) {
    u.evadeT -= dt; des.copy(u.evDir); des.y = agl > 600 ? -0.3 : 0.05; nMax = gMax + 1.5;
  } else if (u.overT > 0) {   // committed: fly on (yo-yo: pull up), throttle back, no turn into the target
    des.copy(u.fdir); if (u.yoyo) des.y += 0.6; thr = ace ? 0.2 : 0.5; nMax = u.yoyo ? gMax : 2;
  } else if (u.ai === AI_CAP) {
    const b = u.escort;
    if (b && b.alive && b.active) {   // escort station: 500 m behind, 450 m to the side, 300 m above the bomber
      _e.set(-b.fdir.z, 0, b.fdir.x).multiplyScalar(u.idx % 2 ? 450 : -450).addScaledVector(b.fdir, -500).add(b.pos); _e.y += 300;
      const ds = _e.distanceTo(u.pos);
      if (ds > 700) des.copy(_e).sub(u.pos); else des.copy(_e).addScaledVector(b.fdir, 2500).sub(u.pos);
      des.normalize(); nMax = 3; thr = ds > 1500 ? 0.8 : 0.35;
    } else {
      u.capA += dt * 0.05;
      const c = u.cap; _e.set(c.x + Math.cos(u.capA) * 4000, 0, c.z + Math.sin(u.capA) * 4000);
      des.copy(_e).sub(u.pos); des.y = 0; des.normalize();
      des.y = clamp((Math.max(w.heightAt(u.pos.x, u.pos.z) + 1200, 2800) - u.pos.y) / 1500, -0.25, 0.25); nMax = 2.5; thr = 0.6;
      if (safe && pOk) { _e.copy(u.pos).sub(w.RUNWAY.a); _e.y = 0; if (runwayDist(u.pos) < 6000) des.addScaledVector(_e.normalize(), 1.5); }
    }
  } else if (u.ai === AI_ENG) {
    const tof = dist / 1000;
    const closing = -rel.dot(_e.copy(TV).sub(u.vel)) / dist;
    if (ace) {
      // aspect: > 0 = we are behind the target. Far off its tail: lag pursuit (aim behind it: keeps energy, no overshoot);
      // close and aligned: lead pursuit with the target's own turn (smoothed acceleration, player only)
      const tvl = TV.length() || 1, aspect = rel.dot(TV) / (dist * tvl);
      if (dist > 2500) des.copy(TP).addScaledVector(TV, 1.0).sub(u.pos);
      else if (aspect < 0.45 || u.V < 205) des.copy(TP).addScaledVector(TV, -0.7).sub(u.pos);
      else des.copy(TP).addScaledVector(TV, tof).addScaledVector(onW ? ZERO : pAcc, 0.5 * tof * tof).sub(u.pos);
      des.normalize();
      if (u.V < 215 && dist > 600) { des.y -= 0.2; nMax = Math.min(nMax, 4.5); }   // energy: unload below ~215 m/s
      if (dist < 650 && closing > 45) thr = 0.3;
    } else {
      if (dist > 2000) des.copy(TP).addScaledVector(TV, 0.8).sub(u.pos);
      else des.copy(TP).addScaledVector(TV, tof * D0.lead).sub(u.pos);
      des.normalize();
      if (dist < 700 && closing > 50) thr = 0.15;
    }
  } else if (u.ai === AI_DEF) {
    if ((u.jinkT -= dt) <= 0) { u.jinkT = ace ? rnd(0.9, 1.7) : rnd(1.5, 3); if (Math.random() < (ace ? 0.9 : D0.jink)) u.side = -u.side; }
    des.set(-relP.z, 0, relP.x).normalize().multiplyScalar(u.side);
    if (ace) {   // rolling scissors: reversals in and out of the vertical, slow down when the player is close behind
      des.y = agl < 500 ? 0.35 : agl > 1300 ? -0.25 + 0.3 * u.side : 0.3 * u.side;
      if (distP < 900) thr = 0.35;
    } else des.y = agl > 1300 ? -0.35 : agl < 500 ? 0.3 : (u.V > 270 ? 0.25 : 0);
    nMax = gMax + 1;
  } else {   // extend: unload, nose a little low, away from the player
    des.copy(relP).negate(); des.y = 0; des.normalize(); des.y = agl > 800 ? -0.12 : 0.06; nMax = 3;
  }
  des.normalize();
  flyStep(u, des, nMax, thr, dt);
  // ---- guns
  nFiring += u.burst > 0 ? 1 : 0;
  if (u.ai === AI_ENG || u.ai === AI_DEF) nEngaged++;
  if (u.burstCd > 0) u.burstCd -= dt;
  const tof = dist / 1000;
  const aim = _e.copy(TV).sub(u.vel).multiplyScalar(tof).add(rel);
  if (ace && !onW) aim.addScaledVector(pAcc, 0.5 * tof * tof);
  const cs = aim.dot(u.fdir) / aim.length();
  const can = u.ai === AI_ENG && u.evadeT <= 0 && u.overT <= 0 && u.los && dist < 900 && dist > 80 && (onW ? W.alive : P.alive) && pOk && !safe;
  if (u.burst > 0) {
    if (!can || cs < Math.cos(6 * DEG)) { u.burst = 0; u.rwr.guns = false; }
    else {
      u.burst -= dt; u.tracerT -= dt;
      const om = onW ? 0.1 : pOmega, omK = ace ? 0.2 : 0.14;
      while (u.tracerT <= 0) {
        u.tracerT += 1 / 12;
        const off = Math.acos(Math.min(1, cs)) / (4 * DEG);
        const pr = 0.3 * acc * clamp((900 - dist) / 700, 0.15, 1) / (1 + (om / omK) ** 2) * clamp(1 - 0.6 * off, 0.3, 1);
        const hit = Math.random() < pr;
        _f.copy(TP).addScaledVector(TV, tof);
        if (!hit) _f.add(_r.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(8, 35)));
        _u.copy(u.pos).addScaledVector(u.fdir, 8);
        fireTracer(_u, _f, tof, hit, Math.round(rnd(5, 8) * D0.dmg), M.tracer, ace ? 'ace gun' : 'bandit gun', onW);
        if (Math.random() < 0.3) ctx.audio.at?.(u.pos, 'impact', 0.45);
      }
    }
  } else if (can && cs > Math.cos(4 * DEG) && u.burstCd <= 0) {
    u.burst = rnd(0.5, 0.9) * (ace ? 1.3 : 1); u.tracerT = 0; u.burstCd = u.burst + rnd(1.6, 2.8) * cd; u.rwr.guns = !onW;
  }
  // ---- missile (rare; aces more often and from closer in): from medium range with the player in front
  if (u.mslCd > 0) u.mslCd -= dt;
  else if (!onW && u.ai === AI_ENG && u.los && pOk && !safe && dist > (ace ? 1800 : 2500) && dist < 7000 && rel.dot(u.fdir) / dist > (ace ? 0.9 : 0.94)) {
    _e.copy(u.pos).addScaledVector(u.fdir, 12).addScaledVector(u.upv, -2);
    if (launchMissile(_e, u.vel)) {
      u.mslCd = (ace ? rnd(14, 22) : rnd(25, 40)) * D0.cd; addFeed(`${unitName(u)} ${u.idx} · FOX 2`);
      sayRadio(ace ? L('ALPENSCHILD: The ace is firing — missile in the air, defend!', 'ALPENSCHILD: Das Ass feuert — Rakete in der Luft, abwehren!') : L('ALPENSCHILD: Missile launch! Bandit firing — defend!', 'ALPENSCHILD: Raketenstart! Bandit feuert — abwehren!'));
    } else u.mslCd = 6;
  }
  rwr(u, pOk && distP < 12000, u.ai === AI_ENG && !onW && dist < 6000 ? 'lock' : 'search');
  orient(u, dt);
  u.target.radius = RADIUS[u.kind];
}
// point-mass flight: rotate the velocity direction towards des with a G limit, simple energy equation, terrain + map limits
function flyStep(u, des, nMax, thr, dt) {
  const w = ctx.world, h = w.heightAt;
  // terrain look-ahead
  let need = 0;
  for (let k = 1; k <= 3; k++) {
    const t = k === 1 ? 1.2 : k === 2 ? 2.6 : 4.5;
    const px = u.pos.x + u.fdir.x * u.V * t, pz = u.pos.z + u.fdir.z * u.V * t, py = u.pos.y + u.fdir.y * u.V * t;
    const clr = h(px, pz) + 230 - py; if (clr > need) need = clr;
  }
  const agl = u.pos.y - h(u.pos.x, u.pos.z);
  if (need > 0) { des.y = Math.max(des.y, clamp(need / 300, 0.25, 0.9)); nMax = Math.max(nMax, 5) + 1; }
  if (agl < 160) { des.y = Math.max(des.y, 0.7); nMax += 1; }
  const m = 2800;
  if (u.pos.x > w.X1 - m) des.x -= 1; if (u.pos.x < w.X0 + m) des.x += 1;
  if (u.pos.z > w.Z1 - m) des.z -= 1; if (u.pos.z < w.Z0 + m) des.z += 1;
  if (u.pos.y > 6500) des.y = Math.min(des.y, -0.2);
  des.normalize();
  const dot = clamp(u.fdir.dot(des), -1, 1), ang = Math.acos(dot), maxA = nMax * 9.81 / u.V * dt;
  u.pfdir.copy(u.fdir);
  if (ang > maxA) {
    _r.copy(des).addScaledVector(u.fdir, -dot);
    if (_r.lengthSq() < 1e-8) _r.copy(u.upv);   // exactly opposite: pull through the lift vector
    _r.normalize();
    u.fdir.multiplyScalar(Math.cos(maxA)).addScaledVector(_r, Math.sin(maxA)).normalize();
  } else u.fdir.copy(des);
  u.n = Math.min(ang, maxA) / dt * u.V / 9.81;
  const acc = 20 * thr - 20 / (300 * 300) * u.V * u.V - 9.81 * u.fdir.y - 1.2 * Math.max(0, u.n - 1);
  u.V = clamp(u.V + acc * dt, 150, 330);
  u.vel.copy(u.fdir).multiplyScalar(u.V);
  u.pos.addScaledVector(u.vel, dt);
  const floor = h(u.pos.x, u.pos.z) + 70;
  if (u.pos.y < floor) u.pos.y = floor;
  if (u.glow) { u.glow.scale.setScalar(2.2 + 1.6 * thr); }
}
function orient(u, dt) {   // coordinated flight: lift vector = lateral acceleration + gravity
  _u.copy(u.fdir).sub(u.pfdir).divideScalar(Math.max(dt, 1e-4)).multiplyScalar(u.V);
  _u.y += 9.81; _u.addScaledVector(u.fdir, -_u.dot(u.fdir));
  if (_u.lengthSq() < 4) _u.copy(u.upv).addScaledVector(u.fdir, -u.upv.dot(u.fdir));
  _u.normalize();
  u.upv.lerp(_u, 1 - Math.exp(-dt * 6)).addScaledVector(u.fdir, -u.upv.dot(u.fdir)).normalize();
  _r.crossVectors(u.fdir, u.upv); _u.crossVectors(_r, u.fdir);
  _m4.makeBasis(_r, _u, _e.copy(u.fdir).negate()); u.g.quaternion.setFromRotationMatrix(_m4);
}
function fallStep(u, dt) {
  const h = ctx.world.heightAt;
  u.fv.y -= 9.81 * dt; u.fv.multiplyScalar(1 - dt * 0.08);
  u.pos.addScaledVector(u.fv, dt); u.vel.copy(u.fv);
  u.g.rotateZ(u.spin * dt); u.g.rotateX(u.spin * 0.2 * dt);
  if (u.kind === 'heli' && u.rotor) u.rotor.rotation.y += dt * 8;
  if ((u.smokeT -= dt) <= 0) {
    u.smokeT = 0.035 / partQ();
    emit(u.pos.x, u.pos.y, u.pos.z, rnd(-3, 3), rnd(-3, 3), rnd(-3, 3), rnd(0.8, 1.2), 4, 9, 0.08, 0.075, 0.07, 0.9, 1, 0.35, 1.5, 0);
    emit(u.pos.x, u.pos.y, u.pos.z, rnd(-2, 2), 2, rnd(-2, 2), rnd(5, 7), 5, rnd(20, 30), 0.12, 0.115, 0.11, 0.5, 0, 0, 1, 0.2);
  }
  const g = h(u.pos.x, u.pos.z);
  if (u.pos.y < g + 2) { u.pos.y = g + 2; boom(u.pos, 0.9, true); deactivate(u); }   // crashed: back to the pool
}

// =====================================================================================================================
// Bombers ("Bomberverband / Gunship-Eskorte")
// =====================================================================================================================
const ENG_POS = [new V3(-5.6, 1.15, 2.8), new V3(5.6, 1.15, 2.8)];
function spawnBomber(wave, leg, slot) {
  const u = freeUnit('bomber'); if (!u) return null;
  const w = ctx.world;
  u.idx = ++S.unitN.bomber;
  activate(u, wave);
  u.leg = leg; u.legI = 1; u.dropped = false;
  const [ex, ez] = leg.pts[0], [nx, nz] = leg.pts[1];
  _a.set(nx - ex, 0, nz - ez).normalize(); _b.set(-_a.z, 0, _a.x);
  // loose formation: lead, then echelon 300 m back and 260 m to alternating sides (kept as a fixed offset on every waypoint)
  const back = slot * 300, side = slot ? (slot % 2 ? 1 : -1) * 260 * Math.ceil(slot / 2) : 0;
  u.off.copy(_b).multiplyScalar(side).addScaledVector(_a, -back);
  u.pos.set(ex + u.off.x, 0, ez + u.off.z);
  u.cruise = rnd(3300, 3700) + slot * 70;
  u.pos.y = Math.max(u.cruise, w.heightAt(u.pos.x, u.pos.z) + 1500);
  u.fdir.copy(_a); u.pfdir.copy(_a); u.upv.set(0, 1, 0); u.V = BOMBER_V; u.vel.copy(_a).multiplyScalar(BOMBER_V);
  for (const t of u.tur) { t.burst = 0; t.burstCd = rnd(1, 3); t.tracerT = 0; }
  u.smokeT = 0; u.slotN = 0;
  u.g.quaternion.setFromUnitVectors(NEGZ, u.fdir);
  rwr(u, true, 'search');
  return u;
}
function bomberEscape(u) {
  deactivate(u); S.escaped++;
  addFeed(L(`BOMBER ${u.idx} ESCAPED`, `BOMBER ${u.idx} ENTKOMMEN`));
  sayRadio(L('ALPENSCHILD: A bomber has left the airspace — that one got through.', 'ALPENSCHILD: Ein Bomber hat den Luftraum verlassen — der war zu viel.'));
  escortsEngage(u, true);
}
const dmgLevel = u => u.hp > HP.bomber * 0.65 ? 0 : u.hp > HP.bomber * 0.35 ? 1 : 2;
function bomberStep(u, dt) {
  if (!u.alive) { if (u.falling) bomberFall(u, dt); return; }
  const w = ctx.world, h = w.heightAt, P = ctx.plane;
  const wp = u.leg.pts[u.legI];
  const tx = wp[0] + u.off.x, tz = wp[1] + u.off.z, dx = tx - u.pos.x, dz = tz - u.pos.z, dh = Math.hypot(dx, dz);
  const last = u.legI === u.leg.pts.length - 1;
  if (dh < 900) {
    if (u.legI === 1 && !u.dropped) {
      u.dropped = true; addFeed(L(`BOMBER ${u.idx} · BOMBS AWAY ${u.leg.site.toUpperCase()}`, `BOMBER ${u.idx} · ABWURF ${u.leg.site.toUpperCase()}`));
      sayRadio(L(`ALPENSCHILD: Bomber over ${u.leg.site} — bombs away! Intercept before it gets out again.`, `ALPENSCHILD: Bomber über ${u.leg.site} — Abwurf! Abfangen, bevor er wieder draußen ist.`));
    }
    if (!last) u.legI++; else { bomberEscape(u); return; }
  }
  if (last && !w.inMap(u.pos.x, u.pos.z, -500)) { bomberEscape(u); return; }
  // heading: ≤ 2°/s turns towards the waypoint
  const yawNow = Math.atan2(u.fdir.x, -u.fdir.z), yawT = Math.atan2(dx, -dz);
  let dy = yawT - yawNow; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
  const yaw = yawNow + clamp(dy, -0.035 * dt, 0.035 * dt);
  const hx = Math.sin(yaw), hz = -Math.cos(yaw);
  // altitude: cruise, at least 1.4 km above the terrain up to 4.5 km ahead, at most 3 km above the ground here
  let gmax = h(u.pos.x, u.pos.z);
  for (let k = 1; k <= 3; k++) gmax = Math.max(gmax, h(u.pos.x + hx * 1500 * k, u.pos.z + hz * 1500 * k));
  const yT = Math.min(Math.max(u.cruise, gmax + 1400), Math.max(h(u.pos.x, u.pos.z) + 3000, gmax + 1400));
  const lvl = dmgLevel(u);
  const vy = clamp((yT - u.pos.y) * 0.04, -6, lvl === 2 ? 3 : 9);
  u.V += (BOMBER_V * (lvl === 2 ? 0.85 : 1) - u.V) * Math.min(1, dt * 0.3);
  u.pfdir.copy(u.fdir);
  const hv = Math.sqrt(Math.max(1, u.V * u.V - vy * vy));
  u.fdir.set(hx * hv, vy, hz * hv).normalize();
  u.vel.copy(u.fdir).multiplyScalar(u.V); u.pos.addScaledVector(u.vel, dt);
  orient(u, dt);
  u.props[0].rotation.z += dt * (lvl === 2 ? 14 : 38); u.props[1].rotation.z -= dt * (lvl >= 1 ? 24 : 38);
  engineFx(u, dt, lvl);
  bomberGuns(u, dt);
  const dP = u.pos.distanceTo(P.pos);
  rwr(u, pOk && dP < 12000, u.tur[0].burst > 0 || u.tur[1].burst > 0 ? 'lock' : 'search');
}
// engine smoke (level 1: left engine) / fire (level 2: both); falling wreck: both burning
function engineFx(u, dt, level) {
  if (level <= 0 || (u.smokeT -= dt) > 0) return;
  u.smokeT = 0.05 / partQ();
  for (let i = 0; i < (level >= 2 ? 2 : 1); i++) {
    _c.copy(ENG_POS[i]).applyQuaternion(u.g.quaternion).add(u.pos);
    if (level >= 2) emit(_c.x, _c.y, _c.z, rnd(-2, 2), rnd(-2, 2), rnd(-2, 2), rnd(0.5, 0.9), 2.5, 7, 0.1, 0.09, 0.08, 0.9, 1, 0.3, 1.5, 0);
    emit(_c.x, _c.y, _c.z, rnd(-1.5, 1.5), rnd(0, 2), rnd(-1.5, 1.5), rnd(4, 6.5), 3, rnd(14, 24), level >= 2 ? 0.07 : 0.16, level >= 2 ? 0.065 : 0.155, level >= 2 ? 0.06 : 0.15, 0.55, 0, 0, 1, 0.2);
  }
}
function bomberFall(u, dt) {
  const h = ctx.world.heightAt;
  u.fv.y -= 9.81 * 0.7 * dt; u.fv.multiplyScalar(1 - dt * 0.04);
  u.pos.addScaledVector(u.fv, dt); u.vel.copy(u.fv);
  u.g.rotateZ(u.spin * dt); u.g.rotateX(-0.1 * dt);
  u.props[0].rotation.z += dt * 5; u.props[1].rotation.z -= dt * 9;
  engineFx(u, dt, 2);
  if ((u.secT -= dt) <= 0) {   // secondary explosions along the burning airframe
    u.secT = rnd(1.0, 2.6);
    _a.set(rnd(-9, 9), rnd(-0.5, 2), rnd(-6, 10)).applyQuaternion(u.g.quaternion).add(u.pos); boom(_a, rnd(0.35, 0.6));
  }
  const g = h(u.pos.x, u.pos.z);
  if (u.pos.y < g + 3) { u.pos.y = g + 3; boom(u.pos, 2.0, true); deactivate(u); }
}
// defensive turrets: dorsal (upper hemisphere) + tail (63° rear cone), tracer bursts within TURRET_R at the player or the wingman
function turretArc(u, t, tp, gp) {
  const R = TURRET_R * diff().range;
  _c.copy(tp).sub(gp); const d = _c.length(); if (d > R || d < 30) return false;
  _c.divideScalar(d).applyQuaternion(_q2.copy(u.g.quaternion).invert());
  return t.arc === 'dorsal' ? _c.y > -0.1 : _c.z > 0.45;
}
function bomberGuns(u, dt) {
  const P = ctx.plane, D = diff(), W = ctx.wingman, safe = runwayDist(P.pos) < SAFE_R;
  for (const t of u.tur) {
    if (t.burstCd > 0) t.burstCd -= dt;
    _u.copy(t.off).applyQuaternion(u.g.quaternion).add(u.pos);
    let tp = null, tv = null, tw = false;
    if (pOk && !safe && P.alive && turretArc(u, t, P.pos, _u)) { tp = P.pos; tv = P.vel; }
    else if (pOk && W?.alive && W.pos && turretArc(u, t, W.pos, _u)) { tp = W.pos; tv = W.vel || ZERO; tw = true; }
    if (t.arc === 'dorsal' && tp) {   // turret yaw follows the target (bomber frame)
      _c.copy(tp).sub(_u).applyQuaternion(_q2.copy(u.g.quaternion).invert());
      u.turret.rotation.y = Math.atan2(-_c.x, -_c.z);
    }
    if (t.burst > 0) {
      if (!tp) { t.burst = 0; continue; }
      t.burst -= dt; t.tracerT -= dt; nFiring++;
      const R = TURRET_R * D.range, dist = tp.distanceTo(_u), tof = dist / 850, om = tw ? 0.1 : pOmega;
      while (t.tracerT <= 0) {
        t.tracerT += 1 / 11;
        const pr = 0.13 * D.acc * clamp((R - dist) / (R * 0.7), 0.1, 1) / (1 + (om / 0.18) ** 2);
        const hit = Math.random() < pr;
        _f.copy(tp).addScaledVector(tv, tof);
        if (!hit) _f.add(_r.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(10, 45)));
        fireTracer(_u, _f, tof, hit, Math.round(rnd(3, 6) * D.dmg), M.flakTracer, 'bomber gun', tw);
      }
      if (Math.random() < dt * 5) ctx.audio.at?.(u.pos, 'impact', 0.5);
    } else if (tp && t.burstCd <= 0) {
      t.burst = rnd(1.2, 2.2); t.tracerT = 0; t.burstCd = t.burst + rnd(1.4, 3) * D.cd;
      if (!S.saidTurret && !tw) { S.saidTurret = true; sayRadio(L('EDELWEISS 1: Defensive fire from the bomber — dorsal and tail turrets!', 'EDELWEISS 1: Abwehrfeuer vom Bomber — Rücken- und Heckstand!')); }
    }
  }
}

// =====================================================================================================================
// Attack helicopters
// =====================================================================================================================
const H_TRANSIT = 0, H_POP = 1, H_FIRE = 2, H_HIDE = 3;
function spawnHeli(wave, routeKey) {
  const u = freeUnit('heli'); if (!u) return null;
  const r = routes[routeKey];
  u.idx = ++S.unitN.heli;
  activate(u, wave);
  u.route = r; u.s = rnd(0.1, 0.6) * r.L; u.dir = Math.random() < 0.5 ? 1 : -1; u.V = 36;
  routeAt(r, u.s, u.pos); u.baseY = 45; u.pos.y = ctx.world.heightAt(u.pos.x, u.pos.z) + 45; u.prev.copy(u.pos);
  routeDir(r, u.s, _a); u.yaw = Math.atan2(-_a.x * u.dir, -_a.z * u.dir);
  u.hState = H_TRANSIT; u.hT = 0; u.hCd = rnd(4, 10); u.salvo = 0; u.losT = rnd(0, 0.5); u.masked = true;
  removeTarget(u);   // terrain-masked until the player sees it
  u.boss = false; u.hidden = nightHidden(u);
  return u;
}
function heliStep(u, dt) {
  const P = ctx.plane, w = ctx.world, D = diff();
  if (!u.alive) { if (u.falling) fallStep(u, dt); return; }
  u.prev.copy(u.pos);
  const rel = _h.copy(P.pos).sub(u.pos), dist = rel.length();
  const pAgl = P.pos.y - w.heightAt(P.pos.x, P.pos.z);
  if ((u.losT -= dt) <= 0) {
    u.losT = 0.3;
    u.los = P.alive && dist < 12000 && losClear(u.pos, P.pos, 4);
    u.masked = !(u.los || dist < 1500);
    syncTarget(u);
  }
  nightStep(u, dt);
  if (u.hCd > 0) u.hCd -= dt;
  u.hT += dt;
  const safe = runwayDist(P.pos) < SAFE_R;
  let speedT = 36, climb = 0, faceP = false;
  switch (u.hState) {
    case H_TRANSIT:
      if (pOk && !safe && u.hCd <= 0 && dist < 4000 * D.range && pAgl < 1500 && u.hT > 0.5) {
        u.hT = 0;
        _b.copy(u.pos); _b.y += 70;
        if (losClear(_b, P.pos)) { u.hState = H_POP; u.hT = 0; }
      }
      break;
    case H_POP:
      speedT = 0; climb = 70; faceP = true;
      if (!pOk || dist > 5500) { u.hState = H_HIDE; u.hT = 0; u.hCd = rnd(6, 10); break; }
      if (u.pos.y > w.heightAt(u.pos.x, u.pos.z) + u.baseY + 60) {
        _b.set(-Math.sin(u.yaw), 0, -Math.cos(u.yaw)); _c.copy(rel).setY(0).normalize();
        if (_b.dot(_c) > 0.97 && u.los) { u.hState = H_FIRE; u.hT = 0; u.salvo = 4 + (Math.random() * 3 | 0); u.salvoT = 0.3; }
      }
      if (u.hT > 9) { u.hState = H_HIDE; u.hT = 0; u.hCd = rnd(8, 12); }
      break;
    case H_FIRE:
      speedT = 0; climb = 70; faceP = true;
      u.salvoT -= dt;
      if (u.salvo > 0 && u.salvoT <= 0) { fireRocket(u); u.salvo--; u.salvoT = 0.22; reveal(u, REVEAL_T); }
      if (u.salvo <= 0 && u.salvoT <= -0.6) { u.hState = H_HIDE; u.hT = 0; u.hCd = rnd(12, 18) * D.cd; }
      break;
    case H_HIDE:
      if (u.hT > 4) { u.hState = H_TRANSIT; u.hT = 0; }
      break;
  }
  if (u.hState === H_FIRE || u.hState === H_POP) nEngaged += 0.6;
  // movement along the route (stops for a pop-up)
  u.V += clamp(speedT - u.V, -12 * dt, 6 * dt);
  u.s += u.dir * u.V * dt;
  if (u.s > u.route.L - 50) u.dir = -1; else if (u.s < 50) u.dir = 1;
  routeAt(u.route, u.s, _b);
  u.pos.x += (_b.x - u.pos.x) * Math.min(1, dt * 2); u.pos.z += (_b.z - u.pos.z) * Math.min(1, dt * 2);
  // terrain following: low (baseY AGL), looking ahead along the route
  routeAt(u.route, u.s + u.dir * 150, _c);
  const g = w.heightAt(u.pos.x, u.pos.z), gAhead = w.heightAt(_c.x, _c.z);
  const yT = Math.max(g, gAhead - 10) + u.baseY + climb;
  u.pos.y += clamp(yT - u.pos.y, -8 * dt, 12 * dt);
  if (u.pos.y < g + 15) u.pos.y = g + 15;
  u.vel.copy(u.pos).sub(u.prev).divideScalar(Math.max(dt, 1e-4));
  // heading: along the route, or towards the player in a pop-up
  let yawT;
  if (faceP) yawT = Math.atan2(-rel.x, -rel.z);
  else { routeDir(u.route, u.s, _c); yawT = Math.atan2(-_c.x * u.dir, -_c.z * u.dir); }
  let dy = yawT - u.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
  const yr = clamp(dy, -0.9 * dt, 0.9 * dt); u.yaw += yr;
  const pitch = -0.1 * u.V / 36 + (faceP ? 0.04 : 0), roll = clamp(-yr / dt * 0.35, -0.35, 0.35);
  u.g.rotation.set(pitch, u.yaw, roll, 'YXZ');
  u.rotor.rotation.y += dt * 28; u.tail.rotation.x += dt * 45;
}

// =====================================================================================================================
// Convoys (vehicles + mobile flak) and the boss complex (static ground units)
// =====================================================================================================================
function spawnConvoy(wave, routeKey, n) {
  const r = routes[routeKey], c = { route: r, v: 8, haltT: 0, alert: false, list: [] };
  const sp = 45, s0 = r.L * rnd(0.12, 0.35) + sp * n;
  for (let i = 0; i < n; i++) {
    const kind = i === 2 ? 'aa' : 'vehicle';
    const u = freeUnit(kind); if (!u) continue;
    u.idx = ++S.unitN[kind];
    activate(u, wave);
    u.route = r; u.convoy = c; u.s = s0 - i * sp; u.dir = 1; u.boss = false; u.burst = 0; u.burstCd = rnd(1, 3); u.losT = rnd(0, 0.4);
    routeAt(r, u.s, u.pos); u.pos.y = triHeight(u.pos.x, u.pos.z);
    routeDir(r, u.s, _a); u.yaw = Math.atan2(-_a.x, -_a.z);
    c.list.push(u);
  }
  convoys.push(c);
  return c;
}
function convoyStep(c, dt) {
  if (c.haltT > 0) c.haltT -= dt;
  const vT = c.haltT > 0 ? 0 : c.alert ? 13 : 8;
  c.v += clamp(vT - c.v, -4 * dt, 2 * dt);
  let flip = false, any = false;
  for (const u of c.list) {
    if (!u.alive) continue; any = true;
    u.s += u.dir * c.v * dt;
    if ((u.dir > 0 && u.s > c.route.L - 25) || (u.dir < 0 && u.s < 25)) flip = true;
  }
  if (flip) for (const u of c.list) u.dir = -u.dir;
  if (!any) return;
  for (const u of c.list) { if (u.alive) placeVehicle(u, dt); groundStep(u, dt); }
}
function placeVehicle(u, dt) {
  routeAt(u.route, u.s, u.pos);
  routeDir(u.route, u.s, _a); if (u.dir < 0) _a.negate();
  const yawT = Math.atan2(-_a.x, -_a.z);
  let dy = yawT - u.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); u.yaw += clamp(dy, -1.2 * dt, 1.2 * dt);
  const fx = -Math.sin(u.yaw), fz = -Math.cos(u.yaw), x = u.pos.x, z = u.pos.z;
  const hF = triHeight(x + fx * 3, z + fz * 3), hB = triHeight(x - fx * 3, z - fz * 3);
  const hR = triHeight(x - fz * 1.5, z + fx * 1.5), hL = triHeight(x + fz * 1.5, z - fx * 1.5);
  u.pos.y = (hF + hB) / 2 + 0.05;
  u.g.rotation.set(Math.atan2(hF - hB, 6), u.yaw, Math.atan2(hR - hL, 3), 'YXZ');
  u.vel.set(fx, 0, fz).multiplyScalar(u.convoy ? u.convoy.v : 0);
}
// static / convoy ground unit: wreck smoke, flak turret, SAM launches, radar spin
function groundStep(u, dt) {
  const P = ctx.plane, D = diff();
  if (!u.alive) {
    if (u.wreckT > 0) {
      u.wreckT -= dt;
      const k = u.wreckT / 40;
      if (Math.random() < dt * 14 * k * partQ()) emit(u.pos.x + rnd(-1.5, 1.5), u.pos.y + 1.5, u.pos.z + rnd(-1.5, 1.5), rnd(-0.8, 0.8), rnd(4, 7), rnd(-0.8, 0.8), rnd(0.7, 1.2), 2.4, 6, 0.1, 0.09, 0.085, 0.9, 1, 0.55, 0.6, 1.5);
      if (Math.random() < dt * 5 * partQ()) emit(u.pos.x, u.pos.y + 3, u.pos.z, rnd(-1, 1), rnd(6, 10), rnd(-1, 1), rnd(10, 16), 5, rnd(35, 55), 0.11, 0.105, 0.1, 0.6, 0, 0, 0.1, 0.25);
    }
    return;
  }
  nightStep(u, dt);
  if (u.dish) u.dish.rotation.y += dt * (u.kind === 'radar' || u.variant === 'radar' ? 1.3 : 2.4);
  if (u.kind === 'aa') searchlightStep(u, dt);
  if (u.kind !== 'aa' && u.kind !== 'sam') return;
  const rel = _a.copy(P.pos).sub(u.pos), dist = rel.length();
  if ((u.losT -= dt) <= 0) { u.losT = 0.35; _b.copy(u.pos); _b.y += 4; u.los = pOk && dist < 9000 && losClear(_b, P.pos); }
  const safe = runwayDist(P.pos) < SAFE_R;
  if (u.kind === 'aa') {
    // turret follows the player
    let ly = Math.atan2(-rel.x, -rel.z) - u.g.rotation.y;   // turret yaw relative to the hull
    ly = Math.atan2(Math.sin(ly), Math.cos(ly));
    const cur = u.turret.rotation.y, dd = Math.atan2(Math.sin(ly - cur), Math.cos(ly - cur));
    u.turret.rotation.y = cur + clamp(dd, -1.6 * dt, 1.6 * dt);
    u.guns.rotation.x = clamp(Math.atan2(rel.y, Math.hypot(rel.x, rel.z)), 0, 1.3);
    const R = 3000 * D.range;
    if (u.burstCd > 0) u.burstCd -= dt;
    const can = u.los && dist < R && !safe && P.alive && Math.abs(dd) < 0.15;
    if (u.burst > 0) {
      if (!can) u.burst = 0;
      else {
        u.burst -= dt; u.tracerT -= dt; nFiring++;
        while (u.tracerT <= 0) {
          u.tracerT += 1 / 10;
          const tof = dist / 900, pr = 0.1 * D.acc * D.flak * slAcc(u) * clamp((R - dist) / (R * 0.7), 0.1, 1) / (1 + (pOmega / 0.2) ** 2);
          const hit = Math.random() < pr;
          _f.copy(P.pos).addScaledVector(P.vel, tof);
          if (!hit) _f.add(_r.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(12, 60)));
          _u.set(0, 0.1, -3.6).applyQuaternion(u.guns.getWorldQuaternion(_q)).add(u.guns.getWorldPosition(_c));
          fireTracer(_u, _f, tof, hit, Math.round(rnd(3, 6) * D.dmg), M.flakTracer, 'flak');
          if (Math.random() < 0.35) {   // flak burst near the predicted point: flash that cools into a black puff
            _f.copy(P.pos).addScaledVector(P.vel, tof).add(_r.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(rnd(25, 90)));
            emit(_f.x, _f.y, _f.z, rnd(-2, 2), rnd(-1, 2), rnd(-2, 2), rnd(2.5, 3.5), 4, 13, 0.07, 0.065, 0.06, 0.85, 1, 0.12, 1.2, 0);
          }
        }
        if (Math.random() < dt * 6) ctx.audio.at?.(u.pos, 'impact', 0.6);
        reveal(u, REVEAL_T);   // muzzle flashes give it away at night
      }
    } else if (can && u.burstCd <= 0) {
      u.burst = rnd(1.4, 2.4); u.tracerT = 0; u.burstCd = u.burst + rnd(1.5, 3.5) * D.cd;
      if (!u.saidFlak) { u.saidFlak = true; sayRadio(L('EDELWEISS 1: Flak on the ground — they\'re shooting!', 'EDELWEISS 1: Flak am Boden — sie schießen!')); }
    }
  } else if (u.kind === 'sam') {
    // launches only with the radar alive; turret slews towards the player
    let radar = null;
    if (u.train) radar = u.train.radar?.alive ? u.train.radar : null;   // train SAM cars: guided by the radar car
    else for (const x of pool.radar) if (x.active && x.alive && x.boss) radar = x;
    const yawW = Math.atan2(-rel.x, -rel.z); let ly = yawW - u.g.rotation.y; ly = Math.atan2(Math.sin(ly), Math.cos(ly));
    u.turret.rotation.y += clamp(Math.atan2(Math.sin(ly - u.turret.rotation.y), Math.cos(ly - u.turret.rotation.y)), -0.5 * dt, 0.5 * dt);
    if (u.mslCd > 0) u.mslCd -= dt;
    if (radar) radar.rwr.state = u.los && dist < 9000 ? 'lock' : 'search';
    if (radar && u.los && !safe && P.alive && pOk && dist < 9000 * D.range && dist > 1500 && u.mslCd <= 0 && S.simT - S.lastSam > 9) {
      _b.copy(u.pos); _b.y += 6;
      _c.copy(rel).normalize().multiplyScalar(60); _c.y += 50;
      if (launchMissile(_b, _c)) {
        u.mslCd = rnd(25, 40) * D.cd; S.lastSam = S.simT; addFeed(u.train ? L('SAM CAR · LAUNCH', 'SAM-WAGEN · START') : L('SAM · LAUNCH', 'SAM · START')); reveal(u, 8);
        sayRadio(u.train ? L('ALPENSCHILD: SAM launch from the train!', 'ALPENSCHILD: SAM-Start vom Zug!') : L('ALPENSCHILD: SAM launch from the site!', 'ALPENSCHILD: SAM-Start aus der Stellung!'));
      }
      else u.mslCd = 5;
    }
  }
}
function spawnBoss(wave, site) {
  const w = ctx.world;
  S.bossAlive = true; S.bossName = site.name;
  const put = (kind, dx, dz, yaw) => {
    const u = freeUnit(kind); if (!u) return null;
    u.idx = ++S.unitN[kind];
    activate(u, wave); u.boss = true; u.convoy = null; u.route = null;
    u.pos.set(site.x + dx, 0, site.z + dz); u.pos.y = triHeight(u.pos.x, u.pos.z) + 0.05; u.yaw = yaw;
    u.g.rotation.set(0, yaw, 0); u.vel.set(0, 0, 0); u.burst = 0; u.burstCd = rnd(1, 3); u.mslCd = rnd(6, 14); u.losT = rnd(0, 0.4);
    if (u.turret && kind === 'aa') u.turret.rotation.y = 0;
    return u;
  };
  const r = put('radar', 0, 0, rnd(0, 6.28)); if (r) rwr(r, true, 'search');
  for (let i = 0; i < 3; i++) { const a = i / 3 * 6.283 + 0.4; put('sam', Math.cos(a) * 42, Math.sin(a) * 42, -a - Math.PI / 2); }
  for (let i = 0; i < 2; i++) { const a = i * Math.PI + 1.2; put('aa', Math.cos(a) * 70, Math.sin(a) * 70, -a); }
  // decor: sandbag berms + camo net (static, merged)
  decor.position.set(site.x, triHeight(site.x, site.z), site.z); decor.visible = true;
}
function buildDecor() {
  const bags = [];
  for (const [r, n] of [[42, 3], [70, 2], [0, 1]]) for (let i = 0; i < n; i++) {
    const a0 = (r === 42 ? i / 3 * 6.283 + 0.4 : r === 70 ? i * Math.PI + 1.2 : 0), cx = Math.cos(a0) * r, cz = Math.sin(a0) * r, R = r ? 7 : 9;
    for (let k = 0; k < 10; k++) {
      if (k === 0 || k === 9) continue;   // gap = entrance
      const a = k / 10 * 6.283, x = cx + Math.cos(a) * R, z = cz + Math.sin(a) * R;
      bags.push(new THREE.BoxGeometry(4.4, 1.1, 1.3).rotateY(-a + Math.PI / 2).translate(x, 0.4, z));
    }
  }
  decor = new THREE.Group(); decor.visible = false; root.add(decor);
  decor.add(new THREE.Mesh(merge(bags), M.sand));
  const net = new THREE.Mesh(nonIdx(new THREE.PlaneGeometry(14, 10, 4, 3).rotateX(-Math.PI / 2).translate(-2, 3.6, 7)), M.net);
  net.material = M.net; decor.add(net);
}

// =====================================================================================================================
// Night rule (hidden ground units), flak searchlights
// =====================================================================================================================
// seen at night: lit by a parachute flare (ctx.illumFlares, other module; absent -> nothing lit) or close to the jet
function seenAtNight(u, nf) {
  try { if (ctx.illumFlares?.illuminates?.(u.pos)) return true; } catch (e) { /* defensive: foreign module */ }
  const P = ctx.plane;
  return !!(P?.alive && P.pos.distanceTo(u.pos) < NIGHT_VIS_R * (1 + (1 - nf) * 0.5));
}
// true if the unit is hidden right now (also starts / extends the reveal grace period when it is seen)
function nightHidden(u) {
  const nf = night();
  if (nf <= NIGHT_ON || !u.alive) return false;
  if (u.kind === 'heli' ? u.pos.y - ctx.world.heightAt(u.pos.x, u.pos.z) > HELI_LOW : !GROUND_KIND[u.kind]) return false;
  if (seenAtNight(u, nf)) u.revealUntil = Math.max(u.revealUntil, S.simT + REVEAL_T);
  return !(u.revealUntil > S.simT);
}
function reveal(u, secs) {
  u.revealUntil = Math.max(u.revealUntil, S.simT + secs);
  if (u.hidden) { u.hidden = false; syncTarget(u); }
}
function nightStep(u, dt) {
  if (!u.alive || (u.nvT -= dt) > 0) return;
  u.nvT = 0.25;
  u.hidden = nightHidden(u); syncTarget(u);
}
// bombs.js only damages ctx.targets: a fresh crater next to a hidden unit still hurts it, and any blast reveals within 600 m
function craterCheck() {
  const cr = ctx.bombs?.craters; if (!cr) return;
  for (const c of cr) {
    if (!c.used || c.t > 0.5 || (c.cmbX === c.x && c.cmbZ === c.z)) continue;
    c.cmbX = c.x; c.cmbZ = c.z;
    for (const u of units) {
      if (!u.active || !u.alive || !GROUND_KIND[u.kind]) continue;
      const d = Math.hypot(u.pos.x - c.x, u.pos.z - c.z);
      if (d < 600) { const wasHidden = u.hidden; reveal(u, 4); if (wasHidden && d < 80 + RADIUS[u.kind]) damage(u, 'bomb'); }
    }
  }
}

// ---- searchlights: one pooled additive cone per flak unit at night / dusk (never a THREE light)
const beams = [];
const SL_HALF = Math.atan(70 / 2600), SL_LOCK_R = 2500, SL_ON = 0.35, SL_TRACK = 0.7, SL_HOLD = 2.5;
// the searchlight rule: it locks on when the target is inside the beam (within its length, 1.6 x the cone half-angle) or
// within SL_LOCK_R of the lamp, with line of sight either way
export function searchlightSees(origin, dir, target, los, len = 2600, half = SL_HALF) {
  if (!los) return false;
  const dx = target.x - origin.x, dy = target.y - origin.y, dz = target.z - origin.z, d = Math.hypot(dx, dy, dz);
  if (d < SL_LOCK_R) return true;
  if (d > len) return false;
  return (dx * dir.x + dy * dir.y + dz * dir.z) / d > Math.cos(half * 1.6);
}
const slAcc = u => (u.sl?.lock ? 1.6 : night() > NIGHT_ON ? 0.6 : 1);   // flak accuracy factor at night
function releaseBeam(u) {
  if (!u.sl) return;
  const b = u.sl.b; b.u = null; b.m.visible = false; b.lamp.visible = false; u.sl = null;
}
function searchlightStep(u, dt) {
  const nf = night(), P = ctx.plane;
  if (nf < SL_ON || !u.alive || !u.active || u.inTunnel) { releaseBeam(u); return; }
  if (!u.sl) {
    const b = beams.find(x => !x.u); if (!b) return;
    b.u = u; b.m.visible = b.lamp.visible = true;
    u.sl = { b, yaw: rnd(0, 6.28), pitch: rnd(0.6, 1.1), ph: rnd(0, 6.28), t: 0, lock: false, lockT: 0, dir: new V3(0, 1, 0), said: false };
  }
  const sl = u.sl; sl.t += dt;
  const o = _g.copy(u.pos); o.y += 4.2;
  if (pOk && P.alive && searchlightSees(o, sl.dir, P.pos, u.los)) sl.lockT = SL_HOLD; else sl.lockT -= dt;
  sl.lock = sl.lockT > 0 && pOk && P.alive;
  let yT, pT, rate;
  if (sl.lock) {
    _c.copy(P.pos).addScaledVector(P.vel, 0.25).sub(o);
    yT = Math.atan2(_c.x, -_c.z); pT = Math.atan2(_c.y, Math.hypot(_c.x, _c.z)); rate = SL_TRACK;
    if (!sl.said && !S.saidLight) { sl.said = S.saidLight = true; sayRadio(L('EDELWEISS 1: Searchlight has me — the flak is aiming now!', 'EDELWEISS 1: Scheinwerfer hat mich — die Flak schießt jetzt gezielt!')); }
  } else {   // search: slow sweeping figure across the sky
    yT = sl.yaw + 0.5; pT = 0.75 + 0.4 * Math.sin(sl.t * 0.31 + sl.ph); rate = 0.3;
  }
  let dy = yT - sl.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
  sl.yaw += clamp(dy, -rate * dt, rate * dt);
  sl.pitch += clamp(clamp(pT, 0.12, 1.45) - sl.pitch, -rate * dt, rate * dt);
  const cp = Math.cos(sl.pitch);
  sl.dir.set(Math.sin(sl.yaw) * cp, Math.sin(sl.pitch), -Math.cos(sl.yaw) * cp);
  const b = sl.b;
  b.m.position.copy(o); b.m.quaternion.setFromUnitVectors(NEGZ, sl.dir);
  b.m.material.color.setScalar(clamp((nf - SL_ON) / 0.3, 0, 1) * (sl.lock ? 1.35 : 1));
  b.lamp.position.copy(o); b.lamp.scale.setScalar(5 + ctx.camera.position.distanceTo(o) * 0.002);
}

// =====================================================================================================================
// Armoured train (boss): Unterinntalbahn, east map edge -> tunnel portal (TRAIN_LINE)
// =====================================================================================================================
let train = null;   // { route, s, v, vMax, alert, cars, loco, radar, escaped, warn, smokeT }
function spawnTrain(wave) {
  const r = routes.train, D = diff();
  const T = { route: r, s: TRAIN_START, v: 8, vMax: 17 * D.n ** 0.6, alert: false, cars: [], loco: null, radar: null, escaped: false, warn: 0, smokeT: 0 };
  TRAIN_CARS.forEach((role, i) => {
    const kind = role === 'aa' ? 'aa' : role === 'sam' ? 'sam' : 'train', variant = kind === 'train' ? role : 'car';
    const u = freeUnit(kind, variant); if (!u) return;
    u.idx = ++S.unitN[kind];
    activate(u, wave); u.train = T; u.ci = i; u.convoy = null; u.route = null; u.derail = 0; u.inTunnel = false;
    u.burst = 0; u.burstCd = rnd(1, 3); u.mslCd = rnd(8, 16); u.losT = rnd(0, 0.4); u.vel.set(0, 0, 0); u.saidFlak = false;
    if (kind === 'aa') u.turret.rotation.y = 0;
    T.cars.push(u);
    if (variant === 'loco') T.loco = u;
    if (variant === 'radar') { T.radar = u; rwr(u, true, 'search'); }
  });
  placeTrain(T);
  train = T;
  return T;
}
function placeTrain(T) {
  const r = T.route;
  for (const u of T.cars) {
    if (u.inTunnel || !u.active) continue;
    const sc = Math.min(T.s - u.ci * TRAIN_GAP, r.L);
    routeAt(r, sc, u.pos); routeDir(r, sc, _a);
    const yaw = Math.atan2(-_a.x, -_a.z), fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    if (u.derail) { u.pos.x += -fz * u.derail * 2.2; u.pos.z += fx * u.derail * 2.2; }   // wreck: off the rails, keeled over
    const x = u.pos.x, z = u.pos.z, hF = triHeight(x + fx * 7, z + fz * 7), hB = triHeight(x - fx * 7, z - fz * 7);
    u.pos.y = Math.max(hF, hB, triHeight(x, z)) + 0.05;
    u.g.rotation.set(Math.atan2(hF - hB, 14), yaw, u.derail * 0.38, 'YXZ');
    u.vel.set(fx, 0, fz).multiplyScalar(u.derail ? 0 : T.v);
  }
}
const trainLeft = T => Math.max(0, T.route.L - T.s);   // m to the tunnel portal (loco)
function trainEscape(T) {
  T.escaped = true; S.waveFailed = true;
  for (const u of T.cars) if (u.active) deactivate(u);
  addFeed(L('ARMOURED TRAIN ESCAPED', 'PANZERZUG ENTKOMMEN'));
  ctx.showMsg(poster(L('Train escaped', 'Zug entkommen'), L('Wave failed · no bonus', 'Welle verfehlt · kein Bonus')), 3.5);
  sayRadio(L('ALPENSCHILD: The train is in the tunnel — mission failed. We carry on.', 'ALPENSCHILD: Der Zug ist im Tunnel — Auftrag verfehlt. Wir machen weiter.'));
}
function trainStep(T, dt) {
  if (T.escaped) return;
  const loco = T.loco, locoOk = !!(loco && loco.alive);
  const vT = locoOk ? T.vMax * (T.alert ? 1.15 : 1) : 0;
  T.v += clamp(vT - T.v, -1.1 * dt, 0.45 * dt);   // heavy train: slow to speed up; brakes to a stop without its loco
  T.s += T.v * dt;
  if (locoOk && T.s >= T.route.L) { trainEscape(T); return; }
  for (const u of T.cars) {   // cars that pass the portal are gone into the tunnel
    if (!u.active || u.inTunnel || T.s - u.ci * TRAIN_GAP < T.route.L) continue;
    u.inTunnel = true; u.g.visible = false; removeTarget(u); rwr(u, false); releaseBeam(u);
  }
  placeTrain(T);
  for (const u of T.cars) if (u.active && !u.inTunnel) {
    groundStep(u, dt);
    if (u.alive && u.hp < HP[u.kind] * 0.5 && Math.random() < dt * 6 * partQ())   // damaged car: smoke
      emit(u.pos.x, u.pos.y + 3, u.pos.z, rnd(-1, 1), rnd(4, 7), rnd(-1, 1), rnd(5, 8), 3, rnd(18, 28), 0.14, 0.135, 0.13, 0.5, 0, 0, 0.3, 0.2);
  }
  // loco exhaust plume
  if (locoOk && (T.smokeT -= dt) <= 0) {
    T.smokeT = 0.09 / partQ();
    _c.set(0, 5.4, 4.0).applyEuler(loco.g.rotation).add(loco.pos);
    emit(_c.x, _c.y, _c.z, rnd(-0.6, 0.6), rnd(5, 8), rnd(-0.6, 0.6), rnd(4, 6), 1.5, rnd(10, 16), 0.09, 0.088, 0.085, 0.55, 0, 0, 0.4, 0.15);
  }
  // radio countdown
  if (locoOk && T.v > 1) {
    const tl = trainLeft(T) / T.v, marks = [120, 60, 30];
    if (T.warn < marks.length && tl < marks[T.warn]) {
      sayRadio(L(`ALPENSCHILD: Train ${marks[T.warn] >= 60 ? marks[T.warn] / 60 + ' minute' + (marks[T.warn] > 60 ? 's' : '') : marks[T.warn] + ' seconds'} from the tunnel — stop the loco!`, `ALPENSCHILD: Zug noch ${marks[T.warn] >= 60 ? marks[T.warn] / 60 + ' Minute' + (marks[T.warn] > 60 ? 'n' : '') : marks[T.warn] + ' Sekunden'} vor dem Tunnel — Lok stoppen!`));
      T.warn++;
    }
  }
  nEngaged += 0.3;
}

// =====================================================================================================================
// Wave director
// =====================================================================================================================
// waveSpec(n) -> { boss: site|null, train, fighters (incl. aces), aces, helis: [routeKey], convoy, bombers, leg, escorts, night, region }
//   boss every 4th wave, alternating: n % 8 == 4 armoured train, n % 8 == 0 radar/SAM complex
//   bombers on n % 4 == 3 (wave 3, 7, 11, ...); night op on n % 5 == 0
function waveSpec(n) {
  const D = diff(), boss = n % 4 === 0, bomberWave = n % 4 === 3, nightOp = n % 5 === 0;
  const scale = k => Math.max(1, Math.round(k * D.n));
  const pick = (list, k) => list[(k + list.length * 10) % list.length];
  const base = { boss: null, train: false, fighters: 0, aces: 0, helis: [], convoy: null, bombers: 0, leg: null, escorts: 0, night: nightOp, region: '' };
  if (boss && n % 8 === 4) return { ...base, train: true, fighters: n >= 12 ? 2 : 1, aces: n >= 12 ? 1 : 0, region: L('Lower Inn valley', 'Unterinntal') };
  if (boss) {
    const site = BOSS_SITES[(n / 8 - 1) % BOSS_SITES.length];
    return { ...base, boss: site, fighters: 2, aces: n >= 16 ? 1 : 0, helis: n >= 8 ? [pick(HELI_ROUTES, n)] : [], region: site.name };
  }
  if (bomberWave) {
    const leg = BOMBER_LEGS[((n - 3) / 4) % BOMBER_LEGS.length];
    const bombers = clamp(Math.round((1 + n / 8) * D.n), 1, 3);
    const escorts = clamp(Math.round((1 + n / 8) * D.n * 0.9), 1, D.maxAir);
    return { ...base, bombers, leg, escorts, helis: n >= 11 ? [pick(HELI_ROUTES, n)] : [], region: leg.name };
  }
  if (n === 1) return { ...base, fighters: 1, helis: ['halltal', 'halltal'], region: 'Halltal' };
  if (n === 2) return { ...base, helis: ['gleirsch'], convoy: { route: 'gleirsch', n: 5 }, region: 'Gleirschtal' };
  const helis = []; for (let i = 0; i < scale(2 + Math.floor(n / 5)); i++) helis.push(pick(HELI_ROUTES, n + i));
  const cr = pick(CONVOY_ROUTES, n), fighters = scale(1 + Math.floor(n / 3));
  const aces = n >= 6 && n % 2 === 0 ? Math.min(fighters, n >= 14 && D.maxAir >= 3 ? 2 : 1) : 0;
  return { ...base, fighters, aces, helis, convoy: n % 2 ? { route: cr, n: Math.min(6, 4 + Math.floor(n / 4)) } : null, region: n % 2 ? routes[cr].name : (n % 3 ? 'Nordkette' : 'Karwendel') };
}
// time of day for night ops (sky.js setTimeOfDay, loaded in init; absent -> the rule only applies if it is night anyway)
let setTod = null;
function startNight() {
  if (night() > NIGHT_ON || !setTod) return false;
  if (!S.nightForced) S.todPrev = ctx.timeOfDay?.index ?? 0;
  try { setTod('blue', 8); S.nightForced = true; } catch (e) { return false; }
  return true;
}
function endNight(secs = 8) {
  if (!S.nightForced) return;
  S.nightForced = false;
  try { setTod?.(S.todPrev ?? 0, secs); } catch (e) { /* ignore */ }
}
function startWave(n) {
  S.wave = n; S.phase = 'fight'; S.t = 0; S.waveFailed = false; S.saidEscort = false; S.saidTurret = false; S.saidLight = false;
  cleanup();
  const sp = waveSpec(n);
  S.region = sp.region; S.spec = sp;
  if (sp.night) {
    const forced = startNight();
    sayRadio(L(`ALPENSCHILD: Night mission${forced ? ' — it\'s getting dark' : ''}. Ground targets only visible under an illumination flare (2) or up close.`, `ALPENSCHILD: Nachteinsatz${forced ? ' — es wird dunkel' : ''}. Bodenziele nur unter Leuchtfallschirm (2) oder aus der Nähe sichtbar.`));
  }
  if (sp.boss) spawnBoss(n, sp.boss);
  if (sp.train) spawnTrain(n);
  if (sp.convoy) spawnConvoy(n, sp.convoy.route, sp.convoy.n);
  for (const k of sp.helis) spawnHeli(n, k);
  const bombers = [];
  for (let i = 0; i < sp.bombers; i++) { const b = spawnBomber(n, sp.leg, i); if (b) bombers.push(b); }
  for (let i = 0; i < sp.escorts && bombers.length; i++) spawnFighter(n, null, 'ace', bombers[i % bombers.length]);
  S.fighterQueue = sp.fighters; S.aceQueue = sp.aces; S.fighterSpawnT = sp.boss || sp.train ? 2 : 6;
  const sub = sp.boss ? L('Enemy site with escort', 'Feindstellung mit Begleitschutz') : sp.train ? L('Armoured train · stop it before the tunnel', 'Panzerzug · vor dem Tunnel stoppen') : sp.bombers ? L('Bomber formation with escort', 'Bomberverband mit Begleitschutz') : sp.night ? L('Night mission', 'Nachteinsatz') : L('Exercise Alpenschild', 'Übung Alpenschild');
  ctx.showMsg(poster(L(`Wave ${n} · Enemy contact ${sp.region}`, `Welle ${n} · Feindkontakt ${sp.region}`), sub), 3.5);
  ctx.audio.tone(330, 660, 0.35, 0.08, 'square');
  // radio lines
  if (sp.boss) sayRadio(L(`ALPENSCHILD: Radar and SAM site ${sp.boss.name} active, escort fighters airborne — take out the site!`, `ALPENSCHILD: Radar- und SAM-Stellung ${sp.boss.name} aktiv, Begleitjäger in der Luft — Stellung ausschalten!`));
  if (sp.train) sayRadio(L(`ALPENSCHILD: Armoured train on the Lower Inn valley line heading west, flak and SAM cars — stop it before the tunnel, loco first!`, `ALPENSCHILD: Panzerzug auf der Unterinntalbahn Richtung Westen, Flak- und SAM-Wagen — vor dem Tunnel stoppen, Lok zuerst!`));
  if (sp.bombers) sayRadio(L(`ALPENSCHILD: ${sp.bombers === 1 ? 'One bomber' : sp.bombers + ' bombers'} over the ${sp.leg.name} heading for ${sp.leg.site}, escort ${sp.escorts === 1 ? 'one ace' : sp.escorts + ' aces'} — intercept!`, `ALPENSCHILD: ${sp.bombers === 1 ? 'Ein Bomber' : sp.bombers + ' Bomber'} über dem ${sp.leg.name} Richtung ${sp.leg.site}, Begleitschutz ${sp.escorts === 1 ? 'ein Ass' : sp.escorts + ' Asse'} — abfangen!`));
  if (sp.fighters) { const alt = Math.round(3 + Math.random() * 2); sayRadio(L(`ALPENSCHILD: ${sp.fighters === 1 ? 'One bandit' : sp.fighters + ' bandits'} from the north over the Karwendel, altitude ${alt}000${sp.aces ? ', including a red-nosed ace' : ''} — Edelweiss 1, intercept.`, `ALPENSCHILD: ${sp.fighters === 1 ? 'Ein Bandit' : sp.fighters + ' Banditen'} aus Nord über dem Karwendel, Höhe ${alt}000${sp.aces ? ', darunter ein Ass mit roter Nase' : ''} — Edelweiss 1, abfangen.`)); }
  if (sp.convoy) sayRadio(L(`ALPENSCHILD: Convoy in the ${routes[sp.convoy.route].name}, ${sp.convoy.n} vehicles with air defence — cleared for low-level attack.`, `ALPENSCHILD: Konvoi im ${routes[sp.convoy.route].name}, ${sp.convoy.n} Fahrzeuge mit Flugabwehr — Tiefangriff frei.`));
  if (sp.helis.length) sayRadio(L(`ALPENSCHILD: ${sp.helis.length} attack helicopter${sp.helis.length > 1 ? 's' : ''} low in the ${routes[sp.helis[0]].name} — eyes on the slopes.`, `ALPENSCHILD: ${sp.helis.length} Kampfhubschrauber tief im ${routes[sp.helis[0]].name} — Augen auf die Hänge.`));
}
function waveLeft() {
  let n = S.fighterQueue;
  for (const u of units) if (u.active && u.alive && u.wave === S.wave && !u.inTunnel) n++;
  return n;
}
function cleanup() {   // remove the dead of older waves (wrecks of the last wave stay)
  for (const u of units) if (u.active && (!u.alive && !u.falling) && u.wave < S.wave - 1) deactivate(u);
  for (let i = convoys.length - 1; i >= 0; i--) if (convoys[i].list.every(u => !u.active)) convoys.splice(i, 1);
  if (train && train.cars.every(u => !u.active)) train = null;
  for (let i = ctx.targets.length - 1; i >= 0; i--) { const t = ctx.targets[i]; if (t.combat && !t.alive) { ctx.targets.splice(i, 1); for (const u of units) if (u.target === t) u.inTargets = false; } }
  if (!S.bossAlive && decor && !units.some(u => u.active && u.boss)) decor.visible = false;
}
function director(dt) {
  const P = ctx.plane;
  S.t += dt;
  if (S.phase === 'wait') {   // first wave: once airborne (or after a minute on the ground)
    if ((P.alive && !P.onGround && P.airT > 6) || S.t > 60) { S.phase = 'brief'; S.t = 0; }
  } else if (S.phase === 'brief') {
    if (S.t > 1.5) startWave(S.wave + 1);
  } else if (S.phase === 'fight') {
    if (S.fighterQueue > 0 && (S.fighterSpawnT -= dt) <= 0) {
      let air = 0; for (const k of ['fighter', 'ace']) for (const u of pool[k]) if (u.active && u.alive) air++;
      if (air < diff().maxAir) {
        const kind = S.aceQueue > 0 ? 'ace' : 'fighter', sp = S.spec || waveSpec(S.wave);
        if (spawnFighter(S.wave, sp.boss || null, kind)) { S.fighterQueue--; if (kind === 'ace') S.aceQueue--; }
      }
      S.fighterSpawnT = rnd(4, 8);
    }
    if (S.t > 3 && waveLeft() === 0) {
      S.phase = 'clear'; S.t = 0;
      if (S.waveFailed) {   // train escaped: no bonus, no life lost, the director moves on
        sayRadio(L('ALPENSCHILD: Wave failed — no bonus. New tasking follows.', 'ALPENSCHILD: Welle verfehlt — kein Bonus. Neue Lage folgt.'));
      } else {
        S.wavesCleared = S.wave;
        const bonus = 250 * S.wave; S.score += bonus;
        ctx.showMsg(poster(L(`Wave ${S.wave} cleared`, `Welle ${S.wave} geschafft`), L(`Bonus +${bonus} · next wave in ${BREATHER} s`, `Bonus +${bonus} · nächste Welle in ${BREATHER} s`)), 4);
        sayRadio(L(`ALPENSCHILD: Airspace ${S.region} clear. Well done, Edelweiss 1 — short breather.`, `ALPENSCHILD: Luftraum ${S.region} frei. Gut gemacht, Edelweiss 1 — kurze Atempause.`));
      }
      saveBest();
      if (S.nightForced) { endNight(8); sayRadio(L('ALPENSCHILD: Night mission over — it\'s getting light again.', 'ALPENSCHILD: Nachteinsatz beendet — es wird wieder hell.')); }
      if (P.alive) sayRadio(L('ALPENSCHILD: Rearming available at Innsbruck — land and come to a stop.', 'ALPENSCHILD: Aufmunitionieren in Innsbruck möglich — landen und anhalten.'));
    }
  } else if (S.phase === 'clear') {
    if (S.t > BREATHER) startWave(S.wave + 1);
  }
}
const storedBest = () => +save.get('records.combatBest', 0) || 0;
function saveBest() {
  S.best = Math.max(S.best, storedBest());   // (another tab or an imported save may hold a better one)
  if (S.score > S.best) { S.best = S.score; save.set('records.combatBest', S.best); }
}

// =====================================================================================================================
// Kill cam (ctx.timeScale slow motion; camera on the explosion)
// =====================================================================================================================
const cam = { on: false, t: 0, u: null, pos: new V3(), look: new V3(), off: new V3(), real: 0 };
function startKillCam(u) {
  const P = ctx.plane;
  if (!S.killcam || cam.on || !P.alive || P.danger || S.over) return;
  if (P.pos.y - ctx.world.heightAt(P.pos.x, P.pos.z) < KILLCAM_AGL) return;
  cam.on = true; cam.t = 0; cam.u = u; cam.real = performance.now();
  const ks = u.kind === 'bomber' ? 2 : 1;
  cam.off.copy(P.pos).sub(u.pos).normalize().multiplyScalar(110 * ks);
  _a.crossVectors(cam.off, UP).normalize().multiplyScalar(55 * ks); cam.off.add(_a); cam.off.y += 35 * ks;
  cam.pos.copy(u.pos).add(cam.off); cam.look.copy(u.pos);
  ctx.timeScale = KILLCAM_SCALE;
}
function updateKillCam() {
  if (!cam.on) return;
  const now = performance.now(), rdt = Math.min(0.1, (now - cam.real) / 1000); cam.real = now; cam.t += rdt;
  const P = ctx.plane, u = cam.u, w = ctx.world;
  const abort = !P.alive || P.danger || P.pos.y - w.heightAt(P.pos.x, P.pos.z) < KILLCAM_AGL || ctx.game.paused;
  if (cam.t >= KILLCAM_T || abort) { cam.on = false; ctx.timeScale = 1; return; }
  ctx.timeScale = cam.t > KILLCAM_T - 0.25 ? KILLCAM_SCALE + (1 - KILLCAM_SCALE) * (cam.t - (KILLCAM_T - 0.25)) / 0.25 : KILLCAM_SCALE;
  _a.copy(u.pos).addScaledVector(cam.off, 1 + 0.35 * cam.t);
  _a.y = Math.max(_a.y, w.heightAt(_a.x, _a.z) + 15);
  cam.pos.lerp(_a, 1 - Math.exp(-rdt * 5)); cam.look.lerp(u.pos, 1 - Math.exp(-rdt * 10));
  const c = ctx.camera; c.position.copy(cam.pos); c.lookAt(cam.look); c.updateMatrixWorld();
}
function stopKillCam() { cam.on = false; ctx.timeScale = 1; }

// =====================================================================================================================
// HUD, minimap, debrief
// =====================================================================================================================
let HS = null;
const SCR = { x: 0, y: 0, behind: false };
const _sv = new V3();
function proj(p, w, h) {
  const c = ctx.camera; _sv.copy(p).applyMatrix4(c.matrixWorldInverse); SCR.behind = _sv.z > 0;
  _sv.applyMatrix4(c.projectionMatrix); SCR.x = (_sv.x + 1) / 2 * w; SCR.y = (1 - _sv.y) / 2 * h; return SCR;
}
function txt(hx, s, x, y, col) { hx.lineWidth = 3; hx.strokeStyle = HS.halo; hx.strokeText(s, x, y); hx.fillStyle = col; hx.fillText(s, x, y); }
function drawHud(hx, w, h) {
  const g = ctx.game;
  if (g.mode !== 'combat' || g.paused) return;
  HS = ctx.hudStyle || { amber: '#FFD891', amberDim: 'rgba(255,216,145,0.5)', red: '#FF5A48', halo: 'rgba(24,12,4,0.55)', cream: '#E6DCC4', font: 'sans-serif' };
  const P = ctx.plane;
  // kill cam: letterbox
  if (cam.on) {
    const k = Math.min(1, cam.t / 0.15) * Math.min(1, (KILLCAM_T - cam.t) / 0.15);
    hx.fillStyle = `rgba(7,12,23,${0.85 * k})`; hx.fillRect(0, 0, w, h * 0.09); hx.fillRect(0, h * 0.91, w, h * 0.09);
    hx.font = `900 18px ${HS.font}`; hx.textAlign = 'left'; hx.textBaseline = 'middle';
    txt(hx, 'KILL CAM', 22, h * 0.045, HS.red);
  }
  // kill feed (top right)
  hx.textAlign = 'right'; hx.textBaseline = 'alphabetic';
  let y = 34;
  for (let i = feed.length - 1; i >= 0; i--) {
    const e = feed[i]; if (e.t > 6) continue;
    hx.globalAlpha = clamp((6 - e.t) / 1.2, 0, 1) * clamp(e.t / 0.12, 0, 1);
    hx.font = `${i === feed.length - 1 ? 800 : 700} 16px ${HS.font}`;
    txt(hx, e.text, w - 20, y, HS.amber); y += 21;
  }
  hx.globalAlpha = 1;
  // combo timer
  if (S.combo > 1 && S.comboT > 0) {
    hx.font = `900 20px ${HS.font}`; txt(hx, `COMBO ×${S.combo}`, w - 20, y + 6, HS.red);
    hx.fillStyle = HS.red; hx.fillRect(w - 20 - 90 * S.comboT / COMBO_T, y + 12, 90 * S.comboT / COMBO_T, 3);
    y += 30;
  }
  if (!S.over && !cam.on) drawObjectives(hx, w, Math.max(y + 10, h * 0.2));
  // hit marker at the gun cross
  if (S.marker > 0 && P.alive && !cam.on) {
    const s = proj(_a.copy(P.pos).addScaledVector(P.fwd, 700), w, h);
    if (!s.behind) {
      const r0 = S.markerKill ? 9 : 7, r1 = S.markerKill ? 20 : 15;
      hx.beginPath();
      for (const [sx, sy] of DIAG) { hx.moveTo(s.x + sx * r0, s.y + sy * r0); hx.lineTo(s.x + sx * r1, s.y + sy * r1); }
      hx.lineCap = 'round'; hx.lineWidth = 5; hx.strokeStyle = HS.halo; hx.stroke();
      hx.lineWidth = 2.4; hx.strokeStyle = S.markerKill ? HS.red : HS.cream; hx.stroke();
    }
  }
  // radio line (bottom centre)
  if (radioCur && radioT > 0) {
    hx.globalAlpha = clamp(radioT / 0.5, 0, 1);
    hx.textAlign = 'center'; hx.font = `italic 400 18px "Instrument Serif", Georgia, serif`;
    const s = `» ${radioCur}`, H = ctx.hudLayout;   // above the instrument cluster where the line would run into it
    txt(hx, s, w / 2, H && H.statsR > w / 2 - hx.measureText(s).width / 2 - 8 ? H.statsT - 16 : h - 112, HS.cream);
    hx.globalAlpha = 1;
  }
  // own missile warning text for the fallback missiles (threats.js draws its own when it handles combat)
  if (fallbackMissileOnPlayer() && P.alive) {
    hx.textAlign = 'center'; hx.font = `900 22px ${HS.font}`;
    if (Math.floor(S.simT * 4) % 2) txt(hx, 'MISSILE — BEAM / TERRAIN', w / 2, h * 0.62, HS.red);
  }
}
// ---- persistent mission panel (right side): what is left in this wave, where it is and how to kill it, so a missed
// banner / radio line never leaves the player guessing
const COMPASS = de ? ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'] : ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function whereIs(list) {   // distance + compass direction from the jet to the nearest unit of the list
  const P = ctx.plane; let best = null, bd = Infinity;
  for (const u of list) { const d = Math.hypot(u.pos.x - P.pos.x, u.pos.z - P.pos.z); if (d < bd) { bd = d; best = u; } }
  if (!best) return '';
  const a = (Math.atan2(best.pos.x - P.pos.x, -(best.pos.z - P.pos.z)) / DEG + 360) % 360;
  return bd < 1500 ? L('close by', 'in der Nähe') : `${(bd / 1000).toFixed(bd < 10000 ? 1 : 0).replace('.', de ? ',' : '.')} km ${COMPASS[Math.round(a / 45) % 8]}`;
}
function whereVis(list) {   // like whereIs, but night-hidden units do not give their position away
  const vis = list.filter(u => !u.hidden);
  if (!vis.length) return HIDDEN_HINT;
  return whereIs(vis) + (vis.length < list.length ? L(` · ${list.length - vis.length} hidden (2: illumination flare)`, ` · ${list.length - vis.length} versteckt (2: Leuchtfallschirm)`) : '');
}
const mmss = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
function objectives() {
  const live = units.filter(u => u.active && u.alive && u.wave === S.wave && !u.inTunnel && !(u.kind === 'heli' && u.falling));
  const of = f => live.filter(f), rows = [];
  const boss = of(u => u.boss);
  if (boss.length) {
    const radar = boss.filter(u => u.kind === 'radar').length, sam = boss.filter(u => u.kind === 'sam').length, aa = boss.filter(u => u.kind === 'aa').length;
    const parts = [radar && 'Radar', sam && `${sam} SAM`, aa && `${aa} Flak`].filter(Boolean).join(' · ');
    rows.push([L(`Destroy site ${S.region}`, `Stellung ${S.region} zerstören`), `${parts} · ${whereVis(boss)}`, radar ? L('Radar first (it guides the SAMs) · Bomb V, Missile X', 'Radar zuerst (führt die SAMs) · Bombe V, Rakete X') : L('Bomb V, Missile X, Cannon', 'Bombe V, Rakete X, Kanone')]);
  }
  const tr = of(u => u.train);
  if (tr.length && train) {
    const lo = train.loco?.alive, left = trainLeft(train);
    const eta = lo ? (train.v > 1 ? ` · Tunnel ${(left / 1000).toFixed(1).replace('.', de ? ',' : '.')} km · ${mmss(left / train.v)}` : L(' · pulling away', ' · fährt an')) : L(' · stopped', ' · gestoppt');
    rows.push([lo ? L(`Stop the armoured train: ${tr.length} cars`, `Panzerzug stoppen: ${tr.length} Wagen`) : L(`Destroy the stranded train: ${tr.length} cars`, `Liegengebliebenen Zug zerstören: ${tr.length} Wagen`), whereVis(tr) + eta,
      lo ? L('Loco first (stops the train) · flak cars, SAM cars (radar car guides them)', 'Lok zuerst (stoppt den Zug) · Flakwagen, SAM-Wagen (Radarwagen führt)') : L('Bomb V, Missile X, Cannon · watch the flak cars', 'Bombe V, Rakete X, Kanone · Achtung Flakwagen')]);
  }
  const bo = of(u => u.kind === 'bomber');
  if (bo.length) rows.push([L(`Intercept ${bo.length === 1 ? 'bomber' : bo.length + ' bombers'} → ${bo[0].leg?.site || ''}`, `${bo.length === 1 ? 'Bomber' : bo.length + ' Bomber'} abfangen → ${bo[0].leg?.site || ''}`), whereIs(bo), L('Turrets on top + tail (~1.5 km) · attack from the front / below · ~3 missiles', 'Abwehrstände oben + Heck (~1,5 km) · von vorn / unten angreifen · ~3 Raketen')]);
  const ac = of(u => u.kind === 'ace'), na = ac.length + (S.aceQueue || 0);
  if (na) rows.push([L(`Shoot down ${na === 1 ? 'ace' : na + ' aces'} (red nose)`, `${na === 1 ? 'Ass' : na + ' Asse'} (rote Nase) abschießen`), ac.length ? whereIs(ac) + (ac.some(u => u.escort && u.ai === AI_CAP) ? L(' · escort', ' · Begleitschutz') : '') : L('coming from the north', 'kommen aus Nord'), L('sticks to your tail · Cobra (K) / brake hard → he overshoots', 'klebt am Heck · Cobra (K) / hart bremsen → er schießt vorbei')]);
  const ft = of(u => u.kind === 'fighter'), nf = ft.length + Math.max(0, (S.fighterQueue || 0) - (S.aceQueue || 0));
  if (nf) rows.push([L(`Shoot down ${nf === 1 ? 'bandit' : nf + ' bandits'}`, `${nf === 1 ? 'Bandit' : nf + ' Banditen'} abschießen`), ft.length ? whereIs(ft) : L('coming from the north', 'kommen aus Nord'), L('Tab: select target · X: missile · Space: cannon', 'Tab: Ziel wählen · X: Rakete · Leer: Kanone')]);
  const he = of(u => u.kind === 'heli');
  if (he.length) rows.push([L(`${he.length === 1 ? 'Helicopter' : he.length + ' helicopters'} in the ${he[0].route?.name || 'valley'}`, `${he.length === 1 ? 'Hubschrauber' : he.length + ' Hubschrauber'} im ${he[0].route?.name || 'Tal'}`), whereVis(he), L('fly low along the slopes · cannon or missile', 'fliegen tief an den Hängen · Kanone oder Rakete')]);
  const cv = of(u => !u.boss && !u.train && (u.kind === 'vehicle' || u.kind === 'aa'));
  if (cv.length) rows.push([L(`Convoy in the ${cv[0].route?.name || 'valley'}: ${cv.length} vehicles`, `Konvoi im ${cv[0].route?.name || 'Tal'}: ${cv.length} Fahrzeuge`), whereVis(cv), L('Low-level attack: Bomb V or cannon · watch the flak', 'Tiefangriff: Bombe V oder Kanone · Achtung Flak')]);
  return rows;
}
// word wrap for the mission box (the texts repeat every frame: remembered)
const wraps = new Map();
function wrap(hx, s, max) {
  const k = hx.font + '|' + (max | 0) + '|' + s; let out = wraps.get(k); if (out) return out;
  out = []; let l = '';
  for (const word of s.split(' ')) { const t = l ? l + ' ' + word : word; if (l && hx.measureText(t).width > max) { out.push(l); l = word; } else l = t; }
  if (l) out.push(l);
  if (wraps.size > 60) wraps.clear();
  wraps.set(k, out); return out;
}
function drawObjectives(hx, w, y0) {
  const x1 = w - 20;
  let head, rows = [];
  if (S.phase === 'wait') { head = L('MISSION · TAKE OFF', 'AUFTRAG · STARTEN'); rows = [[L('Take off from runway 08', 'Abheben von Piste 08'), '', L('Full throttle (Shift) · rotate with S from ~280 km/h · the enemy arrives once airborne', 'Vollgas (Shift) · ab ~280 km/h mit S ziehen · Feind kommt im Flug')]]; }
  else if (S.phase === 'brief') head = L(`WAVE ${S.wave + 1} · STAND BY`, `WELLE ${S.wave + 1} · GLEICH`);
  else if (S.phase === 'clear') { head = L(`WAVE ${S.wave} CLEARED`, `WELLE ${S.wave} GESCHAFFT`); rows = [[L(`Next wave in ${Math.max(0, Math.ceil(BREATHER - S.t))} s`, `Nächste Welle in ${Math.max(0, Math.ceil(BREATHER - S.t))} s`), '', L('Repair / rearm: stop on the runway', 'Reparieren / aufmunitionieren: auf der Piste anhalten')]]; }
  else if (S.phase === 'fight') { head = L(`MISSION · WAVE ${S.wave} · ${waveLeft()} HOSTILES`, `AUFTRAG · WELLE ${S.wave} · ${waveLeft()} FEINDE`); rows = objectives(); }
  else return;
  // lines + size of the box for a text width of at most `max`; the first `hints` rows show their hint
  const F1 = `800 15px ${HS.font}`, F2 = `700 13px ${HS.font}`, F3 = `600 13px ${HS.font}`;
  const layout = (max, hints) => {
    const o = { wd: 0, hgt: 28, rows: [] }, fit = l => { for (const s of l) o.wd = Math.max(o.wd, hx.measureText(s).width); return l; };
    hx.font = `900 13px ${HS.font}`; o.wd = hx.measureText(head).width - 14;
    rows.forEach((r, i) => {
      hx.font = F1; const a = fit(wrap(hx, '▸ ' + r[0], max)); hx.font = F2; const b = r[1] ? fit(wrap(hx, r[1], max)) : [];
      hx.font = F3; const c = i < hints ? fit(wrap(hx, r[2], max)) : [];
      o.hgt += 6 + a.length * 17 + (b.length + c.length) * 17; o.rows.push([a, b, c]);
    });
    o.wd = Math.ceil(o.wd) + 40; return o;
  };
  // as wide as the text needs; a box that reaches down to the altitude tape stays right of its captions, one that would reach the radar
  // warning dial drops the hints of the later rows
  const H = ctx.hudLayout, rw = ctx.threats?.rwrRect, yMax = rw?.r > 0 ? rw.y - rw.r - 16 : 1e9;
  let max = w * 0.42 - 40, box = layout(max, 9);
  if (H?.altR && y0 + box.hgt > H.altT && x1 - box.wd < H.altR + 6) box = layout(max = Math.max(150, x1 - H.altR - 46), 9);
  for (let n = rows.length - 1; n > 0 && y0 + box.hgt > yMax; n--) box = layout(max, n);
  const { wd, hgt } = box;
  hx.fillStyle = 'rgba(7,12,23,0.7)'; hx.fillRect(x1 - wd, y0, wd + 8, hgt);
  hx.fillStyle = HS.red; hx.fillRect(x1 - wd, y0, 3, hgt);
  hx.textAlign = 'left'; hx.textBaseline = 'alphabetic';
  const x = x1 - wd + 14; let y = y0 + 20;
  hx.font = `900 13px ${HS.font}`; txt(hx, head, x, y, HS.red); y += 22;
  for (const [title, where, how] of box.rows) {
    hx.font = F1; title.forEach((s, i) => { txt(hx, s, i ? x + 14 : x, y, HS.cream); y += 17; });
    hx.font = F2; for (const s of where) { txt(hx, s, x + 14, y, HS.amber); y += 17; }
    hx.font = F3; for (const s of how) { txt(hx, s, x + 14, y, HS.cream); y += 17; }
    y += 6;
  }
}
const DIAG = [[-0.707, -0.707], [0.707, -0.707], [-0.707, 0.707], [0.707, 0.707]];
function drawMini(mx, toMini) {
  if (ctx.game.mode !== 'combat') return;
  const red = ctx.hudStyle?.red || '#FF5A48', night = ctx.hudStyle?.night || '#0C1527', cream = ctx.hudStyle?.cream || '#E6DCC4';
  if (train && !train.escaped && train.cars.some(u => u.active && u.alive)) {   // train track ahead + tunnel portal
    const r = routes.train, s0 = Math.max(0, train.s); mx.beginPath();
    for (let s = s0; s <= r.L; s += 150) { routeAt(r, s, _sv); const [x, y] = toMini(_sv); if (s === s0) mx.moveTo(x, y); else mx.lineTo(x, y); }
    mx.lineWidth = 1.5; mx.strokeStyle = red; mx.setLineDash([3, 3]); mx.stroke(); mx.setLineDash([]);
    routeAt(r, r.L, _sv); const [tx, ty] = toMini(_sv); mx.beginPath(); mx.arc(tx, ty, 4, Math.PI, 0); mx.stroke();
  }
  mx.lineWidth = 1.2; mx.strokeStyle = night;
  for (const u of units) {
    if (!u.active || !u.alive) continue;
    if ((u.kind === 'heli' && u.masked) || u.hidden || u.inTunnel) continue;
    const [x, y] = toMini(u.pos);
    mx.fillStyle = red;
    if (JET(u.kind)) {
      mx.save(); mx.translate(x, y); mx.rotate(Math.atan2(u.vel.x, -u.vel.z));
      mx.beginPath(); mx.moveTo(0, -6); mx.lineTo(5, 5); mx.lineTo(-5, 5); mx.closePath(); mx.fill();
      if (u.kind === 'ace') { mx.lineWidth = 2; mx.strokeStyle = cream; mx.stroke(); mx.lineWidth = 1.2; mx.strokeStyle = night; } else mx.stroke();
      mx.restore();
    } else if (u.kind === 'bomber') {   // big cross-shaped symbol (wing + fuselage)
      mx.save(); mx.translate(x, y); mx.rotate(Math.atan2(u.vel.x, -u.vel.z));
      mx.fillRect(-7, -2, 14, 3.5); mx.strokeRect(-7, -2, 14, 3.5); mx.fillRect(-1.6, -6, 3.2, 12); mx.strokeRect(-1.6, -6, 3.2, 12); mx.restore();
    } else if (u.train) { mx.fillRect(x - 3, y - 1.8, 6, 3.6); mx.strokeRect(x - 3, y - 1.8, 6, 3.6); }
    else if (u.kind === 'heli') { mx.beginPath(); mx.arc(x, y, 3.5, 0, 7); mx.fill(); mx.stroke(); }
    else { mx.fillRect(x - 2.5, y - 2.5, 5, 5); mx.strokeRect(x - 2.5, y - 2.5, 5, 5); }
  }
}
function buildOverlay() {
  overlay = document.createElement('div');
  overlay.id = 'combatDebrief';
  overlay.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%) rotate(-.4deg);display:none;z-index:20;pointer-events:none;' +
    'min-width:440px;max-width:92vw;padding:0 0 18px;color:var(--cream,#E6DCC4);background:linear-gradient(180deg,#1C2842,#131D33);' +
    'box-shadow:inset 0 0 0 1px rgba(201,164,92,.5),0 18px 40px rgba(0,0,0,.55);border-radius:3px;font-family:var(--disp,"Big Shoulders Display",sans-serif)';
  document.body.appendChild(overlay);
  overlay.addEventListener('click', e => { if (e.target.closest('[data-restart]')) ctx.restartGame?.(); });   // (main.js quick restart)
}
function showDebrief() {
  const k = S.kills, rows = [['Bandits', k.fighter], [L('Aces', 'Asse'), k.ace], [L('Bombers', 'Bomber'), k.bomber], [L('Helicopters', 'Hubschrauber'), k.heli], [L('Vehicles', 'Fahrzeuge'), k.vehicle + k.train], ['Flak', k.aa], ['SAM', k.sam], ['Radar', k.radar], [L('Falke 2', 'Rotte'), S.wingKills]];
  const loc = de ? 'de-AT' : 'en-GB';
  const gunAcc = S.gunRounds > 0 ? Math.round(100 * S.gunHits / S.gunRounds) : 0, mslAcc = S.mslFired > 0 ? Math.round(100 * Math.min(S.mslHits, S.mslFired) / S.mslFired) : 0;
  const best = S.score >= S.best && S.score > 0;
  const cell = (l, v) => `<div style="padding:4px 14px;border-left:1px solid rgba(201,164,92,.25)"><div style="font:700 10px/1.4 var(--disp);letter-spacing:.24em;color:var(--brass,#C9A45C);text-transform:uppercase">${l}</div><div style="font:800 26px/1 var(--disp)">${v}</div></div>`;
  // the combat rows of the card: logbook.js shows them as a section of its Nachbesprechung card (modeEnd payload `section`);
  // this module's own overlay is only the fallback without logbook.js
  S.debriefHtml = `<div style="display:grid;grid-template-columns:repeat(3,auto);margin:12px 8px 6px">${cell(L('Score', 'Punkte'), S.score.toLocaleString(loc))}${cell(L('Best', 'Bestwert'), (best ? '★ ' : '') + S.best.toLocaleString(loc))}${cell(L('Waves', 'Wellen'), S.wavesCleared)}</div>` +
    `<div style="display:grid;grid-template-columns:repeat(5,auto);margin:6px 8px">${rows.map(([l, v]) => cell(l, v)).join('')}</div>` +
    `<div style="display:grid;grid-template-columns:repeat(3,auto);margin:6px 8px">${cell(L('Cannon', 'Kanone'), gunAcc + ' %')}${cell(L('Missiles', 'Raketen'), mslAcc + ' %')}${cell(L('Time', 'Zeit'), ctx.fmt ? ctx.fmt(ctx.game.t) : Math.round(ctx.game.t) + ' s')}</div>`;
  overlay.innerHTML =
    `<div style="display:flex;justify-content:space-between;background:#C8102E;color:var(--cream,#E6DCC4);padding:6px 18px 5px;font:700 12px/1.2 var(--disp);letter-spacing:.3em;text-transform:uppercase"><span>${L('Debrief', 'Nachbesprechung')}</span><span>${L('Exercise Alpenschild', 'Übung Alpenschild')}</span></div>` +
    `<div style="padding:14px 22px 4px"><div style="font:900 52px/.92 var(--disp);text-transform:uppercase;letter-spacing:.02em">${L('Mission over', 'Einsatz beendet')}</div>` +
    `<div style="font:italic 400 19px var(--serif,serif);color:var(--amber,#FFC86B);margin-top:6px">${L('Three jets lost — QRA returning to Innsbruck.', 'Drei Maschinen verloren — Alarmrotte zurück nach Innsbruck.')}</div></div>` +
    `<div style="display:grid;grid-template-columns:repeat(3,auto);margin:12px 8px 6px">${cell(L('Score', 'Punkte'), S.score.toLocaleString(loc))}${cell(L('Best', 'Bestwert'), (best ? '★ ' : '') + S.best.toLocaleString(loc))}${cell(L('Waves', 'Wellen'), S.wavesCleared)}</div>` +
    `<div style="display:grid;grid-template-columns:repeat(5,auto);margin:6px 8px">${rows.map(([l, v]) => cell(l, v)).join('')}</div>` +
    `<div style="display:grid;grid-template-columns:repeat(3,auto);margin:6px 8px">${cell(L('Cannon', 'Kanone'), gunAcc + ' %')}${cell(L('Missiles', 'Raketen'), mslAcc + ' %')}${cell(L('Time', 'Zeit'), ctx.fmt ? ctx.fmt(ctx.game.t) : Math.round(ctx.game.t) + ' s')}</div>` +
    `<div style="margin:12px 22px 0;font:700 13px var(--disp);letter-spacing:.24em;text-transform:uppercase;color:var(--muted,#A8987A)"><span style="border:1.5px solid currentColor;padding:2px 7px;border-radius:2px;color:var(--cream,#E6DCC4)">Esc</span> &nbsp;${L('Menu', 'Menü')}` +
    ` &nbsp; <button data-restart style="all:unset;cursor:pointer;pointer-events:auto;margin-left:14px;padding:4px 12px 3px;border-radius:2px;background:var(--brass,#C9A45C);color:var(--char,#1A2236)">↻ ${L('Restart', 'Neu starten')} <span style="border:1.5px solid currentColor;padding:0 5px;border-radius:2px">9</span></button></div>`;
}

// =====================================================================================================================
// Reset / init / update
// =====================================================================================================================
function resetAll(mode) {
  stopKillCam();
  for (const u of units) { u.boss = false; u.convoy = null; deactivate(u); }
  train = null; endNight(0);
  for (let i = ctx.targets.length - 1; i >= 0; i--) if (ctx.targets[i].combat) ctx.targets.splice(i, 1);
  convoys.length = 0; feed.length = 0; radio.length = 0; radioCur = ''; radioT = 0;
  for (const t of tracers) { t.on = false; t.m.visible = false; }
  for (const r of rockets) { r.on = false; r.m.visible = r.sp.visible = false; }
  for (const f of flares) { f.on = false; f.sp.visible = false; }
  for (const m of emsl) endMissile(m);
  if (decor) decor.visible = false;
  Object.assign(S, { wave: 0, phase: mode === 'combat' ? 'wait' : 'idle', t: 0, region: '', score: 0, losses: 0, over: false, overT: 0,
    combo: 0, comboT: 0, lastKill: -1e9, sinceSpawn: 0, prevAlive: true, wavesCleared: 0, fighterQueue: 0, aceQueue: 0, bossAlive: false, lastSam: -1e9,
    wingKills: 0, escaped: 0, waveFailed: false, spec: null,
    gunRounds: 0, gunHits: 0, mslFired: 0, mslHits: 0, bmbDropped: 0, bmbHits: 0, marker: 0, intensity: 0, rearmed: true, health: 100 });
  for (const k in S.kills) S.kills[k] = 0;
  S.best = storedBest();
  S.unitN = { fighter: 0, ace: 0, bomber: 0, heli: 0, vehicle: 0, aa: 0, sam: 0, radar: 0, train: 0 };
  mslPrev.fill(0); bmbPrev.fill(0);
  if (overlay) overlay.style.display = 'none';
  ctx.combatIntensity = 0;
  if (mode === 'combat') sayRadio(L('ALPENSCHILD: QRA, hostiles inbound — Edelweiss 1, cleared for take-off runway 08.', 'ALPENSCHILD: Alarmrotte, Feindkräfte im Anflug — Edelweiss 1, frei zum Start Piste 08.'));
}
const mslPrev = new Uint8Array(32), bmbPrev = new Uint8Array(32);
function trackShots(dt) {   // accuracy statistics: rounds fired (Space held, 0.06 s per round), missiles / bombs released
  const P = ctx.plane;
  if (P.alive && !P.onGround && ctx.input.key('Space')) S.gunRounds += dt / 0.06;
  const ms = ctx.missiles?.missiles || [];
  for (let i = 0; i < ms.length && i < 32; i++) { const a = ms[i].alive ? 1 : 0; if (a && !mslPrev[i]) S.mslFired++; mslPrev[i] = a; }
  const bs = ctx.bombs?.bombs || [];
  for (let i = 0; i < bs.length && i < 32; i++) { const a = bs[i].alive ? 1 : 0; if (a && !bmbPrev[i]) S.bmbDropped++; bmbPrev[i] = a; }
}
// Innsbruck runway, stopped: refill through the modules' hooks (if present) + full health. With fuel.js its ground service
// (refuel + rearm + repair, every mode) does this; combat only resets its own health copy on the 'refuel' event (init).
function rearm() {
  if (ctx.fuel) return;
  const P = ctx.plane, R = ctx.world.RUNWAY;
  if (!P.onGround) { if (P.airT > 5) S.rearmed = false; return; }
  if (S.rearmed || !P.alive || (P.gSpeed ?? P.speed) > 5 || runwayDist(P.pos) > 250) return;
  void R;
  S.rearmed = true;
  ctx.player?.reset?.(); S.health = 100;
  ctx.missiles?.refill?.(); ctx.bombs?.refill?.(); ctx.threats?.refill?.();
  ctx.showMsg(poster(L('Rearmed · Repaired', 'Aufmunitioniert · Repariert'), L('Missiles, bombs, flares and airframe OK', 'Raketen, Bomben, Täuschkörper und Zelle in Ordnung')), 3);
  ctx.audio.tone(600, 900, 0.2, 0.06, 'square');
}
function intensity(dt) {
  let missiles = 0;
  for (const m of emsl) if (m.on && m.guided) missiles++;
  for (const m of ctx.threats?.missiles || []) if (m.alive && m.guided) missiles++;
  const raw = clamp(nEngaged * 0.22 + nFiring * 0.15 + missiles * 0.4 + (S.hurtT > 0 ? 0.25 : 0) + (S.phase === 'fight' ? 0.1 : 0), 0, 1);
  S.intensity += (raw - S.intensity) * (1 - Math.exp(-dt * (raw > S.intensity ? 3 : 0.5)));
  ctx.combatIntensity = S.intensity;
  if (S.hurtT > 0) S.hurtT -= dt;
}
function sim(dt) {
  const P = ctx.plane, D = diff();
  S.simT += dt;
  // player state shared by all AI: alive in the air, outside the grace period; smoothed turn rate of its velocity (rad/s)
  if (P.alive && P.vel.lengthSq() > 100) {
    _a.copy(P.vel).normalize();
    if (pdOk) pOmega += (Math.acos(clamp(_a.dot(_pd), -1, 1)) / dt - pOmega) * (1 - Math.exp(-dt / 0.3));
    _pd.copy(_a); pdOk = true;
  } else pdOk = false;
  // smoothed player acceleration (aces lead with the player's turn) + its deceleration along the flight path (overshoot cue)
  if (P.alive && pvOk && dt > 0) {
    _a.copy(P.vel).sub(_pv).divideScalar(dt); if (_a.lengthSq() > 1e4) _a.setLength(100);
    pAcc.lerp(_a, 1 - Math.exp(-dt / 0.25));
    const v = P.vel.length(); pDecel = v > 1 ? -pAcc.dot(P.vel) / v : 0;
  } else { pAcc.set(0, 0, 0); pDecel = 0; }
  _pv.copy(P.vel); pvOk = P.alive;
  if (P.alive) S.sinceSpawn += dt;
  pOk = P.alive && !P.onGround && S.sinceSpawn > GRACE && !S.over;
  nEngaged = 0; nFiring = 0;
  if (!S.over) director(dt);
  for (const k of ['fighter', 'ace']) for (const u of pool[k]) if (u.active) fighterStep(u, dt);
  for (const u of pool.bomber) if (u.active) bomberStep(u, dt);
  for (const u of pool.heli) if (u.active) heliStep(u, dt);
  for (const c of convoys) convoyStep(c, dt);
  if (train) trainStep(train, dt);
  for (const k of ['aa', 'sam', 'radar']) for (const u of pool[k]) if (u.active && !u.convoy) groundStep(u, dt);
  craterCheck();
  updateTracers(dt); updateRockets(dt); updateFlares(dt); updateEnemyMissiles(dt);
  void D;
}
export async function init() {
  root = new THREE.Group(); root.name = 'combat'; ctx.scene.add(root);
  buildAssets(); buildRoutes(); buildDecor();
  for (let i = 0; i < 3; i++) makeUnit('fighter');
  for (let i = 0; i < 3; i++) makeUnit('ace');
  for (let i = 0; i < 3; i++) makeUnit('bomber');
  for (const role of TRAIN_CARS) { if (role === 'aa' || role === 'sam') makeUnit(role, 'car'); else makeUnit('train', role); }
  for (let i = 0; i < 6; i++) makeUnit('heli');
  for (let i = 0; i < 10; i++) makeUnit('vehicle');
  for (let i = 0; i < 4; i++) makeUnit('aa');
  for (let i = 0; i < 3; i++) makeUnit('sam');
  makeUnit('radar');
  const trGeo = new THREE.BoxGeometry(0.4, 0.4, 18);
  for (let i = 0; i < 160; i++) { const m = new THREE.Mesh(trGeo, M.tracer); m.visible = false; m.frustumCulled = false; root.add(m); tracers.push({ m, v: new V3(), hp: new V3(), on: false, age: 0, tof: 0, life: 0, hit: false, dmg: 0, src: '' }); }
  const rkGeo = merge([cylZ(0.07, 0.07, 1.6, 6, 0, 0, 0), new THREE.ConeGeometry(0.07, 0.3, 6).rotateX(-Math.PI / 2).translate(0, 0, -0.95)]);
  for (let i = 0; i < 18; i++) {
    const m = new THREE.Mesh(rkGeo, M.dark); m.visible = false; root.add(m);
    const sp = new THREE.Sprite(M.rocketGlow); sp.visible = false; root.add(sp);
    rockets.push({ m, sp, pos: m.position, vel: new V3(), on: false, t: 0, lastEmit: new V3(), minD: 0 });
  }
  for (let i = 0; i < 24; i++) { const sp = new THREE.Sprite(M.flare); sp.visible = false; root.add(sp); flares.push({ sp, pos: new V3(), vel: new V3(), on: false, t: 0 }); }
  const msGeo = merge([cylZ(0.18, 0.18, 3.6, 8, 0, 0, 0), new THREE.ConeGeometry(0.18, 0.6, 8).rotateX(-Math.PI / 2).translate(0, 0, -2.1)]);
  for (let i = 0; i < 3; i++) {
    const mesh = new THREE.Mesh(msGeo, M.white); mesh.visible = false; root.add(mesh);
    const sp = new THREE.Sprite(M.rocketGlow); sp.visible = false; root.add(sp);
    const m = { mesh, sp, pos: new V3(), vel: new V3(), on: false, t: 0, guided: false, lostT: 0, checkT: 0, lastEmit: new V3(), id: 'combat_msl' + i };
    m.rwr = { pos: m.pos, vel: m.vel, kind: 'missile', state: 'launch' };
    emsl.push(m);
  }
  // searchlight beams: pooled, built hidden (precompiled by main.js); one material each for its own intensity
  for (let i = 0; i < 8; i++) {
    const m = new THREE.Mesh(G.beam, M.beam.clone()); m.visible = false; m.frustumCulled = false; m.renderOrder = 2; root.add(m);
    const lamp = new THREE.Sprite(M.flare); lamp.visible = false; root.add(lamp);
    beams.push({ m, lamp, u: null });
  }
  try { const sky = await import('./sky.js'); setTod = typeof sky.setTimeOfDay === 'function' ? sky.setTimeOfDay : null; } catch (e) { setTod = null; }
  buildOverlay();
  S.best = storedBest(); S.killcam = save.get('settings.killcam', true) !== false;
  S.unitN = { fighter: 0, ace: 0, bomber: 0, heli: 0, vehicle: 0, aa: 0, sam: 0, radar: 0, train: 0 };
  ctx.timeScale ??= 1;
  ctx.combatIntensity = 0;
  ctx.input.onPress(code => {
    if (code !== 'KeyU') return;
    const g = ctx.game; if (g.mode !== 'combat' || g.paused) return;
    S.killcam = !S.killcam; save.set('settings.killcam', S.killcam);
    if (!S.killcam) stopKillCam();
    ctx.showMsg(L(`<span style="font-size:22px">Kill cam ${S.killcam ? 'on' : 'off'}</span>`, `<span style="font-size:22px">Kill-Cam ${S.killcam ? 'an' : 'aus'}</span>`), 1.2);
  });
  ctx.resetHooks.push(resetAll);
  ctx.on('refuel', () => { if (ctx.game.mode === 'combat') { S.health = 100; S.rearmed = true; } });   // fuel.js ground service at LOWI
  ctx.hudHooks.push(drawHud);
  ctx.miniHooks.push(drawMini);
  ctx.statHooks.push(() => {
    if (ctx.game.mode !== 'combat') return '';
    const hp = Math.round(ctx.player ? ctx.player.health : S.health ?? 100), red = ctx.hudStyle?.red || '#FF5A48';
    return `<span class="k">JETS</span>${Math.max(0, LIVES - S.losses)}/${LIVES}`;   // INTEG comes from threats.js
  });
  const prevWarn = ctx.warning;
  ctx.warning = () => prevWarn?.() || (ctx.game.mode === 'combat' && ctx.plane.alive && fallbackMissileOnPlayer() ? 'MISSILE' : '');
  ctx.combat = {
    state: S, units, pool, routes, convoys, feed, ROUTES, BOSS_SITES, killCam: cam, tracers, rockets, emsl,
    missionText, startWave: n => { S.phase = 'fight'; startWave(n); }, setFast: n => { FAST = Math.max(1, n | 0); },
    killAll: (src = 'missile') => { for (const u of units) if (u.active && u.alive) damage(u, src, 999); },
    blastKill, addFeed,
    spawnFighter: (kind = 'fighter') => spawnFighter(S.wave || 1, null, kind),
    // live, visible enemy air units (fighter, ace, bomber, heli) as their ctx.targets entries (array reused per call) - for wingman.js
    enemyAir, waveSpec, isHidden: u => !!u.hidden, get train() { return train; }, beams,
  };
}
const _air = [];
function enemyAir() {
  _air.length = 0;
  for (const u of units) if (u.active && u.alive && AIR_KIND[u.kind] && u.inTargets) _air.push(u.target);
  return _air;
}
// unit-test hooks (node): internal functions / state
export const _test = { S, units, pool, saveBest, cam, waveSpec, startWave, damage, kill, nightHidden, nightStep, reveal, syncTarget, spawnFighter, spawnBomber,
  spawnTrain, trainStep, trainLeft, blastKill, searchlightSees, searchlightStep, fighterStep, bomberStep, enemyAir, sim, routes, get train() { return train; },
  setNightSetter: f => { setTod = f; }, resetAll, beams };
function missionText() {
  if (S.phase === 'idle') return '';
  const lives = Math.max(0, LIVES - S.losses);
  const w = S.phase === 'wait' ? L('Cleared for take-off · RWY 08', 'Start frei · RWY 08') : L(`Wave ${S.wave || 1}`, `Welle ${S.wave || 1}`), loc = de ? 'de-AT' : 'en-GB';
  return `${w} · ${S.score.toLocaleString(loc)} ${L('pts', 'Pkt')}${S.combo > 1 && S.comboT > 0 ? ` · ×${S.combo}` : ''}${lives ? ' · ' + '✈'.repeat(lives) : ''}${S.best ? ` · Best ${S.best.toLocaleString(loc)}` : ''}`;
}
export function update(dt, now) {
  void now;
  const g = ctx.game, P = ctx.plane;
  if (g.mode !== 'combat') { if (overlay && overlay.style.display !== 'none') overlay.style.display = 'none'; return; }
  overlay.style.display = S.over && !g.paused && S.overT > 2.2 && !ctx.debrief ? 'block' : 'none';   // logbook.js shows the merged card
  if (g.paused) { if (cam.on) stopKillCam(); return; }
  S.frame++;
  // losses / game over
  if (!P.alive && S.prevAlive && !S.over) {
    S.losses++; stopKillCam();
    if (S.losses >= LIVES) {
      S.over = true; S.overT = 0; g.done = true; saveBest(); showDebrief(); addFeed(L('MISSION OVER', 'EINSATZ BEENDET'));
      ctx.emit('modeEnd', { mode: 'combat', section: S.debriefHtml, result: { score: S.score, best: S.best, record: S.score >= S.best && S.score > 0, waves: S.wavesCleared, kills: { ...S.kills }, wingKills: S.wingKills } });
    }
    else sayRadio(L(`ALPENSCHILD: Edelweiss 1 lost — replacement jet, ${LIVES - S.losses} left.`, `ALPENSCHILD: Edelweiss 1 verloren — Ersatzmaschine, noch ${LIVES - S.losses}.`));
  }
  if (P.alive && !S.prevAlive) { S.sinceSpawn = 0; S.health = 100; }
  S.prevAlive = P.alive;
  if (S.over) S.overT += dt;
  for (const e of feed) e.t += dt;
  if (S.comboT > 0) S.comboT -= dt; else S.combo = 0;
  if (S.marker > 0) S.marker -= dt;
  if ((radioT -= dt) <= 0 && radio.length) { radioCur = radio.shift(); radioT = 8; ctx.audio.burst?.(0.06, 2500, 'bandpass', 0.12); }
  trackShots(dt); rearm();
  const t0 = performance.now();
  const half = dt > 0.05 ? 2 : 1;   // (below 20 fps: two half steps)
  for (let i = 0; i < FAST * half; i++) sim(dt / half);
  S.aiMs += (performance.now() - t0 - S.aiMs) * 0.05; S.aiMax = Math.max(S.aiMax * 0.999, performance.now() - t0);   // debug stat (per frame)
  intensity(dt);
  // distance culling of small ground units
  const cp = ctx.camera.position;
  for (const u of units) if (u.active && !u.inTunnel && !JET(u.kind) && u.kind !== 'bomber' && (u.alive || u.wreckT > 0 || u.falling)) u.g.visible = u.pos.distanceToSquared(cp) < 1.6e8;
  updateKillCam();
}
