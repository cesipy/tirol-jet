// Reference decoder for data/buildings.js (see tools/encode_buildings.py):
//  data: ALWAYS the legacy stream (u8 npts, u8 h, u8 type, npts × i16 x,z) – also for v2
//  ext (v2): per building u16 h_dm, u16 eave_dm, u8 roof, u8 flags, u8 levels, u8 0, [rgb roof if flags&2], [rgb wall if flags&4]
export function decodeBuildings(B) {
  const u8 = Buffer.from(B.data, 'base64'), recs = [];
  let off = 0, bad = 0;
  while (off + 3 <= u8.length) {
    const npts = u8[off], h = u8[off + 1], type = u8[off + 2];
    off += 3;
    if (off + npts * 4 > u8.length) { bad++; break; }
    const pts = [];
    for (let k = 0; k < npts; k++, off += 4) pts.push([u8.readInt16LE(off), u8.readInt16LE(off + 2)]);
    recs.push({ npts, h, type, pts });
  }
  let extTrailing = 0;
  if (B.ext) {
    const e = Buffer.from(B.ext, 'base64'); let o = 0;
    for (const r of recs) {
      if (o + 8 > e.length) { bad++; break; }
      r.hdm = e.readUInt16LE(o) / 10; r.eave = e.readUInt16LE(o + 2) / 10; r.roof = e[o + 4]; r.flags = e[o + 5]; r.levels = e[o + 6];
      o += 8; if (r.flags & 2) o += 3; if (r.flags & 4) o += 3;
    }
    extTrailing = e.length - o;
  }
  return { recs, trailing: u8.length - off, extTrailing, bad };
}

