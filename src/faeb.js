// FAEB - fuel-air explosive bomb: tuning + pure rules (no three.js, no ctx). Shared by bombs.js (drop, kills, shock on the
// jet, HUD), blast.js (dome, dust ring, mushroom, whiteout), combat.js (blastKill) and fuel.js (mass); unit-tested in
// tests/unit/faeb.test.mjs. Fictional game weapon "in the class of" a 2,000-lb FAE (BLU-72/B ~1,100 kg, ODAB-1500).
export const FAEB = {
  massKg: 950,          // store mass on the centreline pylon (2,000-lb class FAE incl. fuze probe)
  max: 1,               // one per sortie; reloaded only on a respawn or by the LOWI ground service (no reload in the air)
  dragK: 5.2e-5,        // 0.5·ρ0·Cd·A/m per metre: Ø 0.6 m (A 0.28 m²), Cd ≈ 0.3 (blunt nose + fuze probe), 950 kg (Mk-82: 4.5e-5)
  killR: 1300,           // m: every enemy ground unit / target site / low helicopter inside is destroyed
  heliAgl: 300,         // m AGL: helicopters below this are caught by the cloud / blast
  dangerR: 2700,        // m: BLAST DANGER while the jet is this close to the predicted / actual impact (until the shock passed)
  domeR: 3000,          // m: visible shock dome radius at which it has faded out (reached ~8.4 s after the burst)
  ringR: 2100,          // m: the terrain-following dust ring stops here (~5.8 s)
  craterD: 500,         // m: scorched crater diameter (bowl + raised rim; glowing floor for ~25 s)
  craterDepthK: 0.4,    // bowl depth relative to a GP crater of the same size (overpressure, not penetration: shallow)
  craterRimK: 1.6,      // rim height relative to a GP crater of the same size
  scorchR: 800,         // damage.js blastR: burn edge ≈ 1.5 × = ~1,200 m (trees knocked < ~360 m, burnt snags < ~720 m)
  // visuals (blast.js): fireball, rising thermal plume (stem + cap), lifetime
  fireR: 600,           // m: fireball radius at its peak (~1 s); blast.js scales its puff sizes with fireR / 400
  plumeH: 2500,         // m: top of the cap above the burst at the end of its life
  capW: 1200,            // m: width of the cap
  plumeLife: 60,        // s: cap + stem puffs live this long (fading over the second half)
  energy: 8,            // blast.js energy scale (1 = Mk-82)
  // Shock front R(t) = c·t + r0·(1 − e^(−t/τ)): leaves the fireball edge at c + r0/τ ≈ 1,260 m/s (~Mach 3.7, strong
  // shock, overpressure of a few bar) and decays to a weak acoustic wave (Mach 1) beyond ~600 m. Arrival time = inverse.
  c: 343,               // m/s, speed of sound (ISA 20 °C)
  r0: 110,              // m, extra distance gained by the supersonic phase (≈ radius of the fuel-air cloud + fireball)
  tau: 0.12,            // s, decay time of the supersonic phase
  effectR: 3300,        // m: beyond this the shock does nothing to the jet (camera shake, buffet, velocity / rate kick)
  shockKnee: 750,       // m: shock strength k = 1 / (1 + (d / knee)²), tapered to 0 at effectR
  dmgR: 1100,            // m: closer than this the shock damages the airframe
  dmgMax: 90,           // health points at the burst point (falls off with (1 − d/dmgR)²)
};

export const BOMB_MODES = ['GP', 'CLU', 'FAEB'];
// key N: GP -> CLU -> FAEB -> GP
export const nextMode = m => BOMB_MODES[(BOMB_MODES.indexOf(m) + 1) % BOMB_MODES.length];

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const shockRadius = (t, F = FAEB) => (t <= 0 ? 0 : F.c * t + F.r0 * (1 - Math.exp(-t / F.tau)));
export const shockSpeed = (t, F = FAEB) => F.c + (F.r0 / F.tau) * Math.exp(-Math.max(0, t) / F.tau);
// time (s) for the shock front to reach distance d (m); monotonic inverse of shockRadius (bisection, ~1e-6 s)
export function shockArrival(d, F = FAEB) {
  if (!(d > 0)) return 0;
  let lo = Math.max(0, (d - F.r0) / F.c), hi = d / F.c;   // R(lo) <= d <= R(hi)
  for (let i = 0; i < 48; i++) { const m = (lo + hi) / 2; if (shockRadius(m, F) < d) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

// does the blast catch this unit? kind = combat.js kind; dist = 3D distance to the burst (m); agl = height above ground (m)
const GROUND = { vehicle: true, aa: true, sam: true, radar: true, train: true, ground: true };
export function faebCatches(kind, dist, agl, F = FAEB) {
  if (!(dist < F.killR)) return false;
  if (GROUND[kind]) return true;
  if (kind === 'heli') return agl < F.heliAgl;
  return false;   // fast jets, bombers, civil traffic (never a target anyway)
}

// what the shock front does to the jet at distance d (m): camera shake (rad), turbulence boost (0..1), velocity kick (m/s,
// along the blast -> jet direction), random rate kick (rad/s), airframe damage (health points)
export function shockEffect(d, F = FAEB) {
  if (!(d < F.effectR)) return { k: 0, shake: 0, turb: 0, dv: 0, rate: 0, dmg: 0 };
  const k = 1 / (1 + (Math.max(d, 30) / F.shockKnee) ** 2) * (1 - (d / F.effectR) ** 4);
  return {
    k,
    shake: 0.045 * k,
    turb: clamp(1.6 * k, 0, 1),
    dv: 30 * k,
    rate: 0.9 * k,
    dmg: d < F.dmgR ? F.dmgMax * (1 - d / F.dmgR) ** 2 : 0,
  };
}

// whiteout intensity (0..peak) at t s after the burst: ~0.3 s rise, ~1.5 s decay
export function whiteout(t, peak) {
  if (t <= 0 || !(peak > 0)) return 0;
  if (t < 0.3) { const u = t / 0.3; return peak * u * u * (3 - 2 * u); }
  const w = peak * Math.exp(-(t - 0.3) / 0.45);
  return w < 1e-3 ? 0 : w;
}
// peak whiteout for a viewer at dist m: view = 0 (behind) .. 1 (centre of the screen), occluded = terrain between
export const flashPeak = (dist, view, occluded) => clamp(3000 / (dist + 1500), 0, 1) * (0.3 + 0.7 * clamp(view, 0, 1)) * (occluded ? 0.25 : 1);
