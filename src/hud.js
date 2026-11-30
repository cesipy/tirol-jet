// 2D HUD canvas, stats panel (instrument cluster), place labels, moving-map minimap.
// Look: warm amber phosphor with a thin dark halo (legible over a bright sunset sky, no canvas shadows/filters).
// Cost: the HUD canvas is redrawn every frame, but with a capped backing store (ctx.quality.hudPixelRatio); the place labels
// (~30 Hz) and the moving map (~25 Hz) are updated less often, and the DOM is only written when a value actually changed.
import { ctx, THREE, DEG } from './ctx.js';
const $ = id => document.getElementById(id);
const hud = $('hud'), hx = hud.getContext('2d');
const mini = $('minimap'), mx = mini.getContext('2d'), miniBase = document.createElement('canvas');
const statsEl = $('stats'), missionEl = $('mission'), labelsEl = $('labels'), menuEl = $('menu');
const domZoneEls = [statsEl, missionEl, $('msg'), $('warn')];   // cluster, mission banner, start text, master caution
const MSZ = mini.width / 2;                       // CSS size of the round moving map (canvas is 2x for sharpness)
mini.style.width = mini.style.height = MSZ + 'px';
miniBase.width = mini.width; miniBase.height = mini.height;

const FONT = '"Big Shoulders Display", "Arial Narrow", sans-serif';
const AMB = '#FFD891', AMB_DIM = 'rgba(255,216,145,0.5)', HALO = 'rgba(24,12,4,0.55)', RED = '#FF5A48', BOX = 'rgba(12,21,39,0.62)';
const CREAM = '#E6DCC4', NIGHT = '#0C1527', BRASS = '#C9A45C';
// shared look for modules that draw on the HUD via ctx.hudHooks / miniHooks
ctx.hudStyle = { font: FONT, amber: AMB, amberDim: AMB_DIM, red: RED, halo: HALO, box: BOX, cream: CREAM, night: NIGHT, brass: BRASS };

// orthophoto for the moving map, toned like an old litho print (warm, slightly darkened). Done once.
export function setMiniImage(img) {
  const W = 1600;
  miniBase.width = W; miniBase.height = Math.round(W * img.height / img.width);
  const g = miniBase.getContext('2d');
  g.drawImage(img, 0, 0, miniBase.width, miniBase.height);
  g.globalCompositeOperation = 'multiply'; g.fillStyle = '#d9c49a'; g.fillRect(0, 0, miniBase.width, miniBase.height);
  g.globalCompositeOperation = 'source-over'; g.fillStyle = 'rgba(12,21,39,0.28)'; g.fillRect(0, 0, miniBase.width, miniBase.height);
}

// The HUD canvas is cleared and redrawn every frame, so its backing store is capped: devicePixelRatio, but at most
// ctx.quality.hudPixelRatio (perf.js: 1 / 1.5 / 2). The CSS size stays innerWidth x innerHeight (the browser scales it up).
const hudRatio = () => Math.min(window.devicePixelRatio || 1, ctx.quality?.hudPixelRatio ?? 1.5);
let hudR = 1, qualityHooked = false;
function hookQuality() {   // perf.js is evaluated after this module: ctx.onQualityChange only exists from the first resize on
  if (qualityHooked || !Array.isArray(ctx.onQualityChange)) return;
  qualityHooked = true;
  ctx.onQualityChange.push(() => { if (hudRatio() !== hudR) resizeHud(); });
}
export function resizeHud() {
  hudR = hudRatio();
  hud.width = Math.max(1, Math.round(innerWidth * hudR)); hud.height = Math.max(1, Math.round(innerHeight * hudR));
  hud.style.width = innerWidth + 'px'; hud.style.height = innerHeight + 'px';
  zDirty = true; hookQuality();
}

// fixed-rate scheduler for the slower parts: due(t, now, period ms) is true when a run is due. It tolerates half a frame, so
// 30 Hz is every 2nd frame at 60 fps (and every frame at the 30 fps cap) instead of drifting to every 3rd. t.dt = ms since the last run
const due = (t, now, period) => {
  const fdt = Math.min(50, Math.max(4, now - t.call)); t.call = now;
  if (now + fdt * 0.5 < t.next) return false;
  t.next = Math.max(t.next + period, now - period);   // never try to catch up more than one period
  t.dt = now - t.run; t.run = now;
  return true;
};
const sched = () => ({ next: 0, call: 0, run: 0, dt: 0 });
const lblSched = sched(), miniSched = sched();

const camSpace = new THREE.Vector3(), sp = new THREE.Vector3();
// allocation-free projection of a world point to the screen (CSS px), written into o (the per-frame callers reuse one object)
function project(p, o) {
  const camera = ctx.camera;
  camSpace.copy(p).applyMatrix4(camera.matrixWorldInverse);
  sp.copy(camSpace).applyMatrix4(camera.projectionMatrix);   // = sp.copy(p).project(camera), without repeating the view transform
  o.x = (sp.x + 1) / 2 * innerWidth; o.y = (1 - sp.y) / 2 * innerHeight;
  o.behind = camSpace.z > 0; o.cx = camSpace.x; o.cy = -camSpace.y; o.dist = camSpace.length();
  return o;
}
const scr = { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 };   // scratch for drawHUD
// screen position (CSS px) of a world point. behind = behind camera. cx/cy = camera-space direction (for edge arrows)
export function toScreen(p) { return project(p, { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 }); }
ctx.toScreen = toScreen;

// moving map: north up, centred on the plane. toMini maps world -> minimap CSS px (hooks draw in that space)
const MR = MSZ / 2, MAP_R = MR - 15, RANGE = 8000;   // map radius in px, metres from centre to map edge
let mcx = 0, mcz = 0;
const RANGE_TXT = `${RANGE / 2000} KM`;
const toMini = p => [MR + (p.x - mcx) * MAP_R / RANGE, MR + (p.z - mcz) * MAP_R / RANGE];

const clean = n => n.replace(/^[▲✈] /, '').replace(/ \d+ m$/, '');

// ---- HUD layout shared by the drawing code below and by the label keep-out zones (CSS px)
const HDG_Y = 42, HDG_PPD = 4.4;                                          // heading tape: baseline y, pixels per degree
const hdgHalfW = w => Math.min(240, w * 0.19);                            // ... half length
const tapeOffset = w => THREE.MathUtils.clamp(w * 0.25, 200, 400);        // speed / altitude spine: distance from the centre line
const tapeHalfH = h => Math.min(140, h * 0.14);                           // ... half height (the spines are centred on h / 2)
const RD_W = 62, RD_TIP = 9;                                              // speed / altitude readout box: width, pointer length

