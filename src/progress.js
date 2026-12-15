// Pure progression rules (no DOM, no three.js): XP per bus event, Austrian Bundesheer ranks, race medals, landing grade,
// livery unlock rules. Used by logbook.js (state in the save profile: xp, medals, unlocks) and eurofighter.js (lock texts).
// Unit tests: tests/unit/progress.test.mjs.
import { L, de } from './i18n.js';

// Bundesheer ranks in order (Chargen, Unteroffiziere, Offiziere) up to Major; one rank per XP_PER_RANK
export const RANKS = ['Rekrut', 'Gefreiter', 'Korporal', 'Zugsführer', 'Wachtmeister', 'Oberwachtmeister', 'Stabswachtmeister',
  'Oberstabswachtmeister', 'Offiziersstellvertreter', 'Vizeleutnant', 'Fähnrich', 'Leutnant', 'Oberleutnant', 'Hauptmann', 'Major'];
// RANKS are the ids (saved / compared, UNLOCKS); rankName(id) is the display name (English equivalents, German = the id)
const RANK_EN = { Rekrut: 'Recruit', Gefreiter: 'Private First Class', Korporal: 'Lance Corporal', Zugsführer: 'Corporal', Wachtmeister: 'Sergeant',
  Oberwachtmeister: 'Staff Sergeant', Stabswachtmeister: 'Sergeant First Class', Oberstabswachtmeister: 'Master Sergeant', Offiziersstellvertreter: 'Sergeant Major',
  Vizeleutnant: 'Warrant Officer', Fähnrich: 'Officer Cadet', Leutnant: 'Second Lieutenant', Oberleutnant: 'First Lieutenant', Hauptmann: 'Captain', Major: 'Major' };
export const rankName = id => (de || !id ? id : RANK_EN[id] || id);
export const XP_PER_RANK = 1000;
export const rankIndex = name => RANKS.indexOf(name);
// { i, name, next (name | null), xp, base (XP where this rank starts), need (XP of the next rank | null), frac 0..1 }
export function rankOf(xp) {
  xp = Math.max(0, Math.floor(+xp || 0));
  const i = Math.min(RANKS.length - 1, Math.floor(xp / XP_PER_RANK)), last = i === RANKS.length - 1;
  const base = i * XP_PER_RANK, need = last ? null : (i + 1) * XP_PER_RANK;
  return { i, name: RANKS[i], next: last ? null : RANKS[i + 1], xp, base, need, frac: last ? 1 : (xp - base) / XP_PER_RANK };
}

// ring race medals (s): ~46 km course, a clean run at ~1,000 km/h incl. the take-off is ~3:15
export const RACE_MEDALS = [['gold', 210], ['silver', 270], ['bronze', 360]];
export const raceMedal = t => (Number.isFinite(t) ? (RACE_MEDALS.find(([, lim]) => t <= lim)?.[0] || null) : null);
export const MEDAL_RANK = { gold: 3, silver: 2, bronze: 1 };
export const MEDAL_NAME = { gold: 'Gold', silver: L('Silver', 'Silber'), bronze: 'Bronze' };
export const betterMedal = (a, b) => ((MEDAL_RANK[b] || 0) > (MEDAL_RANK[a] || 0) ? b : a || null);

// LOWI landing grade from the touchdown: sink rate (m/s) and centreline offset (m). points 0..300
export function landingGrade(sink, offset, onRunway = true) {
  if (!onRunway) return { pts: 0, grade: '–', text: L('off the runway', 'neben der Piste') };
  const s = Math.abs(+sink || 0), o = Math.abs(+offset || 0);
  const fs = s <= 1.5 ? 1 : s <= 2.5 ? 0.75 : s <= 3.5 ? 0.5 : 0.25;
  const fo = o <= 3 ? 1 : o <= 7 ? 0.75 : o <= 14 ? 0.5 : 0.25;
  const pts = Math.round(300 * fs * fo);
  const grade = pts >= 270 ? 'A' : pts >= 160 ? 'B' : pts >= 90 ? 'C' : 'D';
  const text = { A: L('Butter-smooth on the centreline', 'Butterweich auf der Mittellinie'), B: L('Clean landing', 'Saubere Landung'), C: L('Landed – a bit hard or off-centre', 'Gelandet – etwas hart oder seitlich'), D: L('Landed – room for improvement', 'Gelandet – mit Luft nach oben') }[grade];
  return { pts, grade, text };
}

