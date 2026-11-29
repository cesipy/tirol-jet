// Cannon, balloon targets, explosions.
import { ctx, THREE } from './ctx.js';

// ---- explosions / particles
const dotTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32); g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
})();
const explosions = [];
export function explode(p, n, size, color, speed) {
  const pos = new Float32Array(n * 3), vel = [];
  for (let i = 0; i < n; i++) {
    pos[3 * i] = p.x; pos[3 * i + 1] = p.y; pos[3 * i + 2] = p.z;
    vel.push(new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize().multiplyScalar(speed * (0.3 + Math.random())));
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({ size, map: dotTex, color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const pts = new THREE.Points(g, m); ctx.scene.add(pts);
  explosions.push({ pts, vel, life: 0, max: 1.8 });
}
ctx.fx.explode = explode;
function updateExplosions(dt) {
  for (let e = explosions.length - 1; e >= 0; e--) {
    const ex = explosions[e]; ex.life += dt;
    const a = ex.pts.geometry.attributes.position;
    for (let i = 0; i < ex.vel.length; i++) {
      ex.vel[i].y -= 9.81 * dt * 0.5; ex.vel[i].multiplyScalar(1 - dt * 0.8);
      a.array[3 * i] += ex.vel[i].x * dt; a.array[3 * i + 1] += ex.vel[i].y * dt; a.array[3 * i + 2] += ex.vel[i].z * dt;
    }
    a.needsUpdate = true;
    ex.pts.material.opacity = Math.max(0, 1 - ex.life / ex.max);
    if (ex.life > ex.max) { ctx.scene.remove(ex.pts); ex.pts.geometry.dispose(); ex.pts.material.dispose(); explosions.splice(e, 1); }
  }
}

// ---- balloons (targets in free-flight mode). Other modules can read `targets`.
export const balloons = [];
const balloonGroup = new THREE.Group();
function spawnBalloons() {
  balloonGroup.clear(); balloons.length = 0;
  const { world } = ctx;
  const towns = world.places.filter(p => p.cls !== 'peak');
  const colors = [0xe8322b, 0xf2c12e, 0x2fa3e8, 0x3fcf5a, 0xe85ad0, 0xff8a1c];
  for (let n = 0; n < 30; n++) {
    const t = towns[n % towns.length];
    const p = t.p.clone().add(new THREE.Vector3((Math.random() - 0.5) * 3000, 0, (Math.random() - 0.5) * 3000));
    p.y = world.heightAt(p.x, p.z) + 120 + Math.random() * 380;
    const g = new THREE.Group();
    const ball = new THREE.Mesh(new THREE.SphereGeometry(11, 20, 14), new THREE.MeshStandardMaterial({ color: colors[n % colors.length], roughness: 0.5 }));
    ball.scale.y = 1.2; g.add(ball);
    const bk = new THREE.Mesh(new THREE.BoxGeometry(3, 2.5, 3), new THREE.MeshStandardMaterial({ color: 0x7a5530 })); bk.position.y = -19; g.add(bk);
    g.position.copy(p); balloonGroup.add(g);
    const bl = { g, base: p.clone(), phase: Math.random() * 6, alive: true, color: colors[n % colors.length] };
    bl.target = { pos: g.position, vel: new THREE.Vector3(), radius: 14, alive: true, kind: 'balloon', hit: () => popBalloon(bl) };
    balloons.push(bl); ctx.targets.push(bl.target);
  }
}
export function popBalloon(bl) {
  if (!bl.alive) return;
  bl.alive = false; bl.target.alive = false; bl.g.visible = false;
  explode(bl.g.position, 70, 14, bl.color, 60);
  if (ctx.audio.at) ctx.audio.at(bl.g.position, 'pop'); else ctx.audio.burst(0.5, 900, 'lowpass', 0.8);
  ctx.audio.tone(700, 1200, 0.15, 0.12);
  const game = ctx.game; game.score++;
  if (game.score === balloons.length) { game.done = true; ctx.showMsg(`🎈 All balloons popped!<br><span style="font-size:22px">Time ${ctx.fmt(game.t)}</span>`, 6); }
  else ctx.showMsg(`🎈 ${game.score} / ${balloons.length}`, 1);
}

// ---- cannon
const bulletGeo = new THREE.BoxGeometry(0.35, 0.35, 14);
const bulletMat = new THREE.MeshBasicMaterial({ color: 0xffe066, fog: false });
const bullets = [];
let fireCd = 0, gunSide = 1;

export function initWeapons() {
  ctx.scene.add(balloonGroup);
  for (let i = 0; i < 90; i++) { const m = new THREE.Mesh(bulletGeo, bulletMat); m.visible = false; ctx.scene.add(m); bullets.push({ m, v: new THREE.Vector3(), life: 0 }); }
  ctx.resetHooks.push(mode => {
    balloonGroup.visible = mode === 'free';
    ctx.game.score = 0;
    for (let i = ctx.targets.length - 1; i >= 0; i--) if (ctx.targets[i].kind === 'balloon') ctx.targets.splice(i, 1);
    if (mode === 'free') spawnBalloons(); else { balloonGroup.clear(); balloons.length = 0; }
  });
  ctx.miniHooks.push((mx, toMini) => {
    if (ctx.game.mode !== 'free') return;
    mx.fillStyle = '#ff5a5a';
    for (const b of balloons) if (b.alive) { const [a, c] = toMini(b.g.position); mx.beginPath(); mx.arc(a, c, 2.5, 0, 7); mx.fill(); }
  });
}

const segP = new THREE.Vector3(), d = new THREE.Vector3(), tmp = new THREE.Vector3();
export function updateWeapons(dt, now) {
  const { plane, game, world, input } = ctx;
  updateExplosions(dt);
  for (const b of balloons) if (b.alive) { b.g.position.y = b.base.y + Math.sin(now * 0.8 + b.phase) * 6; b.g.rotation.y += dt * 0.2; }
  if (game.paused) return;
  fireCd -= dt;
  if (plane.alive && input.key('Space') && fireCd <= 0) {
    fireCd = 0.06; gunSide = -gunSide;
    const b = bullets.find(b => b.life <= 0);
    if (b) {
      b.life = 2.2;
      b.m.position.copy(plane.pos).addScaledVector(plane.right, gunSide * 1.4).addScaledVector(plane.fwd, 4);
      b.m.quaternion.copy(plane.q);
      b.v.copy(plane.fwd).multiplyScalar(950).add(plane.vel);
      b.m.visible = true;
      ctx.audio.burst(0.07, 1500, 'bandpass', 0.35);
    }
  }
  for (const b of bullets) {
    if (b.life <= 0) continue;
    b.life -= dt;
    segP.copy(b.m.position);
    b.m.position.addScaledVector(b.v, dt);
    if (b.life <= 0) { b.m.visible = false; continue; }
    if (b.m.position.y < world.heightAt(b.m.position.x, b.m.position.z)) {
      explode(b.m.position, 8, 8, 0xc8b89a, 15); ctx.audio.at?.(b.m.position, 'impact', 0.4); b.life = 0; b.m.visible = false; continue;
    }
    d.copy(b.m.position).sub(segP); const len = d.length(); d.divideScalar(len);
    for (const tg of ctx.targets) {
      if (!tg.alive) continue;
      const c = tg.pos, t = THREE.MathUtils.clamp(tmp.copy(c).sub(segP).dot(d), 0, len);
      if (tmp.copy(segP).addScaledVector(d, t).distanceTo(c) < tg.radius + 4) { tg.hit('gun'); ctx.audio.at?.(tg.pos, 'impact'); b.life = 0; b.m.visible = false; break; }
    }
  }
}
