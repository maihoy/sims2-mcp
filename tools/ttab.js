// Parser for TTAB, the pie-menu interaction table of a Sims 2 object. Read-only.
// Layout follows the open-source engine reimplementation NeoTS2 (src/formats/ttab.cpp).
// The "interaction number" used by scripts and by the queue (Push Interaction) is a line's stringIndex:
// the engine takes "the first line whose string index is id".
'use strict';

function parseTTAB(d) {
  let o = 64;
  const need = n => { if (o + n > d.length) throw new Error(`TTAB: read past the end at ${o}+${n} of ${d.length}`); };
  const u16 = () => { need(2); const v = d.readUInt16LE(o); o += 2; return v; }, u32 = () => { need(4); const v = d.readUInt32LE(o); o += 4; return v; };
  const i16 = () => { need(2); const v = d.readInt16LE(o); o += 2; return v; }, i32 = () => { need(4); const v = d.readInt32LE(o); o += 4; return v; };
  const f32 = () => { need(4); const v = d.readFloatLE(o); o += 4; return v; };
  // one advertised motive effect: three 16-bit values (min, delta, type; in newer tables type comes first)
  const effects = (n, typeFirst) => { if (n > 100000) throw new Error('TTAB: implausible effect count ' + n); for (let k = 0; k < n; k++) { if (typeFirst) i16(); i16(); i16(); if (!typeFirst) i16(); } };
  const settings = l => { l.flags = u32(); l.stringIndex = u32(); l.attenuationCode = u32(); l.attenuation = f32(); l.autonomy = u32(); l.joiningIndex = i32(); };
  const first = i16(), second = i16();
  let version, entries;
  if (first === -1 && second === -1) { version = u32(); u32(); entries = u16(); } else { entries = first & 0xFFFF; version = second & 0xFFFF; if (version < 8) throw new Error('TTAB: unknown version ' + version); if (version > 8) o += 1; }
  const lines = [];
  for (let i = 0; i < entries; i++) {
    const line = { line: i, action: u16(), test: u16() };
    if (version < 0x44) { const n = u32(); settings(line); effects(n, false); }
    else {
      const groupSizes = [];
      if (version < 0x54) { const groups = version < 0x53 ? 7 : 11; for (let g = 0; g < groups; g++) groupSizes.push(u32()); }
      settings(line);
      if (version >= 0x45) line.value1 = u16();
      if (version >= 0x46) line.value2 = u32();
      if (version > 0x49) line.memoryMultiplier = f32();
      if (version > 0x4B) { line.iconGuid = u32(); line.iconIndex = u32(); }
      if (version < 0x54) { for (const n of groupSizes) effects(n, false); }
      else { for (let g = u32(); g > 0; --g) effects(u32(), true); for (let g = u32(); g > 0; --g) for (let k = u32(); k > 0; --k) effects(u32(), true); }
    }
    lines.push(line);
  }
  return { version, lines, consumed: o, length: d.length };
}

module.exports = { parseTTAB };