// ---- Landeprüfung (landing check ride, mode 'landing', landing.js): RWY 26 approach graded per criterion.
// LOWI: field elevation 581 m (1,907 ft); RWY 26 PAPI 3.5° (steeper than the standard 3°: terrain in the Inn valley), 3.0° on 08.
// The PAPI boxes stand PAPI_DIST m past the threshold (airport.js), the glide path is measured as the elevation angle from there.
export const LOWI_ELEV = 581, PAPI_26 = 3.5, PAPI_08 = 3.0, PAPI_DIST = 320;
export const CHECK = {
  vApp: 270,                    // km/h target approach speed on final (Typhoon ~140-150 kt at landing mass)
  // criterion: [good (score 1 at or below), bad (score 0 at or above)], weight
  gs: [0.25, 1.25, 0.22],       // RMS glide path deviation (deg) vs the PAPI angle, sampled 8 km .. 0.4 km before the PAPI
  cl: [8, 80, 0.13],            // RMS centreline offset (m) on the last 5 km (× crosswind allowance)
  spd: [10, 60, 0.13],          // mean |airspeed - vApp| (km/h) on the last 3 km
  sink: [1.5, 4, 0.2],          // sink rate at touchdown (m/s); > 4 m/s breaks the gear (flight.js FM.maxSink)
  tdz: [0, 0, 0.14],            // touchdown point (scored by tdzScore)
  tdOff: [3, 15, 0.08],         // |centreline offset| at touchdown (m) (× crosswind allowance)
  stop: [0, 0, 0.1],            // full stop on the runway
  grades: [['A', 0.88], ['B', 0.72], ['C', 0.5]],   // else D
  xp: 500,                      // XP for a perfect ride (score × xp)
};
const ramp = (v, good, bad) => (!Number.isFinite(v) ? 0 : v <= good ? 1 : v >= bad ? 0 : 1 - (v - good) / (bad - good));
// touchdown point: metres past the RWY 26 threshold. Aim point at the PAPI (320 m); the touchdown zone is the first 900 m
export function tdzScore(past) {
  if (!Number.isFinite(past) || past < 0) return 0;                 // undershoot
  if (past >= 150 && past <= 600) return 1;
  if (past < 150) return 0.6 + 0.4 * past / 150;
  if (past <= 900) return 1 - 0.4 * (past - 600) / 300;              // 0.6 at the end of the TDZ
  return Math.max(0, 0.6 - (past - 900) / 1000);                     // long landing
}
// r = { gsRms (deg), clRms (m), spdDev (km/h), sink (m/s), past (m past the threshold), tdOff (m), stopped (bool, on the runway),
//       cross (m/s crosswind at touchdown, optional), crashed (bool) }
// → { score 0..1, grade A-D, pts (XP), lines: [{ k (key), name, value (text), s (0..1) }] }
export function checkRideGrade(r = {}) {
  const C = CHECK, xw = 1 + Math.min(Math.abs(+r.cross || 0), 12) / 6;   // crosswind allowance on the centreline criteria
  const nf = (v, d = 1) => (Number.isFinite(v) ? (de ? v.toFixed(d).replace('.', ',') : v.toFixed(d)) : '–');
  const Lines = [
    { k: 'gs', name: L('Glide path (PAPI)', 'Gleitpfad (PAPI)'), value: `±${nf(r.gsRms, 2)}°`, s: ramp(r.gsRms, C.gs[0], C.gs[1]) },
    { k: 'cl', name: L('Centreline on final', 'Pistenachse im Endanflug'), value: `±${nf(r.clRms, 0)} m`, s: ramp(r.clRms, C.cl[0] * xw, C.cl[1] * xw) },
    { k: 'spd', name: L(`Approach speed (${C.vApp} km/h)`, `Anfluggeschwindigkeit (${C.vApp} km/h)`), value: `±${nf(r.spdDev, 0)} km/h`, s: ramp(r.spdDev, C.spd[0], C.spd[1]) },
    { k: 'sink', name: L('Sink rate at touchdown', 'Sinkrate beim Aufsetzen'), value: `${nf(r.sink, 1)} m/s`, s: ramp(Math.abs(r.sink), C.sink[0], C.sink[1]) },
    { k: 'tdz', name: L('Touchdown point', 'Aufsetzpunkt'), value: Number.isFinite(r.past) ? L(`${nf(r.past, 0)} m past the threshold`, `${nf(r.past, 0)} m nach der Schwelle`) : '–', s: tdzScore(r.past) },
    { k: 'tdOff', name: L('Centreline at touchdown', 'Mittellinie beim Aufsetzen'), value: `${nf(Math.abs(r.tdOff), 1)} m`, s: ramp(Math.abs(r.tdOff), C.tdOff[0] * xw, C.tdOff[1] * xw) },
    { k: 'stop', name: L('Stopped on the runway', 'Auf der Piste angehalten'), value: r.stopped ? L('yes', 'ja') : L('no', 'nein'), s: r.stopped ? 1 : 0 },
  ];
  let score = 0;
  for (const l of Lines) score += l.s * C[l.k][2];
  if (r.crashed) score = 0;
  score = Math.max(0, Math.min(1, score));
  const grade = r.crashed ? 'D' : (C.grades.find(([, lim]) => score >= lim)?.[0] || 'D');
  return { score: +score.toFixed(3), grade, pts: Math.round(score * C.xp), lines: Lines.map(l => ({ ...l, s: +l.s.toFixed(2) })) };
}
export const CHECK_TEXT = { A: L('Passed with distinction', 'Bestanden mit Auszeichnung'), B: L('Passed', 'Bestanden'), C: L('Just passed', 'Knapp bestanden'), D: L('Failed', 'Nicht bestanden') };

