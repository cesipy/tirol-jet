// Plumbing bundle: event bus (ctx.js), save profile (save.js: migration, get/set, debounced write, export/import round trip),
// XP / rank / medal / landing / unlock rules (progress.js).
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod: C } = await tryImport('ctx.js');
const { mod: S } = await tryImport('save.js');
const { mod: P } = await tryImport('progress.js');
const ctx = C?.ctx;

// ---------------------------------------------------------------- event bus
test('bus: on / emit / unsubscribe, payload + name reach the listener', () => {
  const got = [];
  const off = ctx.on('t.a', (d, n) => got.push([n, d.x]));
  assert.equal(ctx.emit('t.a', { x: 1 }), 1);
  off();
  assert.equal(ctx.emit('t.a', { x: 2 }), 0);
  assert.deepEqual(got, [['t.a', 1]]);
});
test('bus: a throwing listener is logged, the emitter and the other listeners carry on', () => {
  const err = console.error; let logged = 0; console.error = () => { logged++; };
  try {
    const seen = [];
    const o1 = ctx.on('t.b', () => { throw new Error('boom'); }), o2 = ctx.on('t.b', d => seen.push(d.v));
    assert.doesNotThrow(() => ctx.emit('t.b', { v: 7 }));
    assert.deepEqual(seen, [7]); assert.equal(logged, 1);
    o1(); o2();
  } finally { console.error = err; }
});
test('bus: unsubscribing inside a listener is safe; "*" sees every event; emit without data gives {}', () => {
  const seen = []; let off;
  off = ctx.on('t.c', () => { seen.push('once'); off(); });
  ctx.on('t.c', () => seen.push('two'));
  const offAll = ctx.on('*', (d, n) => { if (n.startsWith('t.c')) seen.push('*' + n); });
  ctx.emit('t.c'); ctx.emit('t.c');
  offAll();
  assert.deepEqual(seen, ['once', 'two', '*t.c', 'two', '*t.c']);
  let data = null; const o = ctx.on('t.d', d => { data = d; }); ctx.emit('t.d'); o();
  assert.deepEqual(data, {});
  assert.equal(typeof ctx.on('t.e', 'nope'), 'function');   // non-function: harmless no-op unsubscribe
});

