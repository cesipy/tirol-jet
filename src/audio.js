// Procedural Web Audio: layered jet engine, airframe noise, sonic boom, positional drone voices with Doppler,
// positional one-shots with distance delay, master compressor/limiter. No audio files.
//
// Public API (unchanged): initAudio() (call from a user gesture), burst(dur, freq, type, vol), tone(f1, f2, dur, vol, type),
//   toggleAudio() → on, updateAudio() (once per frame, after the camera moved).
// ctx.audio:
//   burst(dur, freq, type, vol), tone(f1, f2, dur, vol, type)   legacy non-positional one-shots (as before)
//   at(pos, kind = 'explosion', scale = 1) → delay s             positional one-shot at world pos {x,y,z}: arrives after
//        distance / 340 m/s, distance attenuation, air absorption, panned. kinds: 'explosion' (missile/air burst),
//        'bomb' (big ground blast), 'secondary' (cook-off / fuel), 'crash', 'impact' (cannon hit), 'pop' (balloon),
//        'flare', 'launch' (missile motor whoosh), 'bell', 'faeb' (fuel-air bomb: deep thunderclap + sub-bass + ~11 s rumble).
//        opt.delay (s) overrides the distance / 340 m/s arrival (FAEB: the shock-front arrival time, faeb.js).
//        Returns the delay (or -1 if dropped / audio off).
//   duck(amount 0..1, when?)  dip the engine layers briefly (big explosions do this themselves)
//   sonicBoom()               play the boom now (normally automatic when Mach rises through 1.0)
//   radio(kind) → bool       tactical callout 'fox2' | 'splash' | 'missile' | 'winchester' (table RADIO in audio/mix.js):
//        squelch click + static bed + a procedural tone pattern through a band-passed, soft-clipped "handset" chain, then
//        the line via SpeechSynthesis (English voice; ?novoice = tones only). Per-callout cooldown, priority pre-emption.
//        Sets ctx.radioCaption = { text, kind, at: performance.now() } for the HUD subtitle (also without audio).
//   master (GainNode | null), ac (AudioContext | null), on (bool), debug() → current layer targets (for tests)
// Pure mapping functions live in src/audio/mix.js (unit-testable in node).
//
// Graph: layers → exhaust / whine / air / pos / fx buses → duck (engine only) → gate (closed while paused / menu)
//        → mix → compressor → limiter → master (toggleAudio) → destination.   Menu ambient wind bypasses the gate.
import { ctx } from './ctx.js';
import { engineMix, dopplerRatio, absorptionHz, makeBoomDetector, BELL_PARTIALS, SOUND_SPEED, clamp, smooth, RADIO, makeRadioGate, radioCurve } from './audio/mix.js';

const VOL = 0.6, MAX_VOICES = 6, DRONE_RANGE = 6500;
const A = { on: true, ac: null, master: null, t: 0, lastT: 0, voices: [], shots: [], spool: 0.75, gearPrev: 0, prevGround: false,
  airT: 0, lastVs: 0, rollDist: 0, nextJoint: 8, abLit: false, boom: makeBoomDetector(), selT: 0, m: null,
  lis: { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, init: false }, pp: { x: 0, y: 0, z: 0 }, bell: null, bellT: 30, bellCheck: 0 };
const low = () => ctx.quality?.level === 'low';

// ------------------------------------------------------------------ helpers
// smooth param change; skips the call if the target did not change (keeps the automation list short)
function S(param, v, tau = 0.08) {
  if (!param || !Number.isFinite(v)) return;
  const last = param._tj;
  if (last !== undefined && Math.abs(v - last) <= 1e-4 * (Math.abs(last) + 1e-3)) return;
  param._tj = v; param.setTargetAtTime(v, A.t, tau);
}
function jump(param, v) { param.cancelScheduledValues(A.t); param.setValueAtTime(v, A.t); param._tj = v; }
const G = v => { const g = A.ac.createGain(); g.gain.value = v; return g; };
const F = (type, f, Q = 0.7) => { const b = A.ac.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = Q; return b; };
const O = (type, f) => { const o = A.ac.createOscillator(); o.type = type; o.frequency.value = f; o.start(); return o; };
function loop(buf, rate = 1) {
  const s = A.ac.createBufferSource(); s.buffer = buf; s.loop = true; s.playbackRate.value = rate;
  s.start(0, Math.random() * buf.duration); return s;
}
function makeBuf(sec, fill) {
  const sr = A.ac.sampleRate, b = A.ac.createBuffer(1, Math.ceil(sr * sec), sr);
  fill(b.getChannelData(0), sr); return b;
}
// piecewise-constant random modulation 0..1 (segments segMin..segMax s, value = rnd^exp), optionally slewed
function modBuf(sec, segMin, segMax, exp, slew = 0) {
  return makeBuf(sec, (d, sr) => {
    let i = 0, v = 0, y = 0; const a = slew ? 1 - Math.exp(-1 / (slew * sr)) : 1;
    while (i < d.length) {
      const n = Math.max(1, Math.round((segMin + Math.random() * (segMax - segMin)) * sr)); v = Math.pow(Math.random(), exp);
      for (let k = 0; k < n && i < d.length; k++, i++) { y += (v - y) * a; d[i] = y; }
    }
  });
}
function envelope(param, t0, peak, dur, attack = 0.004) {
  param.setValueAtTime(0.0001, t0); param.linearRampToValueAtTime(Math.max(peak, 0.0002), t0 + attack);
  param.exponentialRampToValueAtTime(0.0001, t0 + Math.max(dur, attack + 0.01));
}
// one-shot noise through a filter (returns the source)
function noiseShot(buf, type, f, Q, peak, dur, when, dest, attack) {
  const ac = A.ac, s = ac.createBufferSource(); s.buffer = buf; s.loop = true;
  const fl = F(type, f, Q), g = G(0); envelope(g.gain, when, peak, dur, attack);
  s.connect(fl).connect(g).connect(dest); s.start(when, Math.random() * (buf.duration - 0.05)); s.stop(when + dur + 0.05);
  return s;
}
function oscShot(type, f1, f2, peak, dur, when, dest, attack) {
  const ac = A.ac, o = ac.createOscillator(); o.type = type;
  o.frequency.setValueAtTime(f1, when); o.frequency.exponentialRampToValueAtTime(Math.max(f2, 1), when + dur);
  const g = G(0); envelope(g.gain, when, peak, dur, attack);
  o.connect(g).connect(dest); o.start(when); o.stop(when + dur + 0.05);
  return o;
}
function setPos(p, x, y, z, instant) {
  if (p.positionX) {
    if (instant) { jump(p.positionX, x); jump(p.positionY, y); jump(p.positionZ, z); }
    else { S(p.positionX, x, 0.03); S(p.positionY, y, 0.03); S(p.positionZ, z, 0.03); }
  } else p.setPosition(x, y, z);
}
function makePanner(ref, hrtf) {
  const p = A.ac.createPanner();
  p.panningModel = hrtf ? 'HRTF' : 'equalpower'; p.distanceModel = 'inverse';
  p.refDistance = ref; p.rolloffFactor = 1; p.maxDistance = 1e5;
  return p;
}