// ---- keep-out zones for the 3D place labels: a label whose screen box touches an instrument fades out. The tapes come from
// the layout above (+ room for their captions); the cluster, banners and moving map are DOM elements and are measured; the
// RWR + wind dial column above the map (threats.js / environment.js), the kill feed (combat.js, top right) and the missile HUD
// (ctx.missiles, missiles.js: target list, status line, a box around every target) are derived from what those modules draw.
// Labels also fade near the gun cross / flight-path marker and (most of them) during an engagement. All of it runs at the label rate.
const zTape = new Float64Array(12);   // 3 rects (heading, speed, altitude): x0 y0 x1 y1
const zMsl = new Float64Array(8);     // 2 rects drawn by missiles.js: target list (left edge), weapon status line (bottom centre)
const zDom = new Float64Array(16);    // measured rects (instrument cluster, mission banner, start text, master caution)
const zMod = new Float64Array(8);     // module rects: RWR / wind column above the map, combat kill feed (rebuilt every label update)
const zTgt = new Float64Array(4 * 40);   // target boxes + their captions on screen (rebuilt with every label update)
const zMap = new Float64Array(4);     // round moving map: centre x, y, radius, top edge
const zBox = new Float64Array(4);     // the screen box being tested (x0 y0 x1 y1); typed array: no numbers get boxed per call
const sight = { g: false, gx: 0, gy: 0, f: false, fx: 0, fy: 0 };   // gun cross + flight-path marker as last drawn by drawHUD
const scrT = { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 };   // scratch for the target boxes
let nDom = 0, nMod = 0, nTgt = 0, mapOn = false, zDirty = true, zW = 0, zH = 0, domT = -1e9, menuWas = false, engT = 0;
const TGT_RANGE2 = 10000 * 10000;     // missiles.js LIST_RANGE: targets inside it carry a box
const SIGHT_R0 = 60, SIGHT_R1 = 140, SIGHT_MIN = 0.1;   // labels fade between 140 px and 60 px from the gun cross / flight-path marker
const ENG_FADE = 0.12, ENG_FADE_BIG = 0.3, ENG_HOLD = 2.5;   // opacity left during an engagement (towns a little more); hold time (s)
const MAX_LABELS = 7, MAX_LABELS_ENG = 3;                 // labels on screen at once (calm flight / engagement)
const FIGHT = m => m === 'free' || m === 'combat';        // modes in which threats.js draws the RWR
function layoutTapeZones(w, h) {
  const cx = w / 2, cy = h / 2, hw = hdgHalfW(w), off = tapeOffset(w), H = tapeHalfH(h), xs = cx - off, xa = cx + off, z = zTape;
  // heading tape: ticks, numerals, beacon codes, the readout box above
  z[0] = cx - hw - 6; z[1] = HDG_Y - 36; z[2] = cx + hw + 6; z[3] = HDG_Y + 34;
  // speed tape: numerals + KM/H, Mach, g captions to the left (A/B caption below), readout box to the right
  z[4] = xs - 92; z[5] = cy - H - 62; z[6] = xs + RD_TIP + RD_W + 6; z[7] = cy + H + 28;
  // altitude tape: readout box to the left, numerals + ALT, R, VS captions to the right
  z[8] = xa - RD_TIP - RD_W - 6; z[9] = cy - H - 62; z[10] = xa + 74; z[11] = cy + H + 8;
  // missiles.js: target list panel (x 8..166, y 0.42h - 16, up to 6 rows) and the "MSL n/n STATUS" line + reload bar above the cluster
  const y0 = Math.round(h * 0.42), m = zMsl;
  m[0] = 6; m[1] = y0 - 18; m[2] = 170; m[3] = y0 + 106;
  m[4] = cx - 86; m[5] = h - 90; m[6] = cx + 86; m[7] = h - 52;
}
function readDomZones() {   // layout reads: only a few times per second (and on resize / menu / font changes)
  nDom = 0;
  for (let i = 0; i < domZoneEls.length; i++) {
    const r = domZoneEls[i]?.getBoundingClientRect(); if (!r) continue;
    if (r.width > 0 && r.height > 0) { zDom[nDom++] = r.left - 6; zDom[nDom++] = r.top - 6; zDom[nDom++] = r.right + 6; zDom[nDom++] = r.bottom + 6; }
  }
  const m = mini.getBoundingClientRect();
  mapOn = m.width > 0 && m.height > 0;
  if (mapOn) { zMap[0] = m.left + m.width / 2; zMap[1] = m.top + m.height / 2; zMap[2] = Math.max(m.width, m.height) / 2 + 8; zMap[3] = m.top; }
}
// RWR (threats.js, centred above the map) + wind dial (environment.js, just above the map), and the kill feed / combo /
// FEIND lines combat.js stacks in the top-right corner. Cheap: a few numbers, no layout reads.
function buildModuleZones(w, game) {
  nMod = 0;
  if (mapOn) {
    const rw = ctx.threats?.rwrRect, rwr = FIGHT(game.mode) && rw && rw.r > 0;
    const hw = Math.max(rwr ? rw.r : 0, 30) + 10, top = rwr ? Math.min(rw.y - rw.r - 10, zMap[3] - 76) : zMap[3] - 76;
    zMod[0] = zMap[0] - hw; zMod[1] = top; zMod[2] = zMap[0] + hw; zMod[3] = zMap[3]; nMod = 4;
  }
  if (game.mode === 'combat') {
    const F = ctx.combat?.feed; let n = 0;
    if (F) for (let i = 0; i < F.length; i++) if (F[i].t <= 6) n++;
    zMod[nMod] = w - 300; zMod[nMod + 1] = 10; zMod[nMod + 2] = w; zMod[nMod + 3] = 34 + 21 * n + 40; nMod += 4;
  }
}
// an engagement: a lock in progress / held, own or enemy missiles in the air, an RWR lock, a salvo, the gun pipper, the kill cam
// or a fresh kill-feed line. Held for ENG_HOLD s afterwards, so labels do not pop back between two shots.
function engagedNow(lk, game) {
  if (lk && lk.tgt && (lk.vis || lk.locked)) return true;
  if (ctx.salvo?.active || ctx.gunLead?.valid) return true;
  const M = ctx.missiles?.missiles;
  if (M) for (let i = 0; i < M.length; i++) if (M[i].alive) return true;
  const T = ctx.threats;
  if (T && FIGHT(game.mode)) {
    const E = T.missiles; if (E) for (let i = 0; i < E.length; i++) if (E[i].alive && E[i].guided) return true;
    const R = T.emitters; if (R) for (let i = 0; i < R.length; i++) if (R[i].state === 'lock' || R[i].state === 'launch') return true;
  }
  const C = ctx.combat;
  if (game.mode === 'combat' && C) {
    if (C.killCam?.on) return true;
    const F = C.feed; if (F) for (let i = 0; i < F.length; i++) if (F[i].t < 2.5) return true;
  }
  return false;
}
// the boxes missiles.js draws around targets (+ the numbers / ranges / lock text next to them; bombs.js ground sites carry a marker
// above the target), from the same formulas; the selected target gets the larger lock reticle. Returns nothing: fills zTgt / nTgt.
function buildTargetZones(w, h, lk) {
  nTgt = 0;
  const plane = ctx.plane, T = ctx.targets, sel = lk ? lk.tgt : null, focal = (h / 2) / Math.tan(ctx.camera.fov * DEG / 2);
  if (!T) return;
  for (let i = 0; i < T.length && nTgt + 4 <= zTgt.length; i++) {
    const t = T[i];
    if (!t.alive || !t.pos || t.pos.distanceToSquared(plane.pos) > TGT_RANGE2) continue;
    const s = project(t.pos, scrT), k = nTgt, onScr = !s.behind && s.x > 0 && s.x < w && s.y > 0 && s.y < h;
    if (t === sel) {
      if (onScr) {   // brackets / lock box, "DRONE 15.5 KM" / "LOCK 15.50 KM" above, status below, the locking diamond (up to 70 px)
        const r = Math.max(10, t.radius * focal / s.dist * 1.3) + 5, R = Math.max(r + 9, lk.vis && !lk.locked ? 70 : 0), hw = Math.max(R, 56);
        zTgt[k] = s.x - hw; zTgt[k + 1] = s.y - R - 32; zTgt[k + 2] = s.x + hw; zTgt[k + 3] = s.y + R + 22; nTgt += 4;
      } else {       // off-screen: arrow on the screen edge + distance next to it
        let dx = s.cx, dy = s.cy; const L = Math.hypot(dx, dy);
        if (L < 1e-3) { dx = 0; dy = 1; } else { dx /= L; dy /= L; }
        const m = Math.min((w / 2 - 50) / Math.max(Math.abs(dx), 1e-6), (h / 2 - 50) / Math.max(Math.abs(dy), 1e-6)), ax = w / 2 + dx * m, ay = h / 2 + dy * m;
        zTgt[k] = ax - 58; zTgt[k + 1] = ay - 32; zTgt[k + 2] = ax + 58; zTgt[k + 3] = ay + 32; nTgt += 4;
      }
    } else if (onScr) {
      const r = Math.max(6, t.radius * focal / s.dist * 1.2), ground = t.kind === 'ground';
      zTgt[k] = s.x - Math.max(r + 4, ground ? 32 : 16); zTgt[k + 1] = s.y - (ground ? Math.max(r + 8, 44) : r + 8);
      zTgt[k + 2] = s.x + Math.max(r + 26, ground ? 32 : 0); zTgt[k + 3] = s.y + r + 18; nTgt += 4;
    }
  }
}
function rectsHit(z, n) {
  const x0 = zBox[0], y0 = zBox[1], x1 = zBox[2], y1 = zBox[3];
  for (let i = 0; i < n; i += 4) if (x0 < z[i + 2] && x1 > z[i] && y0 < z[i + 3] && y1 > z[i + 1]) return true;
  return false;
}
function inZone(tapes, msl) {   // does zBox touch any active zone? (only asked while the menu is closed)
  if (tapes && rectsHit(zTape, 12)) return true;
  if (msl && (rectsHit(zMsl, 8) || rectsHit(zTgt, nTgt))) return true;
  if (rectsHit(zDom, nDom) || rectsHit(zMod, nMod)) return true;
  if (!mapOn) return false;
  const dx = Math.min(Math.max(zMap[0], zBox[0]), zBox[2]) - zMap[0], dy = Math.min(Math.max(zMap[1], zBox[1]), zBox[3]) - zMap[1];   // nearest point of the box
  return dx * dx + dy * dy < zMap[2] * zMap[2];
}
function sightDist() {   // distance (px) from the gun cross / flight-path marker to zBox
  let d2 = 1e18;
  if (sight.g) { const dx = Math.max(zBox[0] - sight.gx, 0, sight.gx - zBox[2]), dy = Math.max(zBox[1] - sight.gy, 0, sight.gy - zBox[3]); d2 = dx * dx + dy * dy; }
  if (sight.f) { const dx = Math.max(zBox[0] - sight.fx, 0, sight.fx - zBox[2]), dy = Math.max(zBox[1] - sight.fy, 0, sight.fy - zBox[3]); d2 = Math.min(d2, dx * dx + dy * dy); }
  return Math.sqrt(d2);
}

