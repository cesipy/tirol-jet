import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../lib/setup.mjs';
const src = f => fs.readFileSync(new URL('../../src/' + f, import.meta.url), 'utf8');

test('heat haze hook: the line effects.js replaces in FINAL_FS still exists exactly once', () => {
  const line = src('effects.js').match(/HZ_LINE = '([^']+)'/)[1], p = src('postfx.js'), fin = p.slice(p.indexOf('const FINAL_FS'));
  assert.equal(fin.slice(0, fin.indexOf('}`;')).split(line).length, 2);
});
test('smoke.js: instanced quads over the owner\'s arrays, nothing drawn before the first puff', async () => {
  const { smokePoints, smokeTex } = await import('../../src/smoke.js'), n = 8, F = k => new Float32Array(n * k);
  const P = smokePoints({ pos: F(3), vel: F(3), data: F(4), col: F(4), misc: F(3) });
  assert.equal(P.geo.instanceCount, 0);
  assert.deepEqual(P.attrs.map(a => [a.itemSize, a.count]), [[3, 8], [3, 8], [4, 8], [4, 8], [3, 8]]);
  assert.equal(P.mat.uniforms.uTex.value, smokeTex);   // (one shared texture: UniformsUtils.merge would have cloned it)
});
