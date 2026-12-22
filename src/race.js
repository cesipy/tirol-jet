// Ring race mode.
import { ctx, THREE } from './ctx.js';
import { save } from './save.js';
import { L } from './i18n.js';
const RACE = [
  ['Airport', 120], ['Innsbruck', 150], ['Bergisel', 130], ['Rum', 150], ['Hall', 150],
  ['Absam', 150], ['Gnadenwald', 150], ['Bettelwurf', 180], ['Hafelekar', 150], ['Innsbruck', 200]
];
export const rings = [];
const ringGroup = new THREE.Group();
const ringGeo = new THREE.TorusGeometry(70, 5, 12, 56);
export const race = { idx: 0, lastSafe: null };

function clearRings() { for (const r of rings) r.m.material.dispose(); ringGroup.clear(); rings.length = 0; }
function build() {
  clearRings();
  const { world } = ctx;
  const pts = RACE.map(([name, agl]) => { const p = world.place(name).p.clone(); p.y = world.maxHeightAround(p, 350) + agl; return p; });
  let prev = ctx.SPAWN.pos;
  pts.forEach((p, i) => {
    const next = pts[i + 1] || p.clone().add(p.clone().sub(prev));
    const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.55, fog: false }));
    m.position.copy(p); m.lookAt(p.clone().add(next.clone().sub(prev).normalize()));
    ringGroup.add(m); rings.push({ m, p, name: RACE[i][0] });
    prev = p;
  });
}
function highlight() {
  rings.forEach((r, i) => {
    r.m.visible = i >= race.idx;
    r.m.material.color.set(i === race.idx ? 0x3dff7a : 0xffd23f);
    r.m.material.opacity = i === race.idx ? 0.9 : 0.4;
  });
}
export function initRace() {
  ctx.scene.add(ringGroup);
  ctx.resetHooks.push(mode => {
    ringGroup.visible = mode === 'race'; race.idx = 0; race.lastSafe = null;
    if (mode === 'race') { build(); highlight(); } else clearRings();
  });
  ctx.miniHooks.push((mx, toMini) => {
    rings.forEach((r, i) => { if (i < race.idx) return; const [a, c] = toMini(r.p); mx.fillStyle = i === race.idx ? '#3dff7a' : '#ffd23f'; mx.beginPath(); mx.arc(a, c, i === race.idx ? 4 : 2.5, 0, 7); mx.fill(); });
  });
  ctx.hudHooks.push((hx, w, h) => {
    const { game, plane } = ctx;
    if (game.mode !== 'race' || game.done || !rings[race.idx]) return;
    const r = rings[race.idx], s = ctx.toScreen(r.p), dist = plane.pos.distanceTo(r.p);
    hx.strokeStyle = hx.fillStyle = '#3dff7a';
    if (!s.behind && s.x > 30 && s.x < w - 30 && s.y > 30 && s.y < h - 30) {
      hx.beginPath(); hx.moveTo(s.x, s.y - 16); hx.lineTo(s.x + 16, s.y); hx.lineTo(s.x, s.y + 16); hx.lineTo(s.x - 16, s.y); hx.closePath(); hx.stroke();
      hx.fillText(`${r.name} ${(dist / 1000).toFixed(1)} km`, s.x, s.y + 32);
    } else {
      const a = Math.atan2(s.cy, s.cx), R = Math.min(w, h) * 0.38, ax = w / 2 + Math.cos(a) * R, ay = h / 2 + Math.sin(a) * R;
      hx.save(); hx.translate(ax, ay); hx.rotate(a);
      hx.beginPath(); hx.moveTo(18, 0); hx.lineTo(-8, -12); hx.lineTo(-8, 12); hx.closePath(); hx.fill(); hx.restore();
      hx.fillText(`${r.name} ${(dist / 1000).toFixed(1)} km`, ax, ay + 30);
    }
  });
}
export function updateRace(now) {
  const { game, plane } = ctx;
  rings.forEach((r, i) => { if (i === race.idx) r.m.scale.setScalar(1 + Math.sin(now * 5) * 0.05); });
  if (game.mode !== 'race' || game.done || game.paused || !plane.alive) return;
  const r = rings[race.idx];
  if (r && plane.pos.distanceTo(r.p) < 80) {
    race.idx++; race.lastSafe = r;
    ctx.audio.tone(880, 1320, 0.25, 0.2);
    if (race.idx >= rings.length) {
      game.done = true;
      const best = +save.get('records.raceBest', 0) || Infinity, rec = game.t < best;
      if (rec) save.set('records.raceBest', game.t);
      ctx.emit('ring', { idx: race.idx - 1, n: rings.length, name: r.name, t: game.t });
      ctx.emit('modeEnd', { mode: 'race', result: { time: game.t, record: rec, prevBest: Number.isFinite(best) ? best : null } });
      ctx.showMsg(`🏁 Finished! ${ctx.fmt(game.t)}${rec ? '<br><span style="font-size:22px">NEW RECORD!</span>' : ''}<br><span style="font-size:16px"><kbd>9</kbd> ${L('Restart', 'Neu starten')} · <kbd>Esc</kbd> ${L('Menu', 'Menü')}</span>`, 8);
      ctx.audio.tone(660, 1320, 0.8, 0.2, 'triangle');
    } else { ctx.showMsg(`Ring ${race.idx} / ${rings.length} – ${r.name} ✓`, 1.5); ctx.emit('ring', { idx: race.idx - 1, n: rings.length, name: r.name, t: game.t }); }
    highlight();
  }
}
