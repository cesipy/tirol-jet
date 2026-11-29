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
const toMini = p => [MR + (p.x - mcx) * MAP_R / RANGE, MR + (p.z - mcz) * MAP_R / RANGE];

const clean = n => n.replace(/^[▲✈] /, '').replace(/ \d+ m$/, '');

// ---- HUD layout shared by the drawing code below and by the label keep-out zones (CSS px)
const HDG_Y = 42, HDG_PPD = 4.4;                                          // heading tape: baseline y, pixels per degree
const hdgHalfW = w => Math.min(240, w * 0.19);                            // ... half length
const tapeOffset = w => THREE.MathUtils.clamp(w * 0.25, 200, 400);        // speed / altitude spine: distance from the centre line
const tapeHalfH = h => Math.min(140, h * 0.14);                           // ... half height (the spines are centred on h / 2)
const RD_W = 62, RD_TIP = 9;                                              // speed / altitude readout box: width, pointer length

// ---- keep-out zones for the 3D place labels: a label whose screen box touches an instrument fades out. The tapes come from
// the layout above (+ room for their captions); the cluster, banners and moving map are DOM elements and are measured; the missile
// HUD (ctx.missiles, missiles.js) adds its target list, status line and a box around every target. Labels also fade near the gun
// cross / flight-path marker and (most of them) while a missile lock is in progress. All of it runs at the label rate.
const zTape = new Float64Array(12);   // 3 rects (heading, speed, altitude): x0 y0 x1 y1
const zMsl = new Float64Array(8);     // 2 rects drawn by missiles.js: target list (left edge), weapon status line (bottom centre)
const zDom = new Float64Array(16);    // measured rects (instrument cluster, mission banner, start text, master caution)
const zTgt = new Float64Array(4 * 40);   // target boxes + their captions on screen (rebuilt with every label update)
const zMap = new Float64Array(3);     // round moving map: centre x, y, radius
const zBox = new Float64Array(4);     // the screen box being tested (x0 y0 x1 y1); typed array: no numbers get boxed per call
const sight = { g: false, gx: 0, gy: 0, f: false, fx: 0, fy: 0 };   // gun cross + flight-path marker as last drawn by drawHUD
const scrT = { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 };   // scratch for the target boxes
let nDom = 0, nTgt = 0, mapOn = false, zDirty = true, zW = 0, zH = 0, domT = -1e9, menuWas = false;
const TGT_RANGE2 = 10000 * 10000;     // missiles.js LIST_RANGE: targets inside it carry a box
const SIGHT_R0 = 50, SIGHT_R1 = 120, SIGHT_MIN = 0.12;   // labels fade between 120 px and 50 px from the gun cross / flight-path marker
const LOCK_FADE = 0.15, LOCK_FADE_BIG = 0.32;           // opacity left while a lock is in progress (towns keep a little more)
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
  if (mapOn) { zMap[0] = m.left + m.width / 2; zMap[1] = m.top + m.height / 2; zMap[2] = Math.max(m.width, m.height) / 2 + 8; }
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
  if (rectsHit(zDom, nDom)) return true;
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

