// Pure progression rules (no DOM, no three.js): XP per bus event, Austrian Bundesheer ranks, race medals, landing grade,
// livery unlock rules. Used by logbook.js (state in the save profile: xp, medals, unlocks) and eurofighter.js (lock texts).
// Unit tests: tests/unit/progress.test.mjs.

// Bundesheer ranks in order (Chargen, Unteroffiziere, Offiziere) up to Major; one rank per XP_PER_RANK
export const RANKS = ['Rekrut', 'Gefreiter', 'Korporal', 'Zugsführer', 'Wachtmeister', 'Oberwachtmeister', 'Stabswachtmeister',
  'Oberstabswachtmeister', 'Offiziersstellvertreter', 'Vizeleutnant', 'Fähnrich', 'Leutnant', 'Oberleutnant', 'Hauptmann', 'Major'];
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
export const MEDAL_NAME = { gold: 'Gold', silver: 'Silber', bronze: 'Bronze' };
export const betterMedal = (a, b) => ((MEDAL_RANK[b] || 0) > (MEDAL_RANK[a] || 0) ? b : a || null);

// LOWI landing grade from the touchdown: sink rate (m/s) and centreline offset (m). points 0..300
export function landingGrade(sink, offset, onRunway = true) {
  if (!onRunway) return { pts: 0, grade: '–', text: 'neben der Piste' };
  const s = Math.abs(+sink || 0), o = Math.abs(+offset || 0);
  const fs = s <= 1.5 ? 1 : s <= 2.5 ? 0.75 : s <= 3.5 ? 0.5 : 0.25;
  const fo = o <= 3 ? 1 : o <= 7 ? 0.75 : o <= 14 ? 0.5 : 0.25;
  const pts = Math.round(300 * fs * fo);
  const grade = pts >= 270 ? 'A' : pts >= 160 ? 'B' : pts >= 90 ? 'C' : 'D';
  const text = { A: 'Butterweich auf der Mittellinie', B: 'Saubere Landung', C: 'Gelandet – etwas hart oder seitlich', D: 'Gelandet – mit Luft nach oben' }[grade];
  return { pts, grade, text };
}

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
    case 'modeEnd': return d.mode === 'race' ? XP.raceFinish + (XP.medal[raceMedal(d.result?.time)] || 0) : 0;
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
  return [u.rank && `Rang ${u.rank}`, u.medal && `${MEDAL_NAME[u.medal]} im Ring-Rennen (≤ ${mmss(lim)})`].filter(Boolean).join(' oder ');
}
// ids whose condition is met by { xp, raceMedal }
export function earnedUnlocks({ xp = 0, raceMedal: medal = null } = {}) {
  const ri = rankOf(xp).i, out = [];
  for (const [id, u] of Object.entries(UNLOCKS)) {
    if ((u.rank && ri >= rankIndex(u.rank)) || (u.medal && (MEDAL_RANK[medal] || 0) >= MEDAL_RANK[u.medal])) out.push(id);
  }
  return out;
}