// ---- place labels (DOM). Moved with transform only; styles are written when the value changed. Declutter: labels are sorted by
// priority (towns > peaks > airport > villages, then nearer; a label already on screen keeps a small bonus, so two similar labels
// do not swap places every update) and claim their screen box in that order; a label whose box is taken, or beyond the
// MAX_LABELS budget, fades out. Range: villages ~12 km, towns ~15 km, peaks and Innsbruck ~24 km, each with a soft fade.
// Every opacity change is eased (fast out of an instrument, gentle in), so nothing flickers.
const PRIO = { big: 0, peak: 1 };
let LB = [], vis = [], pbox = new Float64Array(0), lblW = true;   // label records (parallel to world.places), visible subset, claimed boxes
document.fonts?.addEventListener?.('loadingdone', () => { lblW = true; zDirty = true; });
export function initLabels() {
  LB = [];
  for (const p of ctx.world.places) {
    const el = p.el = document.createElement('div');
    el.className = 'lbl ' + (p.cls || '');
    const m = p.n.match(/^▲ (.+?) (\d+) m$/), apt = p.n.startsWith('✈ ');
    if (m) el.innerHTML = `<span class="nm"><span class="tri">▲</span>${m[1]}</span><span class="el">${Number(m[2]).toLocaleString('de-AT')} m</span>`;
    else if (apt) { el.classList.add('apt'); el.innerHTML = `<span class="nm"><span class="ic">✈</span>${p.n.slice(2)}</span>`; }
    else el.innerHTML = `<span class="nm">${p.n}</span>`;
    el.style.cssText = 'display:none;left:0;top:0;will-change:transform,opacity';   // positioned by transform only (see updateLabels)
    labelsEl.appendChild(el);
    const prio = PRIO[p.cls] ?? (apt ? 2 : 3), far = p.cls === 'peak' || p.n === 'Innsbruck' ? 24000 : p.cls === 'big' || apt ? 15000 : 12000;
    LB.push({
      p, el, prio, far, near: far * 0.7,   // distance fade: full opacity up to `near`, gone at `far`
      s: { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 }, k: 0, lw: 0, lh: 0,
      shown: false, hv: 0,                          // displayed / eased 0..1 opacity factor
      tx: NaN, ty: NaN, op: -1,                     // what the DOM currently holds
    });
  }
  vis = new Array(LB.length).fill(null); pbox = new Float64Array(LB.length * 4); lblW = true;
}
function measureLabels() {   // measure once (and again after web fonts arrive); all in one layout pass
  for (let i = 0; i < LB.length; i++) LB[i].el.style.display = 'block';
  for (let i = 0; i < LB.length; i++) { const L = LB[i]; L.lw = L.p.lw = L.el.offsetWidth; L.lh = L.p.lh = L.el.offsetHeight; L.shown = true; }
  lblW = false;
}
const hideLabel = L => { L.hv = 0; if (L.shown) { L.el.style.display = 'none'; L.shown = false; } };
export function updateLabels() {
  const now = performance.now();
  if (!due(lblSched, now, 1000 / 30)) return;
  const dt = Math.min(0.25, lblSched.dt / 1000);
  if (lblW) measureLabels();
  const w = innerWidth, h = innerHeight, game = ctx.game, plane = ctx.plane, dpr = window.devicePixelRatio || 1;
  // which instruments are on screen: the HUD is hidden while the menu is open; the tapes are drawn while flying
  const menuOpen = menuEl.style.display === 'flex', domUp = !menuOpen, tapesUp = domUp && !!game.mode && !!plane?.alive;
  if (menuOpen !== menuWas) { menuWas = menuOpen; zDirty = true; }
  if (w !== zW || h !== zH) { zW = w; zH = h; layoutTapeZones(w, h); zDirty = true; }
  if (domUp && (zDirty || now - domT > 250)) { readDomZones(); domT = now; zDirty = false; }
  if (domUp && game.mode) buildModuleZones(w, game); else nMod = 0;
  // missile HUD (ctx.missiles): its target boxes, list and status line are keep-out zones
  const lk = ctx.missiles?.lock, msl = tapesUp && !!lk && !game.paused;
  if (msl) buildTargetZones(w, h, lk); else nTgt = 0;
  if (tapesUp && !game.paused && engagedNow(lk, game)) engT = ENG_HOLD; else engT = Math.max(0, engT - dt);
  const engaged = engT > 0 && tapesUp, budget = engaged ? MAX_LABELS_ENG : MAX_LABELS;
  const sights = tapesUp && (sight.g || sight.f);   // gun cross / flight-path marker on screen
  const kOut = 1 - Math.exp(-dt / 0.08), kIn = 1 - Math.exp(-dt / 0.2);   // quick fade out, gentler fade back in
  // project + cull, then sort by priority (insertion sort: the order barely changes from one update to the next)
  let nv = 0;
  for (let i = 0; i < LB.length; i++) {
    const L = LB[i], s = project(L.p.p, L.s);
    if (s.behind || s.dist > L.far || s.x < -100 || s.x > w + 100 || s.y < -30 || s.y - L.lh > h + 30) hideLabel(L);
    else { L.k = L.prio * 1e6 + s.dist - (L.hv > 0.5 ? 2500 : 0); vis[nv++] = L; }
  }
  for (let i = 1; i < nv; i++) { const L = vis[i]; let j = i - 1; for (; j >= 0 && vis[j].k > L.k; j--) vis[j + 1] = vis[j]; vis[j + 1] = L; }
  let np = 0, nOn = 0;
  for (let i = 0; i < nv; i++) {
    const L = vis[i], s = L.s, sx = s.x, sy = s.y;
    const x0 = sx - L.lw / 2 - 4, x1 = sx + L.lw / 2 + 4, y0 = sy - L.lh - 2, y1 = sy - 14;
    // clear of the instruments, target boxes and the sight? Tested for the text box and for the leader line down to the anchor.
    // hit = touches an instrument / target box (fades out completely); sd = distance to the gun cross / flight-path marker.
    let hit = false, sd = 1e9;
    if (domUp) {
      for (let part = 0; part < 2; part++) {
        if (part === 0) { zBox[0] = x0; zBox[1] = y0; zBox[2] = x1; zBox[3] = y1; } else { zBox[0] = sx - 4; zBox[1] = y1; zBox[2] = sx + 4; zBox[3] = sy; }
        if (!hit && inZone(tapesUp, msl)) hit = true;
        if (sights) { const d = sightDist(); if (d < sd) sd = d; }
      }
    }
    // how much of the label may stay visible: distance fade x sight fade
    let f = s.dist > L.near ? 1 - (s.dist - L.near) / (L.far - L.near) : 1;
    if (sights) f *= SIGHT_MIN + (1 - SIGHT_MIN) * Math.min(1, Math.max(0, (sd - SIGHT_R0) / (SIGHT_R1 - SIGHT_R0)));
    if (hit) f = 0;
    else if (f > 0.3) {   // visible enough to count: claim the box (labels faded by range / the sight claim no space)
      let clash = nOn >= budget;
      for (let j = 0; !clash && j < np; j += 4) if (x0 < pbox[j + 2] && x1 > pbox[j] && y0 < pbox[j + 3] && y1 > pbox[j + 1]) clash = true;
      if (clash) f = 0;
      else { pbox[np] = x0; pbox[np + 1] = y0; pbox[np + 2] = x1; pbox[np + 3] = y1; np += 4; nOn++; }
    }
    if (engaged) f = Math.min(f, L.prio === 0 ? ENG_FADE_BIG : ENG_FADE);
    L.hv += (f - L.hv) * (f < L.hv ? kOut : kIn);
    if (L.hv < 0.02 && f < 0.02) { hideLabel(L); continue; }
    if (!L.shown) { L.el.style.display = 'block'; L.shown = true; }
    const tx = Math.round((sx - L.lw / 2) * dpr) / dpr, ty = Math.round((sy - L.lh) * dpr) / dpr;   // device-pixel aligned: crisp text
    if (tx !== L.tx || ty !== L.ty) { L.tx = tx; L.ty = ty; L.el.style.transform = `translate3d(${tx}px,${ty}px,0)`; }
    const o = Math.round(L.hv * 50) / 50;
    if (o !== L.op) { L.op = o; L.el.style.opacity = o; }
  }
}