// ---------------------------------------------------------------- save
function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}
function fakeTimers() {
  const q = [];
  return { q, setTimeout: fn => { q.push(fn); return q.length; }, clearTimeout: () => {}, run() { while (q.length) q.shift()(); } };
}
const LEGACY = {
  tiroljet_quality: 'high', tiroljet_sound: '0', tiroljet_invert: '1', tiroljet_difficulty: 'hard', tiroljet_start: 'muc', tiroljet_killcam: '0',
  tiroljet_minizoom: '2', tiroljet_weather: 'foehn', tiroljet_gputip: '0', tiroljet_tutorial_done: '1', tiroljet_best: '201.5',
  tiroljet_combat_best: '12450', tiroljet_livery: 'adler', tiroljet_livery_custom: '{"a":"#112233","b":"#445566","pattern":"digital"}',
  tiroljet_unlocks: '["gold"]',
};
test('save: first load migrates every legacy tiroljet_* key once, keeps the old keys', () => {
  const st = fakeStorage(LEGACY), tm = fakeTimers();
  const s = S.createSave(st, { timers: tm });
  assert.equal(s.migrated.length, Object.keys(LEGACY).length, 'all legacy keys read');
  assert.equal(S.OLD_KEYS.length >= 13, true);
  assert.equal(s.get('settings.quality'), 'high');
  assert.equal(s.get('settings.sound'), false);
  assert.equal(s.get('settings.invert'), true);
  assert.equal(s.get('settings.difficulty'), 'hard');
  assert.equal(s.get('settings.start'), 'muc');
  assert.equal(s.get('settings.killcam'), false);
  assert.equal(s.get('settings.minizoom'), 2);
  assert.equal(s.get('settings.weather'), 'foehn');
  assert.equal(s.get('hints.gputipDismissed'), true);
  assert.equal(s.get('hints.tutorialDone'), true);
  assert.equal(s.get('records.raceBest'), 201.5);
  assert.equal(s.get('records.combatBest'), 12450);
  assert.equal(s.get('livery.id'), 'adler');
  assert.deepEqual(s.get('livery.custom'), { a: '#112233', b: '#445566', pattern: 'digital' });
  assert.deepEqual(s.get('unlocks.liveries'), ['gold']);
  tm.run();
  assert.ok(st.m.has(S.KEY), 'profile written');
  assert.equal(st.m.get('tiroljet_best'), '201.5', 'old keys are not deleted');
  // second load: the old keys are not read again (a changed old value does not overwrite the profile)
  st.setItem('tiroljet_quality', 'low');
  const s2 = S.createSave(st, { timers: tm });
  assert.equal(s2.migrated.length, 0);
  assert.equal(s2.get('settings.quality'), 'high');
});
test('save: a legacy key that appears later is read once; a value already in the profile wins', () => {
  const st = fakeStorage(), tm = fakeTimers();
  const s = S.createSave(st, { timers: tm }); s.set('settings.start', 'lowi'); tm.run();
  st.setItem('tiroljet_start', 'muc'); st.setItem('tiroljet_minizoom', '1');
  const s2 = S.createSave(st, { timers: tm });
  assert.deepEqual(s2.migrated.sort(), ['tiroljet_minizoom', 'tiroljet_start']);
  assert.equal(s2.get('settings.start'), 'lowi');
  assert.equal(s2.get('settings.minizoom'), 1);
});
test('save: get / set with dotted paths, defaults, debounced single write', () => {
  const st = fakeStorage(), tm = fakeTimers();
  const s = S.createSave(st, { timers: tm });
  tm.run(); const writes0 = [...st.m.keys()].length;
  assert.equal(s.get('records.nope', 42), 42);
  assert.equal(s.get('a.b.c'), undefined);
  s.set('records.raceBest', 199); s.set('stats.flights', 3); s.set('deep.new.path', 'x');
  assert.equal(tm.q.length, 1, 'one pending write for several sets');
  tm.run();
  const saved = JSON.parse(st.m.get(S.KEY));
  assert.equal(saved.records.raceBest, 199); assert.equal(saved.stats.flights, 3); assert.equal(saved.deep.new.path, 'x');
  assert.equal(writes0, 1);
  s.update('logbook', l => { l.push({ n: 1 }); }, []);
  tm.run();
  assert.deepEqual(JSON.parse(st.m.get(S.KEY)).logbook, [{ n: 1 }]);
});
test('save: export / import round trip; invalid imports are refused', () => {
  const tm = fakeTimers(), a = S.createSave(fakeStorage(LEGACY), { timers: tm });
  a.set('xp', 2340); a.set('medals.race', 'silver'); a.update('logbook', l => { l.push({ end: 'landed', xp: 300 }); }, []);
  const text = a.exportJSON();
  const st = fakeStorage(), b = S.createSave(st, { timers: tm });
  assert.equal(b.importJSON(text), true);
  for (const p of ['xp', 'medals.race', 'settings.quality', 'records.raceBest', 'livery.id', 'unlocks.liveries', 'logbook']) assert.deepEqual(b.get(p), a.get(p), p);
  assert.equal(b.get('exported'), undefined, 'export metadata not stored');
  assert.ok(JSON.parse(st.m.get(S.KEY)).xp === 2340, 'import is written at once');
  assert.equal(b.importJSON('not json'), false);
  assert.equal(b.importJSON('[1,2]'), false);
  assert.equal(b.importJSON(JSON.stringify({ v: 2 })), false, 'other version');
  assert.equal(b.get('xp'), 2340, 'refused import changes nothing');
  // an imported profile with missing sections gets them back
  assert.equal(b.importJSON(JSON.stringify({ v: 1, xp: 5 })), true);
  assert.deepEqual(b.get('logbook'), []); assert.deepEqual(b.get('unlocks.liveries'), []);
});
test('save: a foreign JSON file is refused and changes nothing; values of the wrong type are dropped', () => {
  const st = fakeStorage(), s = S.createSave(st, { timers: fakeTimers() });
  s.set('xp', 2340); s.set('records.raceBest', 199); s.update('logbook', l => { l.push({ end: 'landed', xp: 300 }); }, []); s.flush();
  const before = st.m.get(S.KEY);
  for (const foreign of [{ name: 'three', version: '0.170.0' }, {}, { v: 1 }, { v: 1, name: 'x', dependencies: {} }, { v: 1, xp: 9, game: 'Other game' }]) {
    assert.equal(s.importJSON(JSON.stringify(foreign)), false, JSON.stringify(foreign));
    assert.equal(s.get('xp'), 2340); assert.equal(s.get('logbook').length, 1);
  }
  assert.equal(st.m.get(S.KEY), before, 'storage untouched');
  // a real profile with broken values in it: those are dropped, the rest counts
  assert.equal(s.importJSON(JSON.stringify({ v: 1, xp: '1200', records: { raceBest: 'fast', combatBest: 900 }, logbook: [null, 'x', { end: 'landed' }], stats: { flights: {}, kills: 4 }, settings: 'none' })), true);
  assert.equal(s.get('xp'), 1200); assert.equal(s.get('records.raceBest'), undefined); assert.equal(s.get('records.combatBest'), 900);
  assert.deepEqual(s.get('logbook'), [{ end: 'landed' }]); assert.equal(s.get('stats.flights', 0), 0); assert.equal(s.get('stats.kills'), 4);
  assert.equal(typeof s.get('settings'), 'object');
});
test('save: a second tab: its progress is taken over, own changes not written yet stay', () => {
  const st = fakeStorage(), ta = fakeTimers(), tb = fakeTimers();
  const a = S.createSave(st, { timers: ta }); a.set('xp', 100); a.flush();
  const b = S.createSave(st, { timers: tb });   // same profile, opened later
  b.set('xp', 900); b.set('records.raceBest', 180); b.flush();
  a.set('settings.view', 'cockpit');            // changed here, the write is still pending
  assert.equal(a.adopt(st.m.get(S.KEY)), true);
  assert.equal(a.get('xp'), 900); assert.equal(a.get('records.raceBest'), 180); assert.equal(a.get('settings.view'), 'cockpit');
  a.flush();
  const saved = JSON.parse(st.m.get(S.KEY));
  assert.equal(saved.xp, 900, "the other tab's XP survives the write of this one"); assert.equal(saved.settings.view, 'cockpit');
  assert.equal(a.adopt('{"name":"three"}'), false); assert.equal(a.get('xp'), 900);
});
test('save: no storage (private mode / node) still works in memory', () => {
  const s = S.createSave(null, { timers: fakeTimers() });
  s.set('settings.view', 'cockpit'); assert.equal(s.get('settings.view'), 'cockpit');
  assert.equal(s.flush(), true);
});

