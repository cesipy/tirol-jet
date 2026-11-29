// Static checks of the module contract in ARCHITECTURE.md (no DOM needed).
import { readSrc, hasSrc, ROOT } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readSrc('main.js');
const m = main.match(/OPTIONAL\s*=\s*\[([^\]]*)\]|for \(const name of \[([^\]]*)\]/);
const OPT = m ? (m[1] || m[2]).match(/[\w-]+/g) : [];

test('main.js declares its optional modules', () => assert.ok(OPT.length >= 5, `found ${OPT.join(',')}`));

for (const name of OPT) {
  test(`optional module ${name}.js exports init() and/or update()`, { skip: !hasSrc(`${name}.js`) && `${name}.js not written yet` }, () => {
    const s = readSrc(`${name}.js`);
    assert.ok(/export\s+(async\s+)?function\s+(init|update)\b/.test(s), 'needs export function init / update');
    assert.ok(!/from\s+['"]\.\/main\.js['"]/.test(s), 'optional modules must not import main.js (circular boot)');
  });
}

test('every ctx.<field> published by a module is documented in ctx.js or ARCHITECTURE.md (report only)', () => {
  const docs = readSrc('ctx.js') + readFileSync(new URL('ARCHITECTURE.md', ROOT), 'utf8');
  const undocumented = new Set();
  for (const f of ['main.js', 'flight.js', 'hud.js', 'sky.js', 'world.js', 'weapons.js', 'race.js', ...OPT.map(n => n + '.js')]) {
    if (!hasSrc(f)) continue;
    for (const [, k] of readSrc(f).matchAll(/\bctx\.(\w+)\s*=(?!=)/g)) if (!new RegExp(`\\b${k}\\b`).test(docs)) undocumented.add(`${k} (${f})`);
  }
  if (undocumented.size) console.log(`  undocumented ctx fields: ${[...undocumented].join(', ')}`);
});