// ---- drawing helpers: every line/glyph gets a dark halo underneath, then amber on top.
// Line weights: LW_THIN = spines, minor ticks, secondary rings; LW = ticks, boxes, symbols; LW_SIGHT = gun cross, flight-path
// marker, heading caret. Minor ticks are drawn in a lighter amber; only the primary readouts use the heavy (800) weight.
const LW_THIN = 1, LW = 1.3, LW_SIGHT = 1.5;
const AMB_MINOR = 'rgba(255,216,145,0.6)';
const FONTS = new Map();   // font strings, built once per weight/size (no template string per draw call)
function fnt(wt, px) { const k = wt * 1000 + px; let f = FONTS.get(k); if (f === undefined) FONTS.set(k, f = `${wt} ${px}px ${FONT}`); return f; }
// values drawn every frame: the string is only rebuilt when the shown (rounded) value changes, so a steady HUD allocates nothing
const memo = () => ({ v: NaN, s: '' });
function num(m, v, make) { if (v !== m.v) { m.v = v; m.s = make(v); } return m.s; }
const NUMS = new Map();    // tape / ladder numerals (small set of integers)
function numS(v) { let t = NUMS.get(v); if (t === undefined) { t = String(v); if (NUMS.size < 4000) NUMS.set(v, t); } return t; }
const HDG_NUM = Array.from({ length: 36 }, (_, i) => String(i).padStart(2, '0'));
const pad3 = v => String(v).padStart(3, '0'), mkMach = v => `M ${(v / 100).toFixed(2)}`, mkG = v => `${(v / 10).toFixed(1)} g`;
const mkR = v => `R ${v}`, mkVS = v => `VS ${v >= 0 ? '+' : '−'}${Math.abs(v)}`, mkKm2 = v => (v / 100).toFixed(2), mkRadio = t => `◂ ${t} ▸`;
const mHdg = memo(), mSpd = memo(), mAlt = memo(), mMach = memo(), mG = memo(), mR = memo(), mVS = memo(), mGun = memo(), mRadio = memo();
function ink(lw = LW, col = AMB) { hx.lineWidth = lw + 2.4; hx.strokeStyle = HALO; hx.stroke(); hx.lineWidth = lw; hx.strokeStyle = col; hx.stroke(); }
function txt(s, x, y, col = AMB) { hx.lineWidth = 3; hx.strokeStyle = HALO; hx.strokeText(s, x, y); hx.fillStyle = col; hx.fillText(s, x, y); }
function box(x0, y0, x1, y1, tipX, tipY) {   // readout box; optional pointer tip
  hx.beginPath();
  if (tipX === undefined) hx.rect(x0, y0, x1 - x0, y1 - y0);
  else if (tipX > x1) { hx.moveTo(x0, y0); hx.lineTo(x1, y0); hx.lineTo(tipX, tipY); hx.lineTo(x1, y1); hx.lineTo(x0, y1); hx.closePath(); }
  else { hx.moveTo(x1, y0); hx.lineTo(x0, y0); hx.lineTo(tipX, tipY); hx.lineTo(x0, y1); hx.lineTo(x1, y1); hx.closePath(); }
  hx.fillStyle = BOX; hx.fill(); ink(LW);
}
const fade = (d, span) => Math.max(0, 1 - Math.pow(Math.abs(d) / span, 4));
const tmpV = new THREE.Vector3();

// bearings shown on the heading tape (short codes, like a nav display)
const BEACONS = [['Innsbruck Airport', 'LOWI'], ['Innsbruck', 'IBK'], ['Absam', 'ABS'], ['Gnadenwald', 'GNW'], ['Hall in Tirol', 'HALL']];
let beaconPl = null;   // BEACONS resolved to world places (they never change): [{ p, code }]

