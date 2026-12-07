// One save profile in localStorage: key 'tiroljet.v1' = JSON
//   { v: 1, settings, records, stats, livery, unlocks, medals, xp, logbook, hints, home, meta }
// API (also ctx.save): get(path, def), set(path, value) (debounced write, ~0.3 s; flushed on pagehide), del(path), flush(),
// exportJSON() -> string, importJSON(text) -> bool (replaces the profile; old keys are not read again), data (live object).
// Paths are dotted: save.get('settings.quality'), save.set('records.raceBest', 93.4).
// Migration: every legacy 'tiroljet_*' key in OLD_KEYS is read ONCE (on the first load that sees it) into its path; the keys
// it has read are listed in meta.migrated, so they are never read again. The old keys are not deleted (this version).
// createSave(storage, opts) is the pure factory (unit tests: tests/unit/save.test.mjs, with a fake storage).
import { ctx } from './ctx.js';

export const KEY = 'tiroljet.v1';
const bool = v => v === '1' || v === 'true';
const num = v => (Number.isFinite(+v) && v !== '' && v != null ? +v : undefined);
const json = v => { try { return JSON.parse(v); } catch (e) { return undefined; } };
const idList = v => { const j = json(v); if (Array.isArray(j)) return j; if (j && typeof j === 'object') return Object.keys(j).filter(k => j[k]); return String(v).split(',').map(s => s.trim()).filter(Boolean); };
// [legacy key, path, decode]
export const OLD_KEYS = [
  ['tiroljet_quality', 'settings.quality', String],
  ['tiroljet_sound', 'settings.sound', bool],
  ['tiroljet_invert', 'settings.invert', bool],
  ['tiroljet_difficulty', 'settings.difficulty', String],
  ['tiroljet_start', 'settings.start', String],
  ['tiroljet_killcam', 'settings.killcam', bool],
  ['tiroljet_minizoom', 'settings.minizoom', num],
  ['tiroljet_weather', 'settings.weather', String],
  ['tiroljet_gputip', 'hints.gputipDismissed', v => v === '0'],
  ['tiroljet_tutorial_done', 'hints.tutorialDone', bool],
  ['tiroljet_best', 'records.raceBest', num],
  ['tiroljet_combat_best', 'records.combatBest', num],
  ['tiroljet_livery', 'livery.id', String],
  ['tiroljet_livery_custom', 'livery.custom', json],
  ['tiroljet_unlocks', 'unlocks.liveries', idList],
];
const blank = () => ({ v: 1, settings: {}, records: {}, stats: {}, livery: {}, unlocks: { liveries: [] }, medals: {}, xp: 0, logbook: [], hints: {}, home: null, meta: { migrated: [] } });

function walk(o, path, make) {
  const ks = String(path).split('.'); let cur = o;
  for (let i = 0; i < ks.length - 1; i++) {
    if (cur[ks[i]] == null || typeof cur[ks[i]] !== 'object') { if (!make) return [null, null]; cur[ks[i]] = {}; }
    cur = cur[ks[i]];
  }
  return [cur, ks[ks.length - 1]];
}
// merge a loaded / imported object over the blank profile (missing sections come back, wrong types are dropped)
function normalise(o) {
  const d = blank();
  if (!o || typeof o !== 'object') return d;
  for (const k of Object.keys(d)) {
    if (!(k in o)) continue;
    const a = d[k], b = o[k];
    if (Array.isArray(a)) { if (Array.isArray(b)) d[k] = b; }
    else if (a && typeof a === 'object') { if (b && typeof b === 'object' && !Array.isArray(b)) d[k] = { ...a, ...b }; }
    else if (k === 'xp') d[k] = Math.max(0, +b || 0);
    else d[k] = b;
  }
  for (const k of Object.keys(o)) if (!(k in d)) d[k] = o[k];   // keep unknown sections of newer versions
  if (!Array.isArray(d.unlocks.liveries)) d.unlocks.liveries = [];
  if (!Array.isArray(d.meta.migrated)) d.meta.migrated = [];
  d.v = 1;
  return d;
}

export function createSave(storage, { delay = 300, timers = globalThis } = {}) {
  const get0 = k => { try { return storage?.getItem(k) ?? null; } catch (e) { return null; } };
  const raw = get0(KEY);
  let data = normalise(raw ? json(raw) : null), timer = null, dirty = false;
  const migrated = [];
  // one-time read of the legacy keys (only those not read before; a value already in the profile wins)
  for (const [key, path, dec] of OLD_KEYS) {
    if (data.meta.migrated.includes(key)) continue;
    const v = get0(key); if (v == null) continue;
    data.meta.migrated.push(key); migrated.push(key);
    const val = dec(v); if (val === undefined) continue;
    const [o, k] = walk(data, path, true);
    if (o[k] === undefined || (Array.isArray(o[k]) && !o[k].length)) o[k] = val;
  }
  const write = () => {
    if (timer) { timers.clearTimeout(timer); timer = null; }
    if (!dirty) return true;
    dirty = false;
    try { storage?.setItem(KEY, JSON.stringify(data)); return true; } catch (e) { console.warn('save: write failed', e); return false; }
  };
  const schedule = () => { dirty = true; if (!timer) timer = timers.setTimeout(write, delay); };
  if (migrated.length || !raw) schedule();

  const api = {
    get data() { return data; },
    migrated,
    get(path, def) {
      const [o, k] = walk(data, path, false);
      const v = o ? o[k] : undefined;
      return v === undefined ? def : v;
    },
    set(path, value) {
      const [o, k] = walk(data, path, true);
      if (o[k] === value && (value === null || typeof value !== 'object')) return value;
      o[k] = value; schedule();
      return value;
    },
    del(path) { const [o, k] = walk(data, path, false); if (o && k in o) { delete o[k]; schedule(); } },
    // mutate in place (arrays / objects): save.update('logbook', l => { l.push(e); })
    update(path, fn, def) { const cur = api.get(path, def); const r = fn(cur); api.set(path, r === undefined ? cur : r); dirty = true; schedule(); return api.get(path); },
    flush: write,
    exportJSON: () => JSON.stringify({ ...data, exported: new Date().toISOString(), game: 'Tirol Jet' }, null, 1),
    importJSON(text) {
      const o = typeof text === 'string' ? json(text) : text;
      if (!o || typeof o !== 'object' || Array.isArray(o) || (o.v != null && o.v !== 1)) return false;
      const d = normalise(o); delete d.exported; delete d.game;
      // the imported profile replaces this one; legacy keys stay "already read" (they would overwrite nothing anyway)
      d.meta.migrated = [...new Set([...d.meta.migrated, ...OLD_KEYS.map(k => k[0])])];
      data = d; dirty = true; write();
      ctx.emit?.('saveImported', {});
      return true;
    },
  };
  return api;
}

const storage = (() => { try { const s = globalThis.localStorage; s?.getItem('x'); return s || null; } catch (e) { return null; } })();
export const save = createSave(storage);
ctx.save = save;
if (typeof addEventListener === 'function') {
  addEventListener('pagehide', () => save.flush());
  addEventListener('beforeunload', () => save.flush());
}
// download / pick a file (menu: Einstellungen -> Spielstand)
export function downloadSave() {
  save.flush();
  const blob = new Blob([save.exportJSON()], { type: 'application/json' });
  const a = document.createElement('a'), d = new Date(), z = n => String(n).padStart(2, '0');
  a.href = URL.createObjectURL(blob); a.download = `tirol-jet-spielstand-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
export async function importSaveFile(file) {
  const text = await file.text();
  return save.importJSON(text);
}
