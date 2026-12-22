// Shader parts that are patched by exact text: if the text changes, the patch silently does nothing. These tests notice it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = f => readFileSync(new URL('../../src/' + f, import.meta.url), 'utf8');

test('photomesh.js finds the building materials and their clip position line', () => {
  const pm = src('photomesh.js'), look = src('buildings_look.js');
  const key = look.match(/const key = '(tirol-[\w-]+)'/)?.[1], rx = pm.match(/if \(\/(tirol-\([^/]+)\/\.test\(key\)/)?.[1];
  assert.ok(key && rx, 'program key and pattern found');
  assert.match(key, new RegExp(rx));
  const line = pm.match(/\.replace\('(gl_Position = [^']+)', '/)?.[1];
  assert.ok(line && look.includes(line), 'the line photomesh.js replaces exists in buildings_look.js');
});

test('the tree density of the worker and of the shader come from the same values', () => {
  const t = src('trees.js'), w = src('trees.worker.js');
  assert.match(t, /KP = U\.uKP\.value = /); assert.match(t, /K2 = U\.uK2\.value = /);
  assert.match(t, /post\(\{ t: 'gen'[^}]*\bKP, K2\b/);
  assert.match(w, /case 'gen': KP = m\.KP \?\? KP; K2 = m\.K2 \?\? K2;/);
  assert.match(w, /const key = D0 \+ '\/' \+ R \+ '\/' \+ KP;/, 'the cached density table is renewed when KP changes');
});

test('terrain shader: not more than 16 texture units', () => {   // WebGL 2 guarantees 16 per stage; one more breaks the terrain everywhere
  const names = new Set(), add = (text, skip = []) => { for (const m of text.matchAll(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?sampler\w+\s+([^;]+);/g)) for (const n of m[1].split(',')) { const [, id, , len] = n.trim().match(/^(\w+)(\[(\d+)\])?/) || []; if (id && !skip.includes(id)) for (let k = 0; k < (+len || 1); k++) names.add(id + (len ? k : '')); } };
  const g = src('graphics.js'), i = g.indexOf('function terrainFS(');
  add(g.slice(i, g.indexOf('}`;', i))); add(src('grounddetail.js'));
  assert.ok(names.has('forestMap') && names.has('detT') && names.has('waterMap'), [...names].join(' '));
  assert.ok(names.size <= 5, 'own samplers of the terrain (the shared ones and the photo rings take the other 11): ' + [...names].join(' '));
});