const USED = [], CARDINAL = { 0: 'N', 90: 'E', 180: 'S', 270: 'W' };
function headingTape(w, hdg, plane) {
  const cx = w / 2, y = HDG_Y, HW = hdgHalfW(w), PPD = HDG_PPD, span = HW / PPD;
  hx.textAlign = 'center'; hx.textBaseline = 'alphabetic';
  // place bearings (drawn first so the readout box sits on top)
  hx.font = fnt(700, 12);
  const used = USED; used.length = 0;
  if (!beaconPl) beaconPl = BEACONS.map(([name, code]) => ({ pl: ctx.world.place(name), code })).filter(b => b.pl);
  for (let i = 0; i < beaconPl.length; i++) {
    const pl = beaconPl[i].pl, code = beaconPl[i].code;
    let d = (Math.atan2(pl.p.x - plane.pos.x, -(pl.p.z - plane.pos.z)) / DEG - hdg + 540) % 360 - 180;
    if (Math.abs(d) > span) continue;
    const x = cx + d * PPD; hx.globalAlpha = fade(d, span);
    hx.beginPath(); hx.moveTo(x - 4, y - 8); hx.lineTo(x + 4, y - 8); hx.lineTo(x, y - 2); hx.closePath();
    hx.fillStyle = RED; hx.fill();
    let free = Math.abs(d) > 8; for (let k = 0; free && k < used.length; k++) if (Math.abs(used[k] - x) <= 30) free = false;   // codes stay 30 px apart
    if (free) { used.push(x); txt(code, x, y - 11, RED); }
  }
  hx.font = fnt(600, 13);
  for (let a = Math.ceil((hdg - span) / 5) * 5; a <= hdg + span; a += 5) {
    const x = cx + (a - hdg) * PPD, n = ((a % 360) + 360) % 360;
    hx.globalAlpha = fade(a - hdg, span);
    hx.beginPath(); hx.moveTo(x, y); hx.lineTo(x, y + (n % 10 ? 5 : 10)); if (n % 10) ink(LW_THIN, AMB_MINOR); else ink(LW);
    if (n % 10 === 0) {
      const lab = CARDINAL[n];
      if (lab) { hx.font = fnt(800, 16); txt(lab, x, y + 27, n === 0 ? RED : AMB); hx.font = fnt(600, 13); }
      else txt(HDG_NUM[n / 10], x, y + 25);
    }
  }
  hx.globalAlpha = 1;
  // current heading: caret + box above the tape
  hx.beginPath(); hx.moveTo(cx - 6, y - 7); hx.lineTo(cx, y - 1); hx.lineTo(cx + 6, y - 7); ink(LW_SIGHT);
  box(cx - 27, y - 32, cx + 27, y - 9);
  hx.font = fnt(800, 19); txt(num(mHdg, Math.round(hdg) % 360, pad3), cx, y - 13.5);
}

// vertical tape: side -1 = ticks/labels to the left of the spine (speed), +1 = to the right (altitude)
function vTape(x, cy, val, minor, major, ppu, side, H) {
  const span = H / ppu;
  hx.textAlign = side < 0 ? 'right' : 'left'; hx.textBaseline = 'middle'; hx.font = fnt(600, 13);
  hx.beginPath(); hx.moveTo(x, cy - H); hx.lineTo(x, cy + H); ink(LW_THIN, AMB_DIM);
  for (let v = Math.ceil((val - span) / minor) * minor; v <= val + span; v += minor) {
    if (v < 0) continue;
    const y = cy - (v - val) * ppu, mj = v % major === 0;
    hx.globalAlpha = fade(v - val, span);
    hx.beginPath(); hx.moveTo(x, y); hx.lineTo(x + side * (mj ? 11 : 5), y); if (mj) ink(LW); else ink(LW_THIN, AMB_MINOR);
    if (mj && Math.abs(y - cy) > 16) txt(numS(v), x + side * 16, y);
  }
  hx.globalAlpha = 1;
}
function readout(x, cy, side, str) {
  const bw = RD_W, tip = RD_TIP, x0 = side < 0 ? x - tip - bw : x + tip, x1 = x0 + bw;
  box(x0, cy - 13, x1, cy + 13, x, cy);
  hx.font = fnt(800, 20); hx.textAlign = 'center'; hx.textBaseline = 'middle'; txt(str, (x0 + x1) / 2, cy + 1);
}

