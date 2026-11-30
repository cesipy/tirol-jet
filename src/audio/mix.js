// Pure parameter mapping for audio.js (no Web Audio, no three.js, no ctx) – unit-testable in node.
//
//   engineMix(st)                        → target values for every engine / airframe layer (see fields below)
//   dopplerRatio(sx,sy,sz, svx,svy,svz, lx,ly,lz, lvx,lvy,lvz, c?) → playback-rate factor for a moving source/listener
//   absorptionHz(d)                      → lowpass cutoff (Hz) approximating air absorption over d metres
//   makeBoomDetector()                   → { step(mach) → true once when Mach rises through 1.0 (hysteresis) }
//   airDensity(alt)                      → kg/m³ (exponential atmosphere)
//   BELL_PARTIALS                        → [ratio, amplitude, decay s] of a minor-third church bell
export const SOUND_SPEED = 340;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
export const lerp = (a, b, t) => a + (b - a) * t;
export const airDensity = alt => 1.225 * Math.exp(-Math.max(0, alt) / 9000);

// st: { spool (audio-lagged engine fraction 0..1.5), throttle 0..1, speed m/s (airspeed), mach, aoa deg, gLoad,
//       alt m, onGround, groundSpeed m/s, gearPos 0..1, gearRate (|d gearPos/dt|), airbrake 0..1, turbulence 0..1,
//       stall, cockpit (bool), alive (bool) }
export function engineMix(st) {
  const e = clamp(st.spool, 0, 1.5), dry = Math.min(e, 1);
  const ab = st.alive ? clamp((e - 1.0) / 0.4, 0, 1) * smooth(0.86, 0.92, st.throttle) : 0;
  const rpm = 0.62 + 0.38 * dry;                       // ~N2: 62 % at idle .. 100 % at full dry power
  const V = Math.max(0, st.speed), M = st.mach;
  const on = st.alive ? 1 : 0;
  const ck = st.cockpit;
  // chase camera above Mach 1 is "ahead of the sound": exhaust and compressor noise fade, only the airflow remains
  const sup = ck ? 0 : smooth(0.98, 1.1, M);
  const qn = 0.5 * airDensity(st.alt) * V * V / 30000;   // dynamic pressure, ~1 at 220 m/s near the ground
  const wind = clamp(Math.sqrt(qn), 0, 1.6);
  const o = {
    rpm, ab, sup, qn, wind,
    // --- exhaust group (rumble + afterburner + hiss) → exhaust bus (muffled in the cockpit / supersonic chase)
    rumbleLP: 70 + 260 * dry + 160 * ab,
    rumbleGain: on * (0.05 + 0.30 * Math.pow(dry, 1.5) + 0.22 * ab),
    subHz: 26 + 30 * (rpm - 0.62) / 0.38 + 6 * ab,
    subGain: on * (0.035 + 0.09 * dry + 0.12 * ab),
    hissHz: Math.min(7500, 1700 + 9 * V + 1200 * ab),
    hissGain: on * (0.012 + 0.05 * dry * dry + 0.05 * ab) * (0.6 + 0.4 * smooth(0, 250, V)),
    abSteady: on * 0.20 * ab,
    abCrackle: on * 0.42 * ab,
    abPops: on * 0.07 * ab,
    abLP: 200 + 220 * ab,
    // --- compressor whine (forward radiating: weaker from the chase camera behind the jet at speed)
    whineHz: 950 + 3050 * (rpm - 0.62) / 0.38,
    whineGain: on * (0.028 + 0.022 * dry) * (ck ? 1 : 1 - 0.55 * smooth(60, 260, V)),
    fanGain: on * (0.03 + 0.03 * dry),
    // --- intake howl at high angle of attack
    howlHz: 380 + 300 * dry,
    howlGain: on * 0.09 * smooth(10, 22, st.aoa) * (0.4 + 0.6 * dry) * smooth(30, 110, V),
    // --- view mix
    exhaustBus: ck ? 0.30 : 1 - 0.8 * sup,
    exhaustLP: ck ? 650 : lerp(16000, 380, sup),
    whineBus: ck ? 0.55 : 0.8 * (1 - 0.85 * sup),
    whineLP: ck ? 3200 : lerp(14000, 1500, sup),
    airBus: ck ? 1.0 : 0.6,
    ecsGain: ck && st.alive ? 0.008 : 0,               // cockpit air-conditioning hiss
    // --- airframe / wind (dynamic pressure)
    windHz: 260 + 3.2 * V,
    windGain: 0.10 * wind,
    rushLP: 180 + 1.2 * V,
    rushGain: 0.09 * wind,
    // --- buffet: high G, high AoA, turbulence, transonic, stall
    buffet: 0, buffetGain: 0,
    // --- gear / airbrake
    gearRattle: st.onGround ? 0 : 0.14 * st.gearPos * Math.min(1, qn * 1.6),
    gearMotor: st.alive ? Math.min(0.05, st.gearRate * 0.2) : 0,
    brakeWhoosh: 0.16 * st.airbrake * Math.min(1.2, wind),
    brakeHz: 450 + 1.4 * V,
    // --- runway roll
    tyreGain: st.onGround ? 0.13 * smooth(1, 60, st.groundSpeed) : 0,
    tyreLP: 50 + 2.2 * st.groundSpeed,
  };
  const transonic = 0.7 * smooth(0.88, 0.97, M) * smooth(1.07, 0.99, M);
  o.buffet = Math.max(smooth(5.5, 9, st.gLoad), smooth(14, 24, st.aoa), 0.85 * st.turbulence * smooth(30, 150, V), transonic, st.stall ? 0.8 : 0)
    * Math.min(1, wind * 1.3) * (st.onGround ? 0 : 1);
  o.buffetGain = 0.32 * o.buffet;
  return o;
}