// ------------------------------------------------------------------ init
export function initAudio() {
  if (A.ac) { if (A.on && A.ac.state !== 'running') A.ac.resume(); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  let ac; try { ac = new AC({ latencyHint: 'interactive' }); } catch (e) { return; }
  A.ac = ac; A.t = ac.currentTime;
  const lo = low();

  // noise buffers: white, brown (integrated white), modulation tables
  A.white = makeBuf(2, d => { for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; });
  A.noise = A.white;
  A.brown = makeBuf(4, d => { let b = 0; for (let i = 0; i < d.length; i++) { b = (b + 0.02 * (Math.random() * 2 - 1)) / 1.02; d[i] = b * 3.5; } });
  const crackle = modBuf(3, 0.006, 0.035, 3.2), pops = makeBuf(3, (d, sr) => {   // sparse 2–6 ms pops, ~22 / s
    for (let i = 0; i < d.length;) { i += Math.round(sr * (0.01 + Math.random() * 0.08)); const n = Math.round(sr * (0.002 + Math.random() * 0.004)), a = 0.4 + Math.random() * 0.6; for (let k = 0; k < n && i < d.length; k++, i++) d[i] = a * (1 - k / n); }
  });
  const buffetMod = modBuf(4, 0.03, 0.11, 1.6, 0.012), rattleMod = modBuf(2, 0.004, 0.02, 2.2);
  A.boomBuf = makeBoomBuffer();

  // master chain
  A.master = G(A.on ? VOL : 0); A.master.connect(ac.destination);
  const lim = ac.createDynamicsCompressor();
  lim.threshold.value = -3; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.1;
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -14; comp.knee.value = 10; comp.ratio.value = 3.5; comp.attack.value = 0.005; comp.release.value = 0.3;
  comp.connect(lim).connect(A.master); A.comp = comp; A.lim = lim;
  A.mix = G(0.6); A.mix.connect(comp);   // mix 0.6: the compressor adds ~+5 dB auto make-up gain
  A.gate = G(0); A.gate.connect(A.mix);
  A.fx = G(1); A.fx.connect(A.gate);
  A.duck = G(1); A.duck.connect(A.gate);
  A.exLP = F('lowpass', 16000, 0.5); A.exBus = G(1); A.exLP.connect(A.exBus).connect(A.duck);
  A.whLP = F('lowpass', 14000, 0.5); A.whBus = G(0.8); A.whLP.connect(A.whBus).connect(A.duck);
  A.air = G(0.6); A.air.connect(A.gate);
  A.posIn = G(1); A.posLP = F('lowpass', 20000, 0.5); A.posBus = G(1); A.posIn.connect(A.posLP).connect(A.posBus).connect(A.gate);

  const L = {};   // layers
  // exhaust: turbine rumble (brown noise) + sub oscillator + jet hiss + afterburner
  L.rumbleF = F('lowpass', 200, 0.6); L.rumble = G(0); loop(A.brown).connect(L.rumbleF).connect(L.rumble).connect(A.exLP);
  L.subO = O('triangle', 40); L.subF = F('lowpass', 110); L.sub = G(0); L.subO.connect(L.subF).connect(L.sub).connect(A.exLP);
  L.hissF = F('bandpass', 2500, 0.9); L.hiss = G(0); loop(A.white).connect(L.hissF).connect(L.hiss).connect(A.exLP);
  L.abF = F('lowpass', 300, 0.8); loop(A.brown, 0.8).connect(L.abF);
  L.abSteady = G(0); L.abF.connect(L.abSteady).connect(A.exLP);
  L.abVca = G(0); L.abF.connect(L.abVca).connect(A.exLP);
  L.abDepth = G(0); loop(crackle).connect(L.abDepth).connect(L.abVca.gain);
  if (!lo) {
    L.popVca = G(0); loop(A.white).connect(F('highpass', 1600)).connect(L.popVca).connect(A.exLP);
    L.popDepth = G(0); loop(pops).connect(L.popDepth).connect(L.popVca.gain);
  }
  // compressor whine (two detuned saws) + fan tone + intake howl
  L.whO1 = O('sawtooth', 1200); L.whF = F('bandpass', 1200, 5); L.whine = G(0);
  L.whO1.connect(L.whF);
  if (!lo) { L.whO2 = O('sawtooth', 1200); L.whO2.detune.value = 11; L.whO2.connect(L.whF); }
  L.whF.connect(L.whine).connect(A.whLP);
  L.fanO = O('triangle', 320); L.fan = G(0); L.fanO.connect(F('lowpass', 900)).connect(L.fan).connect(A.whLP);
  if (!lo) {
    L.howlF = F('bandpass', 450, 9); L.howl = G(0); loop(A.white).connect(L.howlF).connect(L.howl).connect(A.whLP);
    const lfo = O('sine', 0.7), lfoG = G(45); lfo.connect(lfoG).connect(L.howlF.frequency);
    L.ecs = G(0); loop(A.white).connect(F('highpass', 5000)).connect(L.ecs).connect(A.air);
  }
  // airframe: wind (bandpassed white) + rush (brown), buffet (AM brown), gear rattle, gear motor, airbrake, tyres
  L.windF = F('bandpass', 600, 0.5); L.wind = G(0); loop(A.white).connect(L.windF).connect(L.wind).connect(A.air);
  L.rushF = F('lowpass', 300, 0.5); L.rush = G(0); loop(A.brown).connect(L.rushF).connect(L.rush).connect(A.air);
  L.bufVca = G(0); loop(A.brown, 0.7).connect(F('lowpass', 85, 0.9)).connect(L.bufVca).connect(A.air);
  L.bufDepth = G(0); loop(buffetMod).connect(L.bufDepth).connect(L.bufVca.gain);
  L.ratVca = G(0); loop(A.white).connect(F('bandpass', 230, 2.5)).connect(L.ratVca).connect(A.air);
  L.ratDepth = G(0); loop(rattleMod).connect(L.ratDepth).connect(L.ratVca.gain);
  L.motor = G(0); O('sawtooth', 118).connect(F('lowpass', 450)).connect(L.motor).connect(A.air);
  L.brakeF = F('bandpass', 700, 0.8); L.brake = G(0); loop(A.white).connect(L.brakeF).connect(L.brake).connect(A.air);
  L.tyreF = F('lowpass', 80, 0.8); L.tyre = G(0); loop(A.brown, 1.3).connect(L.tyreF).connect(L.tyre).connect(A.air);
  // menu ambient: soft gusting valley wind (bypasses the gate)
  L.menu = G(0); const menuVca = G(0.7), gust = O('sine', 0.11), gustG = G(0.3);
  gust.connect(gustG).connect(menuVca.gain);
  loop(A.brown, 0.9).connect(F('lowpass', 380, 0.4)).connect(L.menu).connect(menuVca).connect(A.mix);
  A.L = L;

  // positional drone voices (nodes created once; vca disconnected while idle so the panner can sleep)
  for (let i = 0; i < MAX_VOICES; i++) {
    const v = { target: null, freeAt: 0, offAt: 0, connected: false, pitch: 1 };
    v.o1 = O('sawtooth', 2100); v.bp = F('bandpass', 2100, 2.5); v.o1.connect(v.bp).connect(G(0.10)).connect(v.vca = G(0));
    v.o2 = O('sawtooth', 105); v.o2.connect(F('lowpass', 700)).connect(G(0.2)).connect(v.vca);
    v.n = loop(A.white); v.n.connect(F('lowpass', 1500)).connect(G(0.45)).connect(v.vca);
    v.abs = F('lowpass', 8000, 0.5); v.pan = makePanner(120, !lo); v.abs.connect(v.pan).connect(A.posIn);
    A.voices.push(v);
  }
  if (ctx.onQualityChange && !A.qHook) {
    A.qHook = q => { for (const v of A.voices) v.pan.panningModel = q.level === 'low' ? 'equalpower' : 'HRTF'; };
    ctx.onQualityChange.push(A.qHook);
  }
  document.addEventListener('visibilitychange', () => {
    if (!A.ac) return;
    if (document.hidden) A.ac.suspend(); else if (A.on) A.ac.resume();
  });
  if (!A.on) ac.suspend();
}

// N-wave double crack + rolling ground-reflection rumble, built once
function makeBoomBuffer() {
  return makeBuf(3, (d, sr) => {
    const nwave = (t0, T, amp) => { const i0 = Math.round(t0 * sr), n = Math.round(T * sr); for (let i = 0; i < n; i++) d[i0 + i] += amp * (1 - 2 * i / n); };
    nwave(0.02, 0.11, 1); nwave(0.17, 0.11, 0.85);       // bow + tail shock
    nwave(0.045, 0.11, 0.3); nwave(0.195, 0.11, 0.25);   // ground reflection
    let b = 0;
    for (let i = Math.round(0.03 * sr); i < d.length; i++) {
      const t = i / sr; b = (b + 0.02 * (Math.random() * 2 - 1)) / 1.02;
      d[i] += b * 3.5 * 0.5 * Math.exp(-(t - 0.03) / 0.65) * smooth(0.03, 0.12, t);
    }
    // soften the edges (one-pole lowpass ~4 kHz), normalise
    const a = 1 - Math.exp(-2 * Math.PI * 4000 / sr); let y = 0, pk = 0;
    for (let i = 0; i < d.length; i++) { y += (d[i] - y) * a; d[i] = y; pk = Math.max(pk, Math.abs(y)); }
    for (let i = 0; i < d.length; i++) d[i] *= 0.95 / pk;
  });
}

// ------------------------------------------------------------------ legacy one-shots
// noise burst: dur s, filter freq Hz, filter type ('lowpass'|'bandpass'|'highpass'), volume 0..1
export function burst(dur, freq, type, vol) {
  if (!A.ac || !A.on || !(vol > 0) || !(dur > 0)) return;
  const ac = A.ac, t = ac.currentTime, s = ac.createBufferSource(); s.buffer = A.white;
  const f = ac.createBiquadFilter(); f.type = type; f.frequency.value = freq;
  const g = ac.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  s.connect(f).connect(g).connect(A.fx); s.start(); s.stop(t + dur);
  if (type === 'lowpass' && freq < 600 && dur > 1 && vol > 0.4) duck(Math.min(0.5, vol * 0.45), t);   // explosion → duck engine
}
// oscillator sweep f1 -> f2 Hz. ui: also heard while the game is paused (photo mode), past the gate that mutes the world then
export function tone(f1, f2, dur, vol = 0.15, type = 'sine', ui = false) {
  if (!A.ac || !A.on || !(vol > 0) || !(dur > 0)) return;
  const ac = A.ac, t = ac.currentTime, o = ac.createOscillator(), g = ac.createGain(); o.type = type;
  o.frequency.setValueAtTime(f1, t); o.frequency.linearRampToValueAtTime(f2, t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(ui ? A.mix : A.fx); o.start(); o.stop(t + dur);
}
export function toggleAudio() {
  A.on = !A.on;
  if (A.ac) {
    if (A.on) A.ac.resume();
    A.master.gain.setTargetAtTime(A.on ? VOL : 0, A.ac.currentTime, 0.03);
    if (!A.on) setTimeout(() => { if (!A.on) A.ac.suspend(); }, 200);
  }
  return A.on;
}
function duck(amount, when) {
  if (!A.ac) return;
  const t = Math.max(when ?? A.ac.currentTime, A.ac.currentTime), g = A.duck.gain;
  g.setTargetAtTime(1 - clamp(amount, 0, 0.8), t, 0.015); g.setTargetAtTime(1, t + 0.25, 0.7);
}

// ------------------------------------------------------------------ positional one-shots
const KINDS = {
  //          ref m, vol, lowpass body: [Hz, dur]    crack: [type, Hz, dur, vol]     sub: [f1, f2, dur, vol]
  explosion: { ref: 300, vol: 0.9, body: [380, 1.8], crack: ['bandpass', 1400, 0.45, 0.45], sub: [70, 28, 1.1, 0.3] },
  bomb: { ref: 400, vol: 1.0, body: [190, 2.6], crack: ['bandpass', 900, 0.5, 0.5], sub: [62, 24, 1.4, 0.42], tail: 1 },
  // FAEB: deep thunderclap (low-passed crack), long sub-bass drop, a second slower sub and a ~11 s rolling rumble tail
  faeb: { ref: 1400, vol: 1.25, body: [130, 4.2], crack: ['lowpass', 520, 0.9, 0.75], sub: [46, 17, 4.2, 0.75], sub2: [31, 19, 8, 0.45], tail: [95, 11, 0.5] },
  secondary: { ref: 250, vol: 0.75, body: [300, 1.3], crack: ['bandpass', 1100, 0.25, 0.3], sub: [80, 40, 0.6, 0.2] },
  crash: { ref: 250, vol: 1.0, body: [450, 2.2], crack: ['bandpass', 1100, 0.4, 0.5], sub: [65, 30, 1.0, 0.35] },
  impact: { ref: 70, vol: 0.55, body: [700, 0.22], crack: ['bandpass', 2200, 0.08, 0.5] },
  pop: { ref: 80, vol: 0.6, body: [500, 0.3], crack: ['highpass', 2500, 0.12, 0.5] },
  flare: { ref: 60, vol: 0.35, crack: ['highpass', 3000, 0.3, 0.6] },
  launch: { ref: 120, vol: 0.6, body: [600, 1.2], crack: ['bandpass', 1800, 0.9, 0.35] },
};
export function at(pos, kind = 'explosion', scale = 1, opt) {
  if (!A.ac || !A.on || !pos || !ctx.camera) return -1;
  const ac = A.ac, cp = ctx.camera.position, d = Math.hypot(pos.x - cp.x, pos.y - cp.y, pos.z - cp.z);
  if (d > 16000) return -1;
  const K = KINDS[kind] || (kind === 'bell' ? { ref: 500, vol: 0.2 } : KINDS.explosion);
  const sc = Math.max(0.1, scale), ref = K.ref * Math.sqrt(sc), est = K.vol * Math.min(sc, 1.6) * ref / (ref + Math.max(0, d - ref));
  // voice cap: drop quiet sounds when many are active
  A.shots = A.shots.filter(s => s.end > ac.currentTime);
  const cap = low() ? 8 : 14;
  if (A.shots.length >= cap) {   // evict the quietest (fast fade) or drop this one if it is quieter still
    let qi = 0; for (let i = 1; i < A.shots.length; i++) if (A.shots[i].est < A.shots[qi].est) qi = i;
    if (est <= A.shots[qi].est) return -1;
    A.shots[qi].out.gain.setTargetAtTime(0, ac.currentTime, 0.04); A.shots.splice(qi, 1);
  }
  const delay = opt?.delay >= 0 ? Math.min(opt.delay, 12) : Math.min(d / SOUND_SPEED, 12), w = ac.currentTime + delay + 0.01;
  const pan = makePanner(ref, ctx.quality?.level === 'high'), abs = F('lowpass', absorptionHz(d), 0.5), out = G(K.vol * Math.min(sc, 1.6));
  setPos(pan, pos.x, pos.y, pos.z, true);
  out.connect(abs).connect(pan).connect(A.posIn);
  let end = w, last = null;
  const track = (src, dur) => { if (w + dur >= end) { end = w + dur; last = src; } };
  if (kind === 'bell') {
    const f = opt?.freq || 392;
    for (const [r, a, dec] of BELL_PARTIALS) {
      const o = ac.createOscillator(); o.frequency.value = f * r * (1 + (Math.random() - 0.5) * 0.002);
      const g = G(0); g.gain.setValueAtTime(0, w); g.gain.linearRampToValueAtTime(a, w + 0.004); g.gain.setTargetAtTime(0, w + 0.004, dec / 1.6);
      o.connect(g).connect(out); o.start(w); o.stop(w + dec * 3); track(o, dec * 3);
    }
    track(noiseShot(A.white, 'bandpass', f * 2.6, 3, 0.15, 0.05, w, out), 0.05);   // clapper strike
  } else {
    const len = Math.min(sc, 1.4);
    if (K.body) track(noiseShot(A.brown, 'lowpass', K.body[0], 0.7, 1, K.body[1] * len, w, out, 0.006), K.body[1] * len);
    if (K.crack) {
      const [ty, f, dur, v] = K.crack, cg = G(1);
      cg.connect(out); track(noiseShot(A.white, ty, f, 0.9, v, dur, w, cg, kind === 'launch' ? 0.05 : 0.003), dur);
    }
    if (K.sub) track(oscShot('sine', K.sub[0], K.sub[1], K.sub[3], K.sub[2] * len, w, out, 0.01), K.sub[2] * len);
    if (K.sub2) track(oscShot('sine', K.sub2[0], K.sub2[1], K.sub2[3], K.sub2[2] * len, w + 0.15, out, 0.25), K.sub2[2] * len + 0.15);
    if (K.tail) {   // rolling rumble (echoes off the valley walls): [lowpass Hz, s, gain]; tail: 1 = the bomb default
      const [tf, td, tv] = Array.isArray(K.tail) ? K.tail : [120, 4.5, 0.35];
      track(noiseShot(A.brown, 'lowpass', tf, 0.5, tv, td * len, w + 0.3, out, 0.4), td * len + 0.3);
    }
  }
  if (last) last.onended = () => { try { out.disconnect(); pan.disconnect(); } catch (e) {} };
  A.shots.push({ end, est, out });
  if (est > 0.25 && kind !== 'bell') duck(Math.min(0.55, est * 0.5), w);
  return delay;
}

// sonic boom (also used for the Mach-1 crossing)
function sonicBoom() {
  if (!A.ac || !A.on) return;
  const ac = A.ac, t = ac.currentTime + 0.02, ck = ctx.game.view === 'cockpit';
  const s = ac.createBufferSource(); s.buffer = A.boomBuf;
  const f = F('lowpass', ck ? 700 : 9000, 0.5), g = G(ck ? 0.4 : 1.0);
  s.connect(f).connect(g).connect(A.fx); s.start(t);
  s.onended = () => { try { g.disconnect(); } catch (e) {} };
  duck(0.5, t);
}

// small event sounds (go through the air bus so the view mix applies)
function thump(vol, f = 160, sub = 70) {
  const t = A.ac.currentTime;
  noiseShot(A.brown, 'lowpass', f, 0.8, vol, 0.12, t, A.air, 0.003);
  oscShot('sine', sub, sub * 0.6, vol * 0.8, 0.1, t, A.air, 0.003);
}
function touchdownChirp(sink, v) {
  const t = A.ac.currentTime, k = clamp(0.35 + 0.25 * sink + v / 300, 0.3, 1);
  for (let i = 0; i < 2; i++) {   // left + right main gear, a few ms apart
    const w = t + i * (0.03 + Math.random() * 0.04);
    noiseShot(A.white, 'bandpass', 1800 + Math.random() * 400, 3, 0.35 * k, 0.16, w, A.air, 0.002);
    oscShot('triangle', 1250, 820, 0.05 * k, 0.12, w, A.air, 0.003);
  }
  thump(0.4 * k, 220, 75);
}
function abLightOff() {
  const t = A.ac.currentTime;
  noiseShot(A.brown, 'lowpass', 180, 0.7, 0.55, 0.45, t, A.exLP, 0.01);
  oscShot('sine', 58, 30, 0.35, 0.4, t, A.exLP, 0.01);
}

// ------------------------------------------------------------------ per frame
const _st = { spool: 0, throttle: 0, speed: 0, mach: 0, aoa: 0, gLoad: 1, alt: 0, onGround: false, groundSpeed: 0, gearPos: 0, gearRate: 0, airbrake: 0, turbulence: 0, stall: false, cockpit: false, alive: true };
export function updateAudio() {
  const ac = A.ac;
  if (!ac || !A.on) return;
  const nowMs = performance.now(), dt = A.lastT ? clamp((nowMs - A.lastT) / 1000, 0, 0.1) : 0.016; A.lastT = nowMs;
  A.t = ac.currentTime;
  const g = ctx.game, p = ctx.plane, L = A.L;
  const live = !!(g.mode && !g.paused && p);
  S(A.gate.gain, live ? 1 : 0, live ? 0.12 : 0.04);
  S(L.menu.gain, live ? 0 : 0.05, live ? 0.15 : 1.2);
  if (!live || ac.state !== 'running') return;

  updateListener(dt);
  const ck = g.view === 'cockpit', alive = p.alive !== false;
  // spool lag on top of the flight model's: turbine inertia makes the sound fall slower than it rises
  const e = alive ? p.engine ?? p.throttle : 0;
  A.spool += (e - A.spool) * (1 - Math.exp(-dt / (e > A.spool ? 0.25 : 0.9)));
  // respawn / teleport → reset event trackers
  const moved = Math.hypot(p.pos.x - A.pp.x, p.pos.y - A.pp.y, p.pos.z - A.pp.z); A.pp.x = p.pos.x; A.pp.y = p.pos.y; A.pp.z = p.pos.z;
  if (moved > 400 * Math.max(dt, 0.016) * 10) { A.airT = 0; A.prevGround = p.onGround; A.gearPrev = p.gearPos ?? 0; A.boom.reset(); A.abLit = A.spool > 1.05; }
  const gearPos = p.gearPos ?? (p.gear ? 1 : 0);
  Object.assign(_st, {
    spool: A.spool, throttle: p.throttle, speed: alive ? p.speed : 0, mach: alive ? p.mach : 0, aoa: p.aoa || 0, gLoad: p.gLoad ?? 1,
    alt: p.pos.y, onGround: !!p.onGround, groundSpeed: Math.abs(p.gSpeed ?? p.speed), gearPos, gearRate: dt > 0 ? Math.abs(gearPos - A.gearPrev) / dt : 0,
    airbrake: p.airbrake || 0, turbulence: ctx.turbulence || 0, stall: !!p.stall, cockpit: ck, alive,
  });
  const m = A.m = engineMix(_st);
  const lo = low();
  // engine
  S(L.rumbleF.frequency, m.rumbleLP); S(L.rumble.gain, m.rumbleGain);
  S(L.subO.frequency, m.subHz, 0.15); S(L.sub.gain, m.subGain);
  S(L.hissF.frequency, m.hissHz, 0.15); S(L.hiss.gain, m.hissGain);
  S(L.abF.frequency, m.abLP); S(L.abSteady.gain, m.abSteady, 0.12); S(L.abDepth.gain, m.abCrackle, 0.12);
  S(L.popDepth?.gain, m.abPops, 0.12);
  S(L.whO1.frequency, m.whineHz, 0.12); S(L.whO2?.frequency, m.whineHz, 0.12); S(L.whF.frequency, m.whineHz, 0.12);
  S(L.whine.gain, m.whineGain * (lo ? 1.3 : 1)); S(L.fanO.frequency, m.whineHz * 0.27, 0.12); S(L.fan.gain, m.fanGain);
  S(L.howlF?.frequency, m.howlHz, 0.2); S(L.howl?.gain, m.howlGain, 0.15);
  S(L.ecs?.gain, m.ecsGain, 0.3);
  // view mix
  S(A.exBus.gain, m.exhaustBus, 0.15); S(A.exLP.frequency, m.exhaustLP, 0.15);
  S(A.whBus.gain, m.whineBus, 0.15); S(A.whLP.frequency, m.whineLP, 0.15);
  S(A.air.gain, m.airBus, 0.15);
  S(A.posLP.frequency, ck ? 2600 : 20000, 0.15); S(A.posBus.gain, ck ? 0.6 : 1, 0.15);
  // airframe
  S(L.windF.frequency, m.windHz, 0.15); S(L.wind.gain, m.windGain, 0.12);
  S(L.rushF.frequency, m.rushLP, 0.15); S(L.rush.gain, m.rushGain, 0.12);
  S(L.bufDepth.gain, m.buffetGain, 0.1);
  S(L.ratDepth.gain, m.gearRattle, 0.15); S(L.motor.gain, m.gearMotor, 0.1);
  S(L.brakeF.frequency, m.brakeHz, 0.15); S(L.brake.gain, m.brakeWhoosh, 0.15);
  S(L.tyreF.frequency, m.tyreLP, 0.1); S(L.tyre.gain, m.tyreGain, 0.08);

  // events
  if (alive) {
    if (!p.onGround && A.boom.step(p.mach)) sonicBoom();
    if (!A.abLit && m.ab > 0.12) { A.abLit = true; abLightOff(); } else if (A.abLit && m.ab < 0.03) A.abLit = false;
    if (p.onGround && !A.prevGround && A.airT > 1.5) touchdownChirp(Math.max(0, -A.lastVs), p.speed);
    if (!p.onGround) { A.airT += dt; A.lastVs = p.vs ?? p.vel.y; } else A.airT = 0;
    if (!p.onGround && ((A.gearPrev < 0.995 && gearPos >= 0.995) || (A.gearPrev > 0.005 && gearPos <= 0.005))) thump(0.22, 300, 110);   // gear lock clunk
    if (p.onGround && _st.groundSpeed > 3) {                                                                                       // runway joints
      A.rollDist += _st.groundSpeed * dt;
      if (A.rollDist > A.nextJoint) { A.nextJoint = A.rollDist + 10 + Math.random() * 6; thump(0.04 + 0.1 * smooth(5, 70, _st.groundSpeed)); }
    }
  }
  A.prevGround = !!p.onGround; A.gearPrev = gearPos;
  updateVoices(dt);
  updateBell(dt);
}

function updateListener(dt) {
  const cam = ctx.camera; if (!cam) return;
  const e = cam.matrixWorld.elements, x = e[12], y = e[13], z = e[14], l = A.lis, L = A.ac.listener;
  if (!l.init || Math.hypot(x - l.x, y - l.y, z - l.z) > 1500 || dt <= 0) { l.vx = l.vy = l.vz = 0; l.init = true; }
  else {
    const k = 1 - Math.exp(-dt / 0.12);
    l.vx += ((x - l.x) / dt - l.vx) * k; l.vy += ((y - l.y) / dt - l.vy) * k; l.vz += ((z - l.z) / dt - l.vz) * k;
  }
  l.x = x; l.y = y; l.z = z;
  const fx = -e[8], fy = -e[9], fz = -e[10], ux = e[4], uy = e[5], uz = e[6];
  if (L.positionX) {
    S(L.positionX, x, 0.03); S(L.positionY, y, 0.03); S(L.positionZ, z, 0.03);
    // orientation is set exactly (never smoothed): interpolated forward/up vectors can pass through zero / become
    // parallel, which makes the HRTF panners emit NaN – and one NaN poisons the compressor state for good
    const t = A.t;
    L.forwardX.setValueAtTime(fx, t); L.forwardY.setValueAtTime(fy, t); L.forwardZ.setValueAtTime(fz, t);
    L.upX.setValueAtTime(ux, t); L.upY.setValueAtTime(uy, t); L.upZ.setValueAtTime(uz, t);
  } else { L.setPosition(x, y, z); L.setOrientation(fx, fy, fz, ux, uy, uz); }
}

// drone voices: N nearest live drones get a turbine whine + buzz + roar with Doppler, attenuation and air absorption
function updateVoices(dt) {
  const t = A.t, l = A.lis, cap = Math.min(MAX_VOICES, low() ? 3 : MAX_VOICES);
  if ((A.selT -= dt) <= 0) {
    A.selT = 0.25;
    const cand = [];
    for (const tg of ctx.targets) {
      if (tg.kind !== 'drone' || !tg.alive || !tg.pos) continue;
      const d2 = (tg.pos.x - l.x) ** 2 + (tg.pos.y - l.y) ** 2 + (tg.pos.z - l.z) ** 2;
      if (d2 < DRONE_RANGE * DRONE_RANGE) cand.push([d2, tg]);
    }
    cand.sort((a, b) => a[0] - b[0]);
    const want = cand.slice(0, cap).map(c => c[1]);
    for (const v of A.voices) if (v.target && !want.includes(v.target)) release(v);
    for (const tg of want) {
      if (A.voices.some(v => v.target === tg)) continue;
      const v = A.voices.find(v => !v.target && t >= v.freeAt);
      if (!v) break;
      v.target = tg; v.pitch = 0.92 + Math.random() * 0.16;
      if (!v.connected) { v.vca.connect(v.abs); v.connected = true; }
      setPos(v.pan, tg.pos.x, tg.pos.y, tg.pos.z, true);
      jump(v.vca.gain, 0);
    }
  }
  for (const v of A.voices) {
    if (!v.target) { if (v.connected && t >= v.offAt) { v.vca.disconnect(); v.connected = false; } continue; }
    const tg = v.target;
    if (!tg.alive) { release(v); continue; }
    const P = tg.pos, V = tg.vel || { x: 0, y: 0, z: 0 };
    const d = Math.hypot(P.x - l.x, P.y - l.y, P.z - l.z);
    const r = dopplerRatio(P.x, P.y, P.z, V.x, V.y, V.z, l.x, l.y, l.z, l.vx, l.vy, l.vz);
    const spd = clamp(Math.sqrt(Math.hypot(V.x, V.y, V.z) / 175), 0.75, 1.4), f = r * v.pitch * spd;
    setPos(v.pan, P.x, P.y, P.z);
    S(v.o1.frequency, 2100 * f, 0.05); S(v.bp.frequency, 2100 * f, 0.05); S(v.o2.frequency, 105 * f, 0.05);
    S(v.n.playbackRate, r, 0.05);
    S(v.abs.frequency, absorptionHz(d), 0.1);
    S(v.vca.gain, 0.85 * smooth(DRONE_RANGE, DRONE_RANGE * 0.8, d), 0.15);
  }
}
function release(v) { v.target = null; S(v.vca.gain, 0, 0.05); v.freeAt = A.t + 0.3; v.offAt = A.t + 0.5; }

// distant church bells at dusk, only low & slow near a town (subtle, rare)
const CHURCHES = [['Absam', 392], ['Hall in Tirol', 330], ['Innsbruck', 294]];
function updateBell(dt) {
  if (A.bell) {
    if ((A.bell.next -= dt) <= 0) { at(A.bell.pos, 'bell', 1, { freq: A.bell.f }); A.bell.next = 2.4 + Math.random() * 0.4; if (--A.bell.n <= 0) A.bell = null; }
    return;
  }
  if ((A.bellT -= dt) > 0 || (A.bellCheck -= dt) > 0) return;
  A.bellCheck = 1;
  const tod = ctx.timeOfDay, p = ctx.plane, w = ctx.world;
  if (!tod || !w?.place || !p.alive) return;
  const dusk = /dusk|blue/i.test(tod.name || '') || (tod.nightFactor > 0.25 && tod.nightFactor < 0.8);
  if (!dusk) return;
  const agl = p.pos.y - (w.heightAt ? w.heightAt(p.pos.x, p.pos.z) : 0);
  if (!(p.onGround || (p.speed < 120 && agl < 500))) return;
  for (const [name, f] of CHURCHES) {
    const c = w.place(name)?.p; if (!c) continue;
    const d = Math.hypot(c.x - p.pos.x, c.z - p.pos.z);
    if (d < 7000) { A.bell = { pos: { x: c.x, y: (w.heightAt?.(c.x, c.z) ?? 600) + 40, z: c.z }, f, n: 7, next: 0 }; A.bellT = 300; return; }
  }
}

// ------------------------------------------------------------------ radio callouts
const R = { gate: makeRadioGate(), queue: [], cur: null, endT: 0, bus: null, voice: undefined, timer: 0,
  speech: typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined' && !/[?&]novoice\b/.test(globalThis.location?.search || '') };
function radioBus() {
  if (R.bus || !A.ac) return R.bus;
  const ac = A.ac, hp = F('highpass', 420, 0.7), bp = F('peaking', 1900, 1.2), lp = F('lowpass', 3200, 0.8), sh = ac.createWaveShaper();
  bp.gain.value = 6; sh.curve = radioCurve(256, 3.5); sh.oversample = '2x';
  R.bus = G(0.55); hp.connect(bp).connect(sh).connect(lp).connect(R.bus).connect(A.fx);
  R.in = hp; return R.bus;
}
function pickVoice() {
  if (R.voice !== undefined || !R.speech) return R.voice;
  const vs = speechSynthesis.getVoices(); if (!vs.length) return null;   // not loaded yet: try again next callout
  R.voice = vs.find(v => /^en[-_](US|GB)/i.test(v.lang) && /male|daniel|alex|fred|google uk english male/i.test(v.name)) || vs.find(v => /^en/i.test(v.lang)) || null;
  return R.voice;
}
function radioPlay(kind) {
  const r = RADIO[kind]; R.cur = kind;
  ctx.radioCaption = { text: r.caption, kind, at: performance.now() };
  let dur = 0.12;
  if (A.ac && A.on) {
    const t0 = A.ac.currentTime + 0.01; radioBus();
    // squelch open, static bed, tone pattern
    noiseShot(A.white, 'highpass', 2600, 0.7, 0.5, 0.05, t0, R.in, 0.002);
    let t = t0 + 0.07;
    for (const [f, d] of r.beeps) { oscShot('square', f, f, 0.16, d, t, R.in, 0.004); t += d + 0.035; }
    dur = t - t0 + 0.05;
  }
  const close = extra => {
    if (A.ac && A.on) {
      const t = A.ac.currentTime + 0.02;
      noiseShot(A.white, 'bandpass', 1800, 0.6, 0.35, 0.12, t, R.in, 0.002);   // squelch tail ("kshh")
    }
    R.endT = performance.now() + (extra || 0) * 1000;
  };
  // static hiss under the transmission (stopped at the squelch close)
  let hiss = null;
  if (A.ac && A.on) {
    const ac = A.ac, src = ac.createBufferSource(), gn = ac.createGain(), f = ac.createBiquadFilter();
    src.buffer = A.white; src.loop = true; f.type = 'bandpass'; f.frequency.value = 2200; f.Q.value = 0.5; gn.gain.value = 0.035;
    src.connect(f).connect(gn).connect(R.in); src.start(); hiss = { src, gn };
  }
  const stopHiss = () => { if (hiss && A.ac) { const t = A.ac.currentTime; hiss.gn.gain.setTargetAtTime(0, t, 0.03); hiss.src.stop(t + 0.2); hiss = null; } };
  const voice = R.speech && A.on && A.ac ? pickVoice() : null;
  clearTimeout(R.timer);
  if (R.speech && A.on && A.ac) {
    R.timer = setTimeout(() => {
      try {
        const u = new SpeechSynthesisUtterance(r.say);
        if (voice) u.voice = voice;
        u.lang = voice?.lang || 'en-US'; u.rate = 1.2; u.pitch = 0.8; u.volume = 0.85;
        let done = false; const end = () => { if (done) return; done = true; stopHiss(); close(0.15); R.cur = null; radioNext(); };
        u.onend = end; u.onerror = end;
        R.timer = setTimeout(end, 2600);   // some engines never fire onend
        speechSynthesis.speak(u);
      } catch (e) { stopHiss(); close(0.15); R.cur = null; radioNext(); }
    }, dur * 1000);
  } else {
    R.timer = setTimeout(() => { stopHiss(); close(0.1); R.cur = null; radioNext(); }, dur * 1000);
  }
}
function radioNext() {
  if (R.cur || !R.queue.length) return;
  const g = ctx.game;
  if (g?.paused) { R.queue.length = 0; return; }   // no stale callouts after the pause menu
  radioPlay(R.queue.shift());
}
export function radio(kind) {
  const r = RADIO[kind];
  if (!r || !R.gate(kind, performance.now() / 1000)) return false;
  if (R.cur && RADIO[R.cur].pri < r.pri) {   // pre-empt (missile warning cuts off a "Fox Two")
    clearTimeout(R.timer); if (R.speech) try { speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    R.cur = null; R.queue = R.queue.filter(k => RADIO[k].pri >= r.pri);
    R.queue.unshift(kind);
  } else if (R.queue.length < 3) R.queue.push(kind);
  radioNext();
  return true;
}

ctx.audio = {
  burst, tone, at, radio, duck: (a, w) => duck(a, w), sonicBoom,
  get master() { return A.master; }, get ac() { return A.ac; }, get on() { return A.on; },
  debug: () => ({ state: A.ac?.state, spool: A.spool, mix: A.m, voices: A.voices.map(v => !!v.target), shots: A.shots.length, boomArmed: A.boom.armed, bell: !!A.bell }),
};