// ---- combat polish overlays (data from weapons.js ctx.salvo / ctx.gunLead, bombs.js ctx.bombs.ccip, effects.js ctx.eject,
// audio.js ctx.radioCaption)
const scrC = { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 };
const ringV = new THREE.Vector3();
let gSus = 0, vigNow = 0, polishT = 0;
// tunnel vision: builds up after ~1 s above 7 g, fades within ~1.5 s once the pull eases. Drawn first, under the HUD lines.
function drawVignette(w, h, plane, game, dt) {
  const g = game.mode && plane.alive && !game.paused ? plane.gLoad || 0 : 0;
  gSus = g > 7 ? Math.min(4, gSus + dt * (1 + (g - 7) * 0.5)) : Math.max(0, gSus - dt * 1.6);
  const want = THREE.MathUtils.smoothstep(gSus, 0.8, 3.5) * (0.5 + 0.1 * THREE.MathUtils.clamp(g - 7, 0, 2));
  vigNow += (want - vigNow) * (1 - Math.exp(-dt * 4));
  if (vigNow < 0.01) return;
  const R = Math.hypot(w, h) / 2, r0 = R * (0.95 - 0.5 * vigNow);
  const gr = hx.createRadialGradient(w / 2, h / 2, r0, w / 2, h / 2, R);
  gr.addColorStop(0, 'rgba(6,4,4,0)'); gr.addColorStop(0.55, `rgba(6,4,4,${(0.55 * vigNow).toFixed(3)})`); gr.addColorStop(1, `rgba(4,2,2,${Math.min(0.92, 1.1 * vigNow).toFixed(3)})`);
  hx.fillStyle = gr; hx.fillRect(0, 0, w, h);
}
// LCOS-style gun pipper: put the gun cross on it and fire. Range arc = distance left inside the 1.2 km gun range.
function drawGunLead(w, h) {
  const L = ctx.gunLead; if (!L?.valid) return;
  const s = project(L.aim, scrC); if (s.behind || s.x < 0 || s.x > w || s.y < 0 || s.y > h) return;
  const col = L.shoot ? RED : AMB, r = 21;
  if (sight.g && Math.hypot(s.x - sight.gx, s.y - sight.gy) > r + 8) {   // steering line from the gun cross
    const dx = s.x - sight.gx, dy = s.y - sight.gy, l = Math.hypot(dx, dy);
    hx.setLineDash([3, 5]); hx.globalAlpha = 0.7;
    hx.beginPath(); hx.moveTo(sight.gx + dx / l * 20, sight.gy + dy / l * 20); hx.lineTo(s.x - dx / l * (r + 4), s.y - dy / l * (r + 4)); ink(1, col);
    hx.setLineDash([]); hx.globalAlpha = 1;
  }
  hx.beginPath(); hx.arc(s.x, s.y, r, 0, 7); ink(1.3, col);
  const fr = THREE.MathUtils.clamp(1 - L.dist / 1200, 0, 1);   // range left: full ring at point blank
  hx.beginPath(); hx.arc(s.x, s.y, r + 5, -Math.PI / 2, -Math.PI / 2 + fr * Math.PI * 2); ink(2.4, col);
  hx.beginPath();
  for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2; hx.moveTo(s.x + Math.cos(a) * (r - 6), s.y + Math.sin(a) * (r - 6)); hx.lineTo(s.x + Math.cos(a) * (r - 1), s.y + Math.sin(a) * (r - 1)); }
  ink(1.3, col);
  hx.beginPath(); hx.arc(s.x, s.y, 2, 0, 7); hx.fillStyle = col; hx.fill();
  hx.font = fnt(700, 12); hx.textAlign = 'left'; hx.textBaseline = 'middle';
  txt(num(mGun, Math.round(L.dist / 10), mkKm2), s.x + r + 10, s.y - 7, col);
  if (L.shoot) { hx.font = fnt(900, 13); txt('SHOOT', s.x + r + 10, s.y + 8, RED); }
  hx.textBaseline = 'alphabetic';
}
// salvo: numbered red diamonds on every target locked for the ripple, slot counter above the missile status line
function drawSalvo(w, h) {
  const S = ctx.salvo; if (!S || !(S.active || S.queue.length)) return;
  hx.textAlign = 'center'; hx.textBaseline = 'middle';
  for (let i = 0; i < S.targets.length; i++) {
    const e = S.targets[i], s = project(e.tg.pos, scrC); if (s.behind) continue;
    const r = 16 + 5 * Math.max(0, 1 - e.t * 4), a = Math.min(1, e.t * 6);   // snaps in from a slightly bigger diamond
    hx.globalAlpha = a;
    hx.beginPath(); hx.moveTo(s.x, s.y - r); hx.lineTo(s.x + r, s.y); hx.lineTo(s.x, s.y + r); hx.lineTo(s.x - r, s.y); hx.closePath(); ink(2.2, RED);
    hx.beginPath(); hx.arc(s.x + r + 9, s.y - r + 2, 8, 0, 7); hx.fillStyle = HALO; hx.fill(); ink(1.2, RED);
    hx.font = fnt(900, 12); txt(numS(i + 1), s.x + r + 9, s.y - r + 2.5, RED);
    hx.globalAlpha = 1;
  }
  if (!S.active) { hx.textBaseline = 'alphabetic'; return; }
  const n = S.targets.length, y = h - 96, cw = 22, x0 = w / 2 - (S.max * cw) / 2;
  hx.font = fnt(800, 14); hx.textAlign = 'right'; txt('SALVO', x0 - 8, y, RED);
  for (let k = 0; k < S.max; k++) {
    const x = x0 + k * cw + 2;
    hx.beginPath(); hx.rect(x, y - 6, cw - 4, 12); ink(1, k < n ? RED : AMB_DIM);
    const f = k < n ? 1 : k === n ? S.lockT : 0;
    if (f > 0) { hx.fillStyle = k < n ? RED : AMB; hx.fillRect(x + 1.5, y - 4.5, (cw - 7) * f, 9); }
  }
  hx.textAlign = 'left'; txt(n ? 'RELEASE TO FIRE' : 'SWEEPING', x0 + S.max * cw + 8, y, n ? RED : AMB);
  hx.textBaseline = 'alphabetic';
}
// CCIP impact circle: the GP full-damage radius / the cluster pattern, draped on the terrain around the predicted impact
function drawCcipRing(plane, world) {
  const c = ctx.bombs?.ccip; if (!c?.valid || !c.radius) return;
  if (Math.hypot(c.p.x - plane.pos.x, c.p.z - plane.pos.z) > 9000) return;
  const col = c.onTarget ? RED : AMB, N = 40;
  hx.beginPath();
  let pen = false;
  for (let k = 0; k <= N; k++) {
    const a = k / N * Math.PI * 2, x = c.p.x + Math.cos(a) * c.radius, z = c.p.z + Math.sin(a) * c.radius;
    const s = project(ringV.set(x, world.heightAt(x, z) + 1, z), scrC);
    if (s.behind) { pen = false; continue; }
    if (pen) hx.lineTo(s.x, s.y); else { hx.moveTo(s.x, s.y); pen = true; }
  }
  hx.setLineDash(c.mode === 'CLU' ? [7, 6] : []); hx.globalAlpha = 0.85; ink(1.4, col); hx.setLineDash([]); hx.globalAlpha = 1;
}
function drawEjectPrompt(w, h, now) {
  const E = ctx.eject; if (!E || E.phase !== 'doomed') return;
  const left = Math.max(0, E.window - E.t), on = Math.floor(now / 160) % 2 === 0, cx = w / 2, cy = h * 0.3;
  hx.fillStyle = 'rgba(40,6,4,0.72)'; hx.fillRect(cx - 150, cy - 46, 300, 92);
  hx.beginPath(); hx.rect(cx - 150, cy - 46, 300, 92); ink(2, RED);
  hx.textAlign = 'center'; hx.textBaseline = 'middle';
  hx.font = fnt(900, 46); txt('EJECT', cx, cy - 12, on ? RED : '#FFB0A0');
  hx.font = fnt(800, 15); txt(`PRESS  J   ·   ${left.toFixed(1)} S`, cx, cy + 22, CREAM);
  hx.fillStyle = RED; hx.fillRect(cx - 140, cy + 36, 280 * left / E.window, 4);
  hx.textBaseline = 'alphabetic';
}
function drawRadioCaption(w, now) {
  const c = ctx.radioCaption; if (!c) return;
  const age = (now - c.at) / 1000; if (age > 2) return;
  hx.globalAlpha = Math.min(1, (2 - age) / 0.4);
  hx.textAlign = 'center'; hx.font = fnt(800, 17);
  txt(num(mRadio, c.text, mkRadio), w / 2, 88, c.kind === 'missile' ? RED : CREAM);
  hx.globalAlpha = 1;
}