// ---- place labels (DOM). Moved with transform only; styles are written when the value changed. Labels are decluttered:
// higher-priority (towns > peaks > others, then nearer) labels claim their box first.
const PRIO = { big: 0, peak: 1 };
let LB = [], vis = [], pbox = new Float64Array(0), lblW = true;   // label records (parallel to world.places), visible subset, claimed boxes
document.fonts?.addEventListener?.('loadingdone', () => { lblW = true; zDirty = true; });
export function initLabels() {
  LB = [];
  for (const p of ctx.world.places) {
    const el = p.el = document.createElement('div');
    el.className = 'lbl ' + (p.cls || '');
    const m = p.n.match(/^▲ (.+?) (\d+) m$/);
    if (m) el.innerHTML = `<span class="nm"><span class="tri">▲</span>${m[1]}</span><span class="el">${Number(m[2]).toLocaleString('de-AT')} m</span>`;
    else if (p.n.startsWith('✈ ')) { el.classList.add('apt'); el.innerHTML = `<span class="nm"><span class="ic">✈</span>${p.n.slice(2)}</span>`; }
    else el.innerHTML = `<span class="nm">${p.n}</span>`;
    el.style.cssText = 'display:none;left:0;top:0;will-change:transform,opacity';   // positioned by transform only (see updateLabels)
    labelsEl.appendChild(el);
    LB.push({
      p, el, prio: PRIO[p.cls] ?? 2, s: { x: 0, y: 0, behind: false, cx: 0, cy: 0, dist: 0 }, k: 0, lw: 0, lh: 0,
      shown: false, on: false, was: false, hv: 1,   // displayed / passed culling + declutter (now, last update) / 0..1 clearance fade from the HUD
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
const hideLabel = L => { if (L.shown) { L.el.style.display = 'none'; L.shown = false; } };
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
  // missile HUD (ctx.missiles): its target boxes, list and status line are keep-out zones, and a lock in progress / held fades the labels
  const lk = ctx.missiles?.lock, msl = tapesUp && !!lk && !game.paused, engaged = msl && !!lk.tgt && !!(lk.vis || lk.locked);
  if (msl) buildTargetZones(w, h, lk); else nTgt = 0;
  const sights = tapesUp && (sight.g || sight.f);   // gun cross / flight-path marker on screen
  const kOut = 1 - Math.exp(-dt / 0.05), kIn = 1 - Math.exp(-dt / 0.12);   // quick fade out of the instruments, gentler fade back in
  // project + cull, then sort by priority (insertion sort: the order barely changes from one update to the next)
  let nv = 0;
  for (let i = 0; i < LB.length; i++) {
    const L = LB[i], s = project(L.p.p, L.s);
    L.was = L.on; L.on = false;
    if (s.behind || s.dist > 24000 || s.x < -100 || s.x > w + 100 || s.y < -30 || s.y - L.lh > h + 30) hideLabel(L);
    else { L.k = L.prio * 1e6 + s.dist; vis[nv++] = L; }
  }
  for (let i = 1; i < nv; i++) { const L = vis[i]; let j = i - 1; for (; j >= 0 && vis[j].k > L.k; j--) vis[j + 1] = vis[j]; vis[j + 1] = L; }
  let np = 0;
  for (let i = 0; i < nv; i++) {
    const L = vis[i], s = L.s, sx = s.x, sy = s.y;
    const x0 = sx - L.lw / 2 - 3, x1 = sx + L.lw / 2 + 3, y0 = sy - L.lh, y1 = sy - 14;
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
    let f = 1;   // how much of the label may stay visible
    if (!hit && sights) f = SIGHT_MIN + (1 - SIGHT_MIN) * Math.min(1, Math.max(0, (sd - SIGHT_R0) / (SIGHT_R1 - SIGHT_R0)));
    if (!hit && f > 0.5) {   // labels faded out by the zones / the sight claim no declutter space
      let clash = false;
      for (let j = 0; j < np; j += 4) if (x0 < pbox[j + 2] && x1 > pbox[j] && y0 < pbox[j + 3] && y1 > pbox[j + 1]) { clash = true; break; }
      if (clash) { hideLabel(L); continue; }
      pbox[np] = x0; pbox[np + 1] = y0; pbox[np + 2] = x1; pbox[np + 3] = y1; np += 4;
    }
    L.on = true;
    if (engaged && !hit) f = Math.min(f, L.prio === 0 ? LOCK_FADE_BIG : LOCK_FADE);
    const tgt = hit ? 0 : f;
    L.hv = L.was ? L.hv + (tgt - L.hv) * (tgt < L.hv ? kOut : kIn) : tgt;   // a label that just came into play starts at its target
    const op = (s.dist > 16000 ? (24000 - s.dist) / 8000 : 1) * L.hv;
    if (op < 0.02) { hideLabel(L); continue; }
    if (!L.shown) { L.el.style.display = 'block'; L.shown = true; }
    const tx = Math.round((sx - L.lw / 2) * dpr) / dpr, ty = Math.round((sy - L.lh) * dpr) / dpr;   // device-pixel aligned: crisp text
    if (tx !== L.tx || ty !== L.ty) { L.tx = tx; L.ty = ty; L.el.style.transform = `translate3d(${tx}px,${ty}px,0)`; }
    const o = Math.round(op * 50) / 50;
    if (o !== L.op) { L.op = o; L.el.style.opacity = o; }
  }
}

// ---- drawing helpers: every line/glyph gets a dark halo underneath, then amber on top
function ink(lw = 1.4, col = AMB) { hx.lineWidth = lw + 2.4; hx.strokeStyle = HALO; hx.stroke(); hx.lineWidth = lw; hx.strokeStyle = col; hx.stroke(); }
function txt(s, x, y, col = AMB) { hx.lineWidth = 3; hx.strokeStyle = HALO; hx.strokeText(s, x, y); hx.fillStyle = col; hx.fillText(s, x, y); }
function box(x0, y0, x1, y1, tipX, tipY) {   // readout box; optional pointer tip
  hx.beginPath();
  if (tipX === undefined) hx.rect(x0, y0, x1 - x0, y1 - y0);
  else if (tipX > x1) { hx.moveTo(x0, y0); hx.lineTo(x1, y0); hx.lineTo(tipX, tipY); hx.lineTo(x1, y1); hx.lineTo(x0, y1); hx.closePath(); }
  else { hx.moveTo(x1, y0); hx.lineTo(x0, y0); hx.lineTo(tipX, tipY); hx.lineTo(x0, y1); hx.lineTo(x1, y1); hx.closePath(); }
  hx.fillStyle = BOX; hx.fill(); ink(1.3);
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
  hx.font = `800 12px ${FONT}`;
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
  hx.font = `700 13px ${FONT}`;
  for (let a = Math.ceil((hdg - span) / 5) * 5; a <= hdg + span; a += 5) {
    const x = cx + (a - hdg) * PPD, n = ((a % 360) + 360) % 360;
    hx.globalAlpha = fade(a - hdg, span);
    hx.beginPath(); hx.moveTo(x, y); hx.lineTo(x, y + (n % 10 ? 5 : 10)); ink(1.2);
    if (n % 10 === 0) {
      const lab = CARDINAL[n];
      if (lab) { hx.font = `900 16px ${FONT}`; txt(lab, x, y + 27, n === 0 ? RED : AMB); hx.font = `700 13px ${FONT}`; }
      else txt(String(n / 10).padStart(2, '0'), x, y + 25);
    }
  }
  hx.globalAlpha = 1;
  // current heading: caret + box above the tape
  hx.beginPath(); hx.moveTo(cx - 6, y - 7); hx.lineTo(cx, y - 1); hx.lineTo(cx + 6, y - 7); ink(1.6);
  box(cx - 27, y - 32, cx + 27, y - 9);
  hx.font = `800 19px ${FONT}`; txt(String(Math.round(hdg) % 360).padStart(3, '0'), cx, y - 13.5);
}

// vertical tape: side -1 = ticks/labels to the left of the spine (speed), +1 = to the right (altitude)
function vTape(x, cy, val, minor, major, ppu, side, H) {
  const span = H / ppu;
  hx.textAlign = side < 0 ? 'right' : 'left'; hx.textBaseline = 'middle'; hx.font = `700 13px ${FONT}`;
  hx.beginPath(); hx.moveTo(x, cy - H); hx.lineTo(x, cy + H); ink(1, AMB_DIM);
  for (let v = Math.ceil((val - span) / minor) * minor; v <= val + span; v += minor) {
    if (v < 0) continue;
    const y = cy - (v - val) * ppu, mj = v % major === 0;
    hx.globalAlpha = fade(v - val, span);
    hx.beginPath(); hx.moveTo(x, y); hx.lineTo(x + side * (mj ? 11 : 5), y); ink(1.2);
    if (mj && Math.abs(y - cy) > 16) txt(String(v), x + side * 16, y);
  }
  hx.globalAlpha = 1;
}
function readout(x, cy, side, str) {
  const bw = RD_W, tip = RD_TIP, x0 = side < 0 ? x - tip - bw : x + tip, x1 = x0 + bw;
  box(x0, cy - 13, x1, cy + 13, x, cy);
  hx.font = `800 20px ${FONT}`; hx.textAlign = 'center'; hx.textBaseline = 'middle'; txt(str, (x0 + x1) / 2, cy + 1);
}

export function drawHUD() {
  const w = innerWidth, h = innerHeight, { plane, game, camera, world } = ctx;
  hx.setTransform(hud.width / w, 0, 0, hud.height / h, 0, 0);
  hx.clearRect(0, 0, w, h);
  hx.lineJoin = hx.lineCap = 'round';
  sight.g = sight.f = false;
  if (game.mode) {
    if (plane.alive) {
      // boresight (gun cross)
      const g = project(tmpV.copy(plane.pos).addScaledVector(plane.fwd, 700), scr);
      if (!g.behind) {
        sight.g = true; sight.gx = g.x; sight.gy = g.y;
        hx.beginPath();
        hx.moveTo(g.x - 18, g.y); hx.lineTo(g.x - 6, g.y); hx.moveTo(g.x + 6, g.y); hx.lineTo(g.x + 18, g.y);
        hx.moveTo(g.x, g.y - 18); hx.lineTo(g.x, g.y - 6); hx.moveTo(g.x, g.y + 6); hx.lineTo(g.x, g.y + 12);
        ink(1.4);
        hx.beginPath(); hx.arc(g.x, g.y, 1.6, 0, 7); hx.fillStyle = AMB; hx.fill();
      }
      // flight path marker
      if (plane.vel.lengthSq() > 1) {
        const f = project(tmpV.copy(plane.pos).addScaledVector(plane.vel, 3), scr);
        if (!f.behind) {
          sight.f = true; sight.fx = f.x; sight.fy = f.y;
          hx.beginPath(); hx.arc(f.x, f.y, 6, 0, 7);
          hx.moveTo(f.x - 18, f.y); hx.lineTo(f.x - 6, f.y); hx.moveTo(f.x + 6, f.y); hx.lineTo(f.x + 18, f.y);
          hx.moveTo(f.x, f.y - 6); hx.lineTo(f.x, f.y - 13); ink(1.6);
        }
      }
      // pitch ladder (cockpit)
      if (game.view === 'cockpit') {
        const pitch = Math.asin(THREE.MathUtils.clamp(plane.fwd.y, -1, 1)), roll = Math.atan2(-plane.right.y, plane.up.y);
        const focal = (h / 2) / Math.tan(camera.fov * DEG / 2);
        hx.save(); hx.translate(w / 2, h / 2); hx.rotate(-roll);
        hx.font = `700 12px ${FONT}`; hx.textBaseline = 'middle';
        for (let a = -90; a <= 90; a += 10) {
          if (Math.abs(pitch - a * DEG) > 0.6) continue;
          const dy = Math.tan(pitch - a * DEG) * focal, half = a === 0 ? 280 : 74, gap = a === 0 ? 40 : 28, tk = a > 0 ? 7 : -7;
          hx.setLineDash(a < 0 ? [7, 5] : []);
          hx.beginPath();
          if (a === 0) { hx.moveTo(-half, dy); hx.lineTo(-gap, dy); hx.moveTo(gap, dy); hx.lineTo(half, dy); }
          else { hx.moveTo(-gap, dy + tk); hx.lineTo(-gap, dy); hx.lineTo(-half, dy); hx.moveTo(gap, dy + tk); hx.lineTo(gap, dy); hx.lineTo(half, dy); }
          ink(1.3); hx.setLineDash([]);
          if (a) { hx.textAlign = 'right'; txt(Math.abs(a), -half - 7, dy); hx.textAlign = 'left'; txt(Math.abs(a), half + 7, dy); }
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
        if (Math.abs(y - cy) < H) { hx.beginPath(); hx.moveTo(xs + 2, y); hx.lineTo(xs + 10, y - 5); hx.lineTo(xs + 10, y + 5); hx.closePath(); hx.fillStyle = RED; hx.fill(); hx.font = `800 12px ${FONT}`; hx.textAlign = 'left'; hx.textBaseline = 'middle'; txt('R', xs + 13, y, RED); }
      }
      readout(xs, cy, 1, String(Math.round(kmh)));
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
      readout(xa, cy, -1, String(Math.round(alt)));
      // captions + secondary values sit above the tapes (the corners below belong to the cluster and the map)
      hx.font = `700 11px ${FONT}`; hx.textBaseline = 'alphabetic';
      const yc = cy - H - 10, y1 = yc - 18, y2 = yc - 36;
      hx.textAlign = 'right'; txt('KM/H', xs - 4, yc, AMB_DIM);
      hx.textAlign = 'left'; txt('ALT  M', xa + 4, yc, AMB_DIM);
      hx.font = `700 15px ${FONT}`;
      const mach = typeof plane.mach === 'number' ? plane.mach : air.length() / 340;
      hx.textAlign = 'right';
      txt(`M ${mach.toFixed(2)}`, xs - 4, y1);
      if (typeof plane.gLoad === 'number') txt(`${plane.gLoad.toFixed(1)} g`, xs - 4, y2, Math.abs(plane.gLoad) > 7 ? RED : AMB);
      hx.textAlign = 'left';
      txt(`R ${Math.round(agl)}`, xa + 4, y1, agl < 150 ? RED : AMB);
      const vs = typeof plane.vs === 'number' ? plane.vs : plane.vel.y;
      txt(`VS ${vs >= 0 ? '+' : '−'}${Math.abs(vs).toFixed(0)}`, xa + 4, y2);
      if (plane.throttle > 0.9) { hx.textAlign = 'right'; hx.font = `900 13px ${FONT}`; txt('AFTERBURNER', xs - 4, cy + H + 20, '#FF8A4C'); }
    }
    hx.textBaseline = 'alphabetic';
  }
  for (const f of ctx.hudHooks) { hx.save(); f(hx, w, h); hx.restore(); }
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
  g.beginPath(); g.arc(MR, MR, MAP_R, 0, 7); g.lineWidth = 1; g.strokeStyle = 'rgba(230,220,196,0.7)'; g.stroke();
  for (let a = 0; a < 360; a += 10) {
    const r = a * DEG, s = Math.sin(r), co = -Math.cos(r), l = a % 30 ? 3 : 6;
    if (a % 90 === 0) continue;
    g.beginPath(); g.moveTo(MR + s * (MAP_R + 2), MR + co * (MAP_R + 2)); g.lineTo(MR + s * (MAP_R + 2 + l), MR + co * (MAP_R + 2 + l));
    g.lineWidth = 1; g.strokeStyle = a % 30 ? 'rgba(230,220,196,0.45)' : 'rgba(230,220,196,0.8)'; g.stroke();
  }
  g.font = `900 12px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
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
  for (const p of world.places) {
    const [a, b] = toMini(p.p);
    if ((a - MR) ** 2 + (b - MR) ** 2 > (MAP_R + 30) ** 2) continue;
    const big = p.cls === 'big', peak = p.cls === 'peak';
    if (peak) { mx.beginPath(); mx.moveTo(a, b - 4); mx.lineTo(a + 3.5, b + 2); mx.lineTo(a - 3.5, b + 2); mx.closePath(); mx.fillStyle = '#E58C6B'; mx.fill(); }
    else { mx.fillStyle = big ? '#E2283F' : CREAM; mx.fillRect(a - (big ? 2.5 : 1.5), b - (big ? 2.5 : 1.5), big ? 5 : 3, big ? 5 : 3); }
    mx.font = big ? `800 12px ${FONT}` : `700 10px ${FONT}`;
    const n = big ? clean(p.n).toUpperCase() : clean(p.n);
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
  mx.font = `700 9px ${FONT}`; mx.textAlign = 'center'; mx.fillStyle = 'rgba(230,220,196,0.75)';
  mx.fillText(`${RANGE / 2000} KM`, MR, MR + MAP_R / 2 - 3);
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