// Doppler factor for a source (s, velocity sv) heard by a listener (l, velocity lv): f' = f (c + v_l) / (c − v_s),
// v_l = listener speed towards the source, v_s = source speed towards the listener. Clamped (sources near/above Mach 1).
export function dopplerRatio(sx, sy, sz, svx, svy, svz, lx, ly, lz, lvx, lvy, lvz, c = SOUND_SPEED) {
  let rx = sx - lx, ry = sy - ly, rz = sz - lz;
  const d = Math.hypot(rx, ry, rz);
  if (d < 1e-3) return 1;
  rx /= d; ry /= d; rz /= d;                              // unit vector listener → source
  const vl = lvx * rx + lvy * ry + lvz * rz;             // listener moving towards the source
  const vs = -(svx * rx + svy * ry + svz * rz);          // source moving towards the listener
  const r = (c + clamp(vl, -0.9 * c, 3 * c)) / Math.max(c - vs, 0.3 * c);
  return clamp(r, 0.4, 2.6);
}

// ~ air absorption: high frequencies die out with distance (very rough ISO 9613 shape)
export const absorptionHz = d => clamp(18000 / (1 + Math.max(0, d) / 350), 250, 18000);

export function makeBoomDetector(on = 1.0, rearm = 0.97) {
  let armed = true;
  return {
    get armed() { return armed; },
    reset() { armed = true; },
    step(mach) {
      if (mach < rearm) armed = true;
      else if (armed && mach >= on) { armed = false; return true; }
      return false;
    },
  };
}

// church bell partials (ratio to the strike note, amplitude, decay seconds): hum, prime, minor third, fifth, nominal, …
export const BELL_PARTIALS = [
  [0.5, 0.55, 5.5], [1.0, 0.65, 3.6], [1.183, 0.45, 2.6], [1.506, 0.22, 1.8], [2.0, 0.42, 1.6],
  [2.514, 0.14, 1.1], [2.662, 0.12, 0.9], [3.011, 0.1, 0.8], [4.166, 0.06, 0.5],
];

// ---- tactical radio callouts (audio.js radio()). say: SpeechSynthesis line; beeps: [Hz, s] procedural tone pattern played
// through the radio filter first (also the whole cue when speech is unavailable); cd: s before the same callout may repeat
// (one "Fox Two" per salvo); pri: a higher priority cuts off a lower one that is playing and drops queued lower ones.
export const RADIO = {
  fox2: { say: 'Fox two!', caption: 'FOX TWO', beeps: [[1250, 0.06], [1650, 0.08]], cd: 1.6, pri: 1 },
  splash: { say: 'Splash one!', caption: 'SPLASH ONE', beeps: [[880, 0.07], [880, 0.07], [1320, 0.13]], cd: 1.2, pri: 2 },
  missile: { say: 'Missile warning!', caption: 'MISSILE WARNING', beeps: [[1900, 0.06], [1300, 0.06], [1900, 0.06], [1300, 0.06]], cd: 5, pri: 3 },
  winchester: { say: 'Winchester.', caption: 'WINCHESTER', beeps: [[720, 0.12], [520, 0.2]], cd: 8, pri: 1 },
};
// per-callout cooldown gate: gate(kind, now s) → true if the callout may play now (and records it)
export function makeRadioGate(table = RADIO) {
  const last = {};
  return (kind, now) => {
    const r = table[kind];
    if (!r || now - (last[kind] ?? -Infinity) < r.cd) return false;
    last[kind] = now; return true;
  };
}
// soft-clip curve for the radio "overdriven handset" sound (k = drive)
export function radioCurve(n = 256, k = 3) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = i / (n - 1) * 2 - 1; c[i] = Math.tanh(k * x) / Math.tanh(k); }
  return c;
}