export function drawHUD() {
  const w = innerWidth, h = innerHeight, { plane, game, camera, world } = ctx;
  if (hudRatio() !== hudR) resizeHud();   // quality level / devicePixelRatio changed (e.g. window moved to another screen)
  hx.setTransform(hud.width / w, 0, 0, hud.height / h, 0, 0);
  hx.clearRect(0, 0, w, h);
  hx.lineJoin = hx.lineCap = 'round';
  sight.g = sight.f = false;
  const tNow = performance.now(), pdt = Math.min(0.1, (tNow - (polishT || tNow)) / 1000); polishT = tNow;
  drawVignette(w, h, plane, game, pdt);
  const ejected = ctx.eject?.phase === 'ejected';
  if (game.mode && !game.paused) drawRadioCaption(w, tNow);
  if (game.mode) {
    if (plane.alive && !ejected) {
      // boresight (gun cross)
      const g = project(tmpV.copy(plane.pos).addScaledVector(plane.fwd, 700), scr);
      if (!g.behind) {
        sight.g = true; sight.gx = g.x; sight.gy = g.y;
        hx.beginPath();
        hx.moveTo(g.x - 18, g.y); hx.lineTo(g.x - 6, g.y); hx.moveTo(g.x + 6, g.y); hx.lineTo(g.x + 18, g.y);
        hx.moveTo(g.x, g.y - 18); hx.lineTo(g.x, g.y - 6); hx.moveTo(g.x, g.y + 6); hx.lineTo(g.x, g.y + 12);
        ink(LW_SIGHT);
        hx.beginPath(); hx.arc(g.x, g.y, 1.6, 0, 7); hx.fillStyle = AMB; hx.fill();
      }
      // flight path marker
      if (plane.vel.lengthSq() > 1) {
        const f = project(tmpV.copy(plane.pos).addScaledVector(plane.vel, 3), scr);
        if (!f.behind) {
          sight.f = true; sight.fx = f.x; sight.fy = f.y;
          hx.beginPath(); hx.arc(f.x, f.y, 6, 0, 7);
          hx.moveTo(f.x - 18, f.y); hx.lineTo(f.x - 6, f.y); hx.moveTo(f.x + 6, f.y); hx.lineTo(f.x + 18, f.y);
          hx.moveTo(f.x, f.y - 6); hx.lineTo(f.x, f.y - 13); ink(LW_SIGHT);
        }
      }
      // pitch ladder (cockpit)
      if (game.view === 'cockpit') {
        const pitch = Math.asin(THREE.MathUtils.clamp(plane.fwd.y, -1, 1)), roll = Math.atan2(-plane.right.y, plane.up.y);
        const focal = (h / 2) / Math.tan(camera.fov * DEG / 2);
        hx.save(); hx.translate(w / 2, h / 2); hx.rotate(-roll);
        hx.font = fnt(600, 12); hx.textBaseline = 'middle';
        for (let a = -90; a <= 90; a += 10) {
          if (Math.abs(pitch - a * DEG) > 0.6) continue;
          const dy = Math.tan(pitch - a * DEG) * focal, half = a === 0 ? 280 : 74, gap = a === 0 ? 40 : 28, tk = a > 0 ? 7 : -7;
          hx.setLineDash(a < 0 ? [7, 5] : []);
          hx.beginPath();
          if (a === 0) { hx.moveTo(-half, dy); hx.lineTo(-gap, dy); hx.moveTo(gap, dy); hx.lineTo(half, dy); }
          else { hx.moveTo(-gap, dy + tk); hx.lineTo(-gap, dy); hx.lineTo(-half, dy); hx.moveTo(gap, dy + tk); hx.lineTo(gap, dy); hx.lineTo(half, dy); }
          ink(LW); hx.setLineDash([]);
          if (a) { const t = numS(Math.abs(a)); hx.textAlign = 'right'; txt(t, -half - 7, dy); hx.textAlign = 'left'; txt(t, half + 7, dy); }
        }
        hx.restore(); hx.setLineDash([]);
      }
      // ---- tapes
      const hdg = (Math.atan2(plane.fwd.x, -plane.fwd.z) / DEG + 360) % 360;
      headingTape(w, hdg, plane);
      const off = tapeOffset(w), H = tapeHalfH(h), cy = h / 2;
      const air = ctx.wind ? tmpV.copy(plane.vel).sub(ctx.wind) : plane.vel;
      const kmh = air.length() * 3.6, alt = plane.pos.y, ground = world.heightAt(plane.pos.x, plane.pos.z), agl = alt - ground;
      // speed (left)
      const xs = w / 2 - off;
      vTape(xs, cy, kmh, 10, 50, 1.25, -1, H);
      if (plane.onGround === true) {   // rotation bug at ~280 km/h during the take-off roll
        const y = cy - (280 - kmh) * 1.25;
        if (Math.abs(y - cy) < H) { hx.beginPath(); hx.moveTo(xs + 2, y); hx.lineTo(xs + 10, y - 5); hx.lineTo(xs + 10, y + 5); hx.closePath(); hx.fillStyle = RED; hx.fill(); hx.font = fnt(800, 12); hx.textAlign = 'left'; hx.textBaseline = 'middle'; txt('R', xs + 13, y, RED); }
      }
      readout(xs, cy, 1, num(mSpd, Math.round(kmh), numS));
      // altitude (right), with the terrain below drawn as a hatched band
      const xa = w / 2 + off, ppa = 0.22;
      vTape(xa, cy, alt, 50, 250, ppa, 1, H);
      const gy = cy + agl * ppa;
      if (gy < cy + H) {
        const top = Math.max(gy, cy - H);
        hx.save(); hx.beginPath(); hx.rect(xa - 1, top, 14, cy + H - top); hx.clip();
        hx.beginPath(); for (let yy = top - 14; yy < cy + H; yy += 6) { hx.moveTo(xa, yy + 14); hx.lineTo(xa + 14, yy); }
        hx.lineWidth = 1; hx.strokeStyle = 'rgba(255,90,72,0.8)'; hx.stroke(); hx.restore();
        hx.beginPath(); hx.moveTo(xa - 4, top); hx.lineTo(xa + 16, top); ink(1.8, RED);
      }
      readout(xa, cy, -1, num(mAlt, Math.round(alt), numS));
      // captions + secondary values sit above the tapes (the corners below belong to the cluster and the map)
      hx.font = fnt(600, 11); hx.textBaseline = 'alphabetic';
      const yc = cy - H - 10, y1 = yc - 18, y2 = yc - 36;
      hx.textAlign = 'right'; txt('KM/H', xs - 4, yc, AMB_DIM);
      hx.textAlign = 'left'; txt('ALT  M', xa + 4, yc, AMB_DIM);
      hx.font = fnt(600, 15);
      const mach = typeof plane.mach === 'number' ? plane.mach : air.length() / 340;
      hx.textAlign = 'right';
      txt(num(mMach, Math.round(mach * 100), mkMach), xs - 4, y1);
      if (typeof plane.gLoad === 'number') txt(num(mG, Math.round(plane.gLoad * 10), mkG), xs - 4, y2, Math.abs(plane.gLoad) > 7 ? RED : AMB);
      hx.textAlign = 'left';
      txt(num(mR, Math.round(agl), mkR), xa + 4, y1, agl < 150 ? RED : AMB);
      const vs = typeof plane.vs === 'number' ? plane.vs : plane.vel.y;
      txt(num(mVS, Math.round(vs), mkVS), xa + 4, y2);
      if (plane.throttle > 0.9) { hx.textAlign = 'right'; hx.font = fnt(900, 13); txt('AFTERBURNER', xs - 4, cy + H + 20, '#FF8A4C'); }
      if (!game.paused) { drawCcipRing(plane, world); drawGunLead(w, h); drawSalvo(w, h); drawEjectPrompt(w, h, tNow); }
    }
    hx.textBaseline = 'alphabetic';
  }
  for (const f of ctx.hudHooks) { hx.save(); f(hx, w, h); hx.restore(); }   // (combat debrief etc. must keep drawing after an ejection)
  if (due(miniSched, performance.now(), 1000 / 25)) drawMini(plane);   // ~25 Hz; the canvas keeps its last picture in between
}