// XP per bus event (0 = none). Scoring follows IDEAS.md (balloon 25, drone 100 / gun 150, site 250 / +150 bomb within 10 m of
// the centre, ring 50, LOWI landing up to 300, crash -0); combat kills 100-200 by unit type; wingman kills give nothing.
export const XP = {
  balloon: 25, drone: 100, droneGun: 150, site: 250, siteBullseye: 150, ring: 50, raceFinish: 100,
  medal: { gold: 300, silver: 200, bronze: 100 },
  kill: { fighter: 150, ace: 200, bomber: 200, heli: 120, vehicle: 100, train: 150, aa: 100, sam: 150, radar: 150 },
  crash: 0, eject: 0,
};
export function xpFor(name, d = {}) {
  switch (name) {
    case 'kill':
      if (d.by === 'wingman') return 0;
      if (d.what === 'balloon') return XP.balloon;
      if (d.what === 'drone') return d.by === 'gun' ? XP.droneGun : XP.drone;
      return XP.kill[d.what] ?? (d.combat ? 100 : 0);
    case 'siteDestroyed': return d.by === 'wingman' ? 0 : XP.site + (d.bullseye ? XP.siteBullseye : 0);
    case 'ring': return XP.ring;
    case 'landed': return d.onRunway ? landingGrade(d.sink, d.offset, true).pts : 0;
    case 'modeEnd': return d.mode === 'race' ? XP.raceFinish + (XP.medal[raceMedal(d.result?.time)] || 0) : d.mode === 'landing' ? Math.max(0, Math.round(+d.result?.pts || 0)) : 0;
    case 'crash': return XP.crash;
    case 'eject': return XP.eject;
    default: return 0;
  }
}

// livery unlocks: { rank } and / or { medal: 'gold' } (ring race); any condition met unlocks. Liveries not listed are free.
export const UNLOCKS = {
  nacht: { rank: 'Gefreiter' },
  retro: { rank: 'Korporal' },
  poster: { rank: 'Wachtmeister' },
  gold: { rank: 'Hauptmann', medal: 'gold' },
};
export function unlockText(id) {
  const u = UNLOCKS[id]; if (!u) return '';
  const lim = u.medal && RACE_MEDALS.find(m => m[0] === u.medal)?.[1], mmss = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  return [u.rank && L(`Rank ${rankName(u.rank)}`, `Rang ${u.rank}`), u.medal && L(`${MEDAL_NAME[u.medal]} in the Ring race (≤ ${mmss(lim)})`, `${MEDAL_NAME[u.medal]} im Ring-Rennen (≤ ${mmss(lim)})`)].filter(Boolean).join(L(' or ', ' oder '));
}
// ids whose condition is met by { xp, raceMedal }
export function earnedUnlocks({ xp = 0, raceMedal: medal = null } = {}) {
  const ri = rankOf(xp).i, out = [];
  for (const [id, u] of Object.entries(UNLOCKS)) {
    if ((u.rank && ri >= rankIndex(u.rank)) || (u.medal && (MEDAL_RANK[medal] || 0) >= MEDAL_RANK[u.medal])) out.push(id);
  }
  return out;
}