// ---------------------------------------------------------------- progress (XP / ranks / medals / unlocks)
test('ranks: Bundesheer order Rekrut .. Major, 1,000 XP each', () => {
  assert.equal(P.RANKS[0], 'Rekrut'); assert.equal(P.RANKS.at(-1), 'Major');
  for (const [a, b] of [['Gefreiter', 'Korporal'], ['Zugsführer', 'Wachtmeister'], ['Stabswachtmeister', 'Oberstabswachtmeister'], ['Vizeleutnant', 'Fähnrich'], ['Fähnrich', 'Leutnant'], ['Oberleutnant', 'Hauptmann']])
    assert.ok(P.rankIndex(a) < P.rankIndex(b), `${a} < ${b}`);
  assert.deepEqual([0, 999, 1000, 2340].map(x => P.rankOf(x).name), ['Rekrut', 'Rekrut', 'Gefreiter', 'Korporal']);
  const r = P.rankOf(2340); assert.equal(r.next, 'Zugsführer'); assert.equal(r.need, 3000); assert.ok(Math.abs(r.frac - 0.34) < 1e-9);
  const top = P.rankOf(1e7); assert.equal(top.name, 'Major'); assert.equal(top.next, null); assert.equal(top.frac, 1);
  assert.equal(P.rankOf(-5).name, 'Rekrut'); assert.equal(P.rankOf('x').xp, 0);
});
test('XP table: IDEAS.md points, wingman kills give nothing, crash -0', () => {
  assert.equal(P.xpFor('kill', { what: 'balloon', by: 'gun' }), 25);
  assert.equal(P.xpFor('kill', { what: 'drone', by: 'missile' }), 100);
  assert.equal(P.xpFor('kill', { what: 'drone', by: 'gun' }), 150);
  assert.equal(P.xpFor('kill', { what: 'fighter', by: 'missile', combat: true }), 150);
  assert.equal(P.xpFor('kill', { what: 'ace', by: 'gun', combat: true }), 200);
  assert.equal(P.xpFor('kill', { what: 'fighter', by: 'wingman', combat: true }), 0);
  assert.equal(P.xpFor('siteDestroyed', { by: 'bomb' }), 250);
  assert.equal(P.xpFor('siteDestroyed', { by: 'bomb', bullseye: true }), 400);
  assert.equal(P.xpFor('ring'), 50);
  assert.equal(P.xpFor('crash', { cause: 'CRASHED!' }), 0);
  assert.equal(P.xpFor('landed', { onRunway: true, sink: 1, offset: 1 }), 300);
  assert.equal(P.xpFor('landed', { onRunway: false, sink: 1, offset: 1 }), 0);
  assert.equal(P.xpFor('modeEnd', { mode: 'race', result: { time: 200 } }), 100 + 300);
  assert.equal(P.xpFor('modeEnd', { mode: 'race', result: { time: 999 } }), 100);
  assert.equal(P.xpFor('unknown'), 0);
});
test('landing grade: sink rate and centreline offset, A..D, max 300', () => {
  assert.deepEqual([P.landingGrade(1.0, 2).grade, P.landingGrade(1.0, 2).pts], ['A', 300]);
  assert.equal(P.landingGrade(2.0, 5).grade, 'B');
  assert.ok(P.landingGrade(3.2, 10).pts < P.landingGrade(2.0, 5).pts);
  assert.equal(P.landingGrade(5, 20).grade, 'D');
  assert.equal(P.landingGrade(1, 1, false).pts, 0);
  assert.equal(P.landingGrade(-1.2, -2).pts, 300, 'signs do not matter');
});
test('race medals + unlock rules', () => {
  assert.equal(P.raceMedal(200), 'gold'); assert.equal(P.raceMedal(250), 'silver'); assert.equal(P.raceMedal(300), 'bronze'); assert.equal(P.raceMedal(900), null);
  assert.equal(P.betterMedal('silver', 'gold'), 'gold'); assert.equal(P.betterMedal('gold', 'bronze'), 'gold'); assert.equal(P.betterMedal(null, null), null);
  assert.deepEqual(P.earnedUnlocks({ xp: 0 }), []);
  assert.deepEqual(P.earnedUnlocks({ xp: 1000 }), ['nacht']);
  assert.deepEqual(P.earnedUnlocks({ xp: 4000 }).sort(), ['nacht', 'poster', 'retro']);
  assert.ok(P.earnedUnlocks({ xp: 13000 }).includes('gold'), 'Hauptmann');
  assert.ok(P.earnedUnlocks({ xp: 0, raceMedal: 'gold' }).includes('gold'), 'gold race time');
  assert.ok(!P.earnedUnlocks({ xp: 0, raceMedal: 'silver' }).includes('gold'));
  assert.match(P.unlockText('gold'), new RegExp(`${P.rankName('Hauptmann')}.*Gold`));   // (rank display name per language: Captain / Hauptmann)
  assert.equal(P.unlockText('adler'), '', 'most liveries are free');
});

await assertImports(test);