// ---- moving map
let bezel = null;
document.fonts?.addEventListener?.('loadingdone', () => { bezel = null; });
function buildBezel() {
  const c = document.createElement('canvas'); c.width = mini.width; c.height = mini.height;
  const g = c.getContext('2d'); g.scale(mini.width / MSZ, mini.width / MSZ);
  // ring
  g.beginPath(); g.arc(MR, MR, MR - 1, 0, 7); g.arc(MR, MR, MAP_R, 0, 7, true); g.fillStyle = '#101a2e'; g.fill('evenodd');
  g.beginPath(); g.arc(MR, MR, MR - 1.2, 0, 7); g.lineWidth = 1.6; g.strokeStyle = BRASS; g.stroke();
  g.beginPath(); g.arc(MR, MR, MAP_R, 0, 7); g.lineWidth = 1; g.strokeStyle = 'rgba(230,220,196,0.55)'; g.stroke();
  for (let a = 0; a < 360; a += 10) {
    const r = a * DEG, s = Math.sin(r), co = -Math.cos(r), l = a % 30 ? 3 : 6;
    if (a % 90 === 0) continue;
    g.beginPath(); g.moveTo(MR + s * (MAP_R + 2), MR + co * (MAP_R + 2)); g.lineTo(MR + s * (MAP_R + 2 + l), MR + co * (MAP_R + 2 + l));
    g.lineWidth = 1; g.strokeStyle = a % 30 ? 'rgba(230,220,196,0.3)' : 'rgba(230,220,196,0.62)'; g.stroke();
  }
  g.font = fnt(900, 12); g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const [a, l] of [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'W']]) {
    const r = a * DEG; g.fillStyle = a ? CREAM : '#E2283F';
    g.fillText(l, MR + Math.sin(r) * (MR - 8), MR - Math.cos(r) * (MR - 8) + 0.5);
  }
  return c;
}
function drawMini(plane) {
  const { world, game } = ctx;
  if (!bezel) bezel = buildBezel();
  mx.setTransform(mini.width / MSZ, 0, 0, mini.width / MSZ, 0, 0);
  mx.clearRect(0, 0, MSZ, MSZ);
  mcx = plane.pos.x; mcz = plane.pos.z;
  mx.save();
  mx.beginPath(); mx.arc(MR, MR, MAP_R, 0, 7); mx.clip();
  mx.fillStyle = NIGHT; mx.fillRect(0, 0, MSZ, MSZ);
  const s = miniBase.width / world.WM;   // base px per metre
  mx.drawImage(miniBase, (mcx + world.WM / 2 - RANGE) * s, (mcz + world.DM / 2 - RANGE) * s, 2 * RANGE * s, 2 * RANGE * s, MR - MAP_R, MR - MAP_R, 2 * MAP_R, 2 * MAP_R);
  // range ring
  mx.beginPath(); mx.arc(MR, MR, MAP_R / 2, 0, 7); mx.setLineDash([2, 4]); mx.lineWidth = 1; mx.strokeStyle = 'rgba(230,220,196,0.35)'; mx.stroke(); mx.setLineDash([]);
  // places
  mx.textAlign = 'center'; mx.textBaseline = 'alphabetic'; mx.lineJoin = 'round';
  const PL = world.places, kM = MAP_R / RANGE, rr = (MAP_R + 30) * (MAP_R + 30);
  for (let i = 0; i < PL.length; i++) {
    const p = PL[i], a = MR + (p.p.x - mcx) * kM, b = MR + (p.p.z - mcz) * kM;
    if ((a - MR) * (a - MR) + (b - MR) * (b - MR) > rr) continue;
    const big = p.cls === 'big', peak = p.cls === 'peak';
    if (peak) { mx.beginPath(); mx.moveTo(a, b - 4); mx.lineTo(a + 3.5, b + 2); mx.lineTo(a - 3.5, b + 2); mx.closePath(); mx.fillStyle = '#E58C6B'; mx.fill(); }
    else { mx.fillStyle = big ? '#E2283F' : CREAM; mx.fillRect(a - (big ? 2.5 : 1.5), b - (big ? 2.5 : 1.5), big ? 5 : 3, big ? 5 : 3); }
    mx.font = big ? fnt(800, 12) : fnt(700, 10);
    const n = p.miniName ?? (p.miniName = big ? clean(p.n).toUpperCase() : clean(p.n));
    mx.lineWidth = 3; mx.strokeStyle = 'rgba(12,21,39,0.85)'; mx.strokeText(n, a, b - 6); mx.fillStyle = big ? CREAM : 'rgba(230,220,196,0.85)'; mx.fillText(n, a, b - 6);
  }
  for (const f of ctx.miniHooks) { mx.save(); f(mx, toMini); mx.restore(); }
  // track line
  const hd = Math.atan2(plane.fwd.x, -plane.fwd.z);
  if (game.mode) {
    mx.beginPath(); mx.moveTo(MR, MR); mx.lineTo(MR + Math.sin(hd) * MAP_R, MR - Math.cos(hd) * MAP_R);
    mx.setLineDash([4, 4]); mx.lineWidth = 1; mx.strokeStyle = 'rgba(255,216,145,0.7)'; mx.stroke(); mx.setLineDash([]);
  }
  mx.restore();
  mx.drawImage(bezel, 0, 0, MSZ, MSZ);
  mx.font = fnt(700, 9); mx.textAlign = 'center'; mx.fillStyle = 'rgba(230,220,196,0.75)';
  mx.fillText(RANGE_TXT, MR, MR + MAP_R / 2 - 3);
  // heading bug on the ring + own ship
  mx.save(); mx.translate(MR, MR); mx.rotate(hd);
  mx.beginPath(); mx.moveTo(0, -MAP_R + 1); mx.lineTo(-5, -MAP_R - 7); mx.lineTo(5, -MAP_R - 7); mx.closePath(); mx.fillStyle = AMB; mx.fill();
  mx.beginPath();
  mx.moveTo(0, -10); mx.lineTo(2, -4); mx.lineTo(8.5, 3); mx.lineTo(8.5, 5); mx.lineTo(2, 3); mx.lineTo(3, 8); mx.lineTo(0, 7);
  mx.lineTo(-3, 8); mx.lineTo(-2, 3); mx.lineTo(-8.5, 5); mx.lineTo(-8.5, 3); mx.lineTo(-2, -4); mx.closePath();
  mx.lineWidth = 2.5; mx.strokeStyle = NIGHT; mx.lineJoin = 'round'; mx.stroke(); mx.fillStyle = AMB; mx.fill();
  mx.restore();
}

// extra stat lines other modules can add: fn() => html string or ''
export const statHooks = [];
ctx.statHooks = statHooks;
let statT = 0, statsHtml = '', missionHtml = '';   // statsHtml / missionHtml: what the DOM currently holds
const cell = (k, v, u = '', cls = '') => `<div class="r ${cls}"><span class="k">${k}</span><span class="v">${v}</span>${u ? `<span class="u">${u}</span>` : ''}</div>`;
// the cluster / mission banner changing between empty and filled moves the label keep-out zones: re-measure them
function setStats(html) { if (html === statsHtml) return; if (!html !== !statsHtml) zDirty = true; statsEl.innerHTML = statsHtml = html; }
function setMission(html) { if (html === missionHtml) return; if (!html !== !missionHtml) zDirty = true; missionEl.innerHTML = missionHtml = html; }
export function updateStats(dt) {
  statT -= dt; if (statT > 0) return; statT = 0.1;
  const { plane, game, world } = ctx;
  if (!game.mode) { setStats(''); setMission(''); return; }
  const agl = plane.pos.y - world.heightAt(plane.pos.x, plane.pos.z);
  const thr = Math.round(plane.throttle * 100), ab = plane.throttle > 0.9;
  // speed/altitude live on the HUD tapes; the cluster carries the secondary instruments
  let html =
    cell('AGL', Math.round(agl), 'm') +
    `<div class="r ${ab ? 'ab' : ''}"><span class="k">THR${ab ? ' · A/B' : ''}</span><span class="v">${thr}</span><span class="u">%</span><span class="bar"><i style="width:${thr}%"></i></span></div>`;
  const gp = typeof plane.gearPos === 'number' ? plane.gearPos : typeof plane.gear === 'boolean' ? +plane.gear : null;
  if (gp !== null) {
    const l = `<span class="lt ${gp > 0.99 ? 'on' : gp > 0.01 ? 'tr' : ''}"></span>`;
    html += `<div class="r"><span class="k">GEAR</span><span class="v">${gp > 0.99 ? 'DN' : gp > 0.01 ? '··' : 'UP'}</span>${l}${l}${l}</div>`;
  }
  // hook html may hold several "<span class=k>LABEL</span>value" pairs: one cell each.
  // Text without a label (status words like BRAKE / AIRBRAKE) goes to the annunciator strip.
  const ann = [];
  for (const f of statHooks) {
    const out = f(); if (!out) continue;
    for (let part of out.split(/(?=<span class="k">)/)) {
      part = part.replace(/(&nbsp;|\s)+$/g, '').replace(/^(&nbsp;|\s)+/g, '');
      if (!part) continue;
      if (part.startsWith('<span class="k">')) html += `<div class="r">${part}</div>`;
      else ann.push(gp !== null ? part.replace(/<b[^>]*>GEAR[^<]*<\/b>/g, '').trim() : part);
    }
  }
  const annHtml = ann.filter(Boolean).join(' ');
  html = `<div class="cells">${html}</div>` + (annHtml ? `<div class="ann">${annHtml}</div>` : '');
  setStats(html);
  let near = null, nd = 3500;
  for (const p of world.places) { const d = Math.hypot(p.p.x - plane.pos.x, p.p.z - plane.pos.z); if (d < nd) { nd = d; near = p; } }
  const mt = ctx.missionText ? ctx.missionText() : '';
  setMission((mt ? `<div class="mt">${mt}</div>` : '') + (near ? `<div id="over"><em>über</em> ${clean(near.n)}</div>` : ''));
}
