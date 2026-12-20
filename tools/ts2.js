// The Sims 2 resource decoders + SimAntics tables (data owners, operators, primitives).
'use strict';

const PRIMS = {
  0x00: 'Sleep', 0x01: 'Generic Sims Call', 0x02: 'Expression', 0x03: 'Find Best Interaction', 0x04: '~(old)Grab', 0x05: '~(old)Drop',
  0x06: '~(old)Change Suit', 0x07: 'Refresh', 0x08: 'Random Number', 0x09: '~(old)Burn', 0x0A: 'Tutorial', 0x0B: 'Get Distance To',
  0x0C: 'Get Direction To', 0x0D: 'Push Interaction', 0x0E: 'Find Best Object for Function', 0x0F: 'Break Point', 0x10: 'Find Location For',
  0x11: 'Idle for Input', 0x12: 'Remove Object Instance', 0x13: 'Make New Character', 0x14: 'Run Functional Tree', 0x15: '~Show String',
  0x16: 'Turn Body Towards', 0x17: 'Play/Stop Sound Event', 0x18: '~(old)Relationship', 0x19: 'Alter Budget', 0x1A: 'Relationship',
  0x1B: 'Go To Relative Position', 0x1C: 'Run Tree by Name', 0x1D: 'Set Motive Change', 0x1E: 'Gosub Found Action', 0x1F: 'Set to Next',
  0x20: 'Test Object Type', 0x21: 'Find 5 Worst Motives', 0x22: 'UI Effect', 0x23: 'Camera Control', 0x24: 'Dialog', 0x25: 'Test Sim Interacting With',
  0x29: '~(old)Set Balloon', 0x2A: 'Create New Object Instance', 0x2B: '~(old)Drop Onto', 0x2C: '~(old)Animate Sim', 0x2D: 'Go To Routing Slot',
  0x2E: 'Snap', 0x2F: '~(old)Reach', 0x30: 'Stop ALL Sounds', 0x31: 'Notify Stack Object out of Idle', 0x32: 'Add/Change Action String',
  0x33: 'Manage Inventory', 0x69: 'Animate Object', 0x6A: 'Animate Sim', 0x6B: 'Animate Overlay', 0x6C: 'Animate Stop', 0x6D: 'Change Material',
  0x6E: 'Look At', 0x6F: 'Change Light', 0x70: 'Effect Stop/Start', 0x71: 'Snap Into', 0x72: 'Assign Locomotion Animations', 0x73: 'Debug',
  0x74: 'Reach/Put', 0x75: 'Age', 0x76: 'Array Operation', 0x77: 'Message', 0x78: 'RayTrace', 0x79: 'Change Outfit', 0x7A: 'On Timer',
  0x7B: 'Cinematic', 0x7C: 'Want Satisfy', 0x7D: 'Influence', 0x7E: 'LUA',
};

const OWNERS = {
  0x00: 'My Attribute', 0x01: "Stack Obj's Attribute", 0x02: 'My Semi Attribute', 0x03: 'My', 0x04: "Stack Object's",
  0x05: "Stack Objects Semi Attribute", 0x06: 'Global', 0x07: 'Literal', 0x08: 'Temp', 0x09: 'Parameter', 0x0A: 'Stack Object ID',
  0x0B: 'Temporary Storage[temp]', 0x0C: 'Check tree ad range', 0x0D: "Stack obj's Temporary Storage", 0x0E: 'My motives',
  0x0F: "Stack obj's motives", 0x10: "Stack object's slot", 0x11: "Stack obj's motive[temp]", 0x12: 'My person data',
  0x13: "Stack obj's person data", 0x14: 'My slot', 0x15: "Stack object's definition", 0x16: 'Stack obj attr[stack param]',
  0x17: 'Room [temp 0]', 0x18: 'Neighbor in stack object', 0x19: 'Local', 0x1A: 'Constant', 0x1B: '(unused)', 0x1C: 'Check tree ad personality var',
  0x1D: 'check tree ad min', 0x1E: 'my person data [temp]', 0x1F: "Stack obj's person data [temp]", 0x20: "Neighbor's person data",
  0x21: 'Job data [temp 0,1]', 0x22: 'Neighborhood data', 0x23: "Stack object's function", 0x24: 'My type attr', 0x25: "Stack obj's type attr",
  0x26: "Neighbor's Object Definition", 0x27: 'Temporary Token', 0x28: "Stack Object's Temporary Token", 0x29: 'My Object Array Iterator Index',
  0x2A: "Stack Object's Object Array Iterator Index", 0x2B: 'My Object Array Iterator Data', 0x2C: "Stack Object's Object Array Iterator Data",
  0x2D: 'My Object Array Element At Temp', 0x2E: "Stack Object's Object Array Element At Temp", 0x2F: 'Constants [temp]', 0x30: 'My Slot [temp]',
  0x31: 'Stack Objects Slot [temp]', 0x32: 'Stack obj Semi attr[stack param]', 0x33: "Stack Object's Master Definition",
};
// Which label table (STR# in group 0x7FE59FD0) names the argument of each owner, when it is a named index.
const OWNER_LABEL_TABLE = { 0x03: 0x8D, 0x04: 0x8D, 0x06: 0x81, 0x0C: 0x86, 0x0E: 0x86, 0x0F: 0x86, 0x12: 0xC8, 0x13: 0xC8, 0x15: 0xCC, 0x18: 0xDD, 0x1C: 0x86, 0x1D: 0x86, 0x20: 0xC8, 0x21: 0xF3, 0x22: 0xF9, 0x23: 0xC9, 0x26: 0xCC, 0x33: 0xCC };

const OPS = {
  0x00: '>', 0x01: '<', 0x02: '==', 0x03: '+=', 0x04: '-=', 0x05: ':=', 0x06: '*=', 0x07: '/=', 0x08: 'flag-set?', 0x09: 'set-flag',
  0x0A: 'clear-flag', 0x0B: '++and<', 0x0C: 'mod=', 0x0D: 'and=', 0x0E: '>=', 0x0F: '<=', 0x10: '!=', 0x11: '--and>', 0x12: 'or=', 0x13: 'xor=',
};

const CP1252 = new TextDecoder('windows-1252');
function cleanText(s) { return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, m => `\\x${m.charCodeAt(0).toString(16).padStart(2, '0')}`); }
function decode1252(b, start, end) { return cleanText(CP1252.decode(b.subarray(start, end))); }

function cstr(b, o, max) {
  let e = o;
  const lim = Math.min(b.length, max === undefined ? b.length : o + max);
  while (e < lim && b[e] !== 0) e++;
  return { s: decode1252(b, o, e), end: Math.min(e + 1, lim) };
}

// TS2 text list: u16 format (0xFFFD ascii / 0xFFFE utf16), u16 count, entries [flags u8][string\0][translator note\0].
function readTextList(d, o) {
  const fmt = d.readUInt16LE(o); o += 2;
  const count = d.readUInt16LE(o); o += 2;
  const out = [];
  const readZ = (p) => {
    if (fmt === 0xFFFE) {
      let e = p;
      while (e + 1 < d.length && d.readUInt16LE(e) !== 0) e += 2;
      return { s: cleanText(d.toString('utf16le', p, Math.min(e, d.length))), end: Math.min(e + 2, d.length) };
    }
    const r = cstr(d, p); return { s: r.s, end: r.end };
  };
  for (let i = 0; i < count && o < d.length; i++) {
    const flag = d[o++];
    const s = readZ(o); o = s.end;
    const n = readZ(o); o = n.end;
    out.push({ used: flag, s: s.s, note: n.s });
  }
  return { fmt, strings: out, end: o };
}

function decSTR(d) {
  const name = cstr(d, 0, 64).s;
  const t = readTextList(d, 64);
  return { name, strings: t.strings.map(x => x.s) };
}

function decBCON(d) {
  const name = cstr(d, 0, 64).s;
  const count = d[64], flag = d[65];
  const values = [];
  // value width is decided by the bytes actually present (the flag byte is not reliable: 0x80 is seen with 16-bit values)
  const avail = d.length - 66, width = count > 0 && avail >= count * 4 && (flag & 0x80) ? 4 : (count > 0 && avail >= count * 2 ? 2 : 1);
  let o = 66;
  for (let i = 0; i < count && o + width <= d.length; i++) {
    values.push(width === 4 ? d.readInt32LE(o) : width === 2 ? d.readInt16LE(o) : d.readInt8(o));
    o += width;
  }
  return { name, flag, values, width };
}

function decTRCN(d) {
  const name = cstr(d, 0, 64).s;
  let o = 64;
  const sig = d.toString('latin1', o, o + 4); o += 4;
  const unk = d.readUInt32LE(o); o += 4;
  const zero = d.readUInt32LE(o); o += 4;
  const n = d.readUInt32LE(o); o += 4;
  const labels = [];
  for (let i = 0; i < n; i++) {
    if (o + 9 > d.length) break;
    const used = d.readUInt32LE(o), id = d.readUInt32LE(o + 4), len = d[o + 8];
    o += 9;
    const s = decode1252(d, o, Math.min(o + len, d.length));
    o += len;
    let def = null, min = null, max = null;
    if (o + 6 <= d.length) { def = d.readInt16LE(o); min = d.readInt16LE(o + 2); max = d.readInt16LE(o + 4); }
    o += 6; // record = used(4) + id(4) + len(1) + name + default(2) + min(2) + max(2)  -> 15 + len bytes exactly
    // ids are all zero in these files, so the label index is the record order
    labels.push({ used, id: i, storedId: id, s, def, min, max });
  }
  return { name, sig, unk, zero, labels };
}

function decTPRP(d) {
  const name = cstr(d, 0, 64).s;
  let o = 64;
  const sig = d.toString('latin1', o, o + 4); o += 4;
  const ver = d.readUInt32LE(o); o += 4; o += 4;
  const np = d.readUInt32LE(o); o += 4;
  const nl = d.readUInt32LE(o); o += 4;
  const read = (n) => { const a = []; for (let i = 0; i < n && o < d.length; i++) { const len = d[o++]; a.push(decode1252(d, o, o + len)); o += len; } return a; };
  const params = read(np), locals = read(nl);
  return { name, sig, ver, params, locals };
}

function decGLOB(d) {
  const name = cstr(d, 0, 64).s;
  const len = d[64];
  return { name, semi: decode1252(d, 65, 65 + len) };
}

function decOBJD(d) {
  const name = cstr(d, 0, 64).s;
  return {
    name, version: d.readUInt16LE(0x40),
    guid: d.readUInt32LE(0x5C), isGlobal: d.readUInt16LE(0x6C), ttab: d.readUInt16LE(0x49), ctss: d.readUInt32LE(0x6B),
  };
}

// OBJf: name[64], 'fJBO' at 0x48, u32 version, then 4-byte slots [guardian u16][action u16]; slot index = function id
// (0 init, 1 main, 2 load). Verified byte by byte against Story Progression controllers on 2026-12-21.
function decOBJf(d) {
  const name = cstr(d, 0, 64).s;
  let h = -1;
  for (let i = 64; i <= 80 && i + 8 <= d.length; i++) if (d.readUInt32LE(i) === 0x4F424A66) { h = i; break; }
  if (h < 0) return { name, raw: d.subarray(64, 128) };
  const version = d.readUInt32LE(h + 4);
  const slots = [];
  for (let o = h + 8; o + 4 <= d.length; o += 4) { const g = d.readUInt16LE(o), a = d.readUInt16LE(o + 2); if (g || a) slots.push({ id: slots.length, guardian: g, action: a }); else break; }
  const funcs = slots.map(s => s.action);
  return { name, headerAt: h, version, slots, funcs };
}

// NREF is only the object name, zero-terminated, without the 64-byte header other resources have.
function decNREF(d) {
  return { name: decode1252(d, 0, d.length).replace(/\0.*$/, ''), refs: [] };
}

function bhavHeader(d) {
  return {
    name: cstr(d, 0, 64).s,
    sig: d.readUInt16LE(64), count: d.readUInt16LE(66), treeType: d[68], params: d[69], locals: d[70], flag: d[71], version: d.readUInt32LE(72),
  };
}
function bhavLayout(sig) {
  if (sig <= 0x8002) return { headerSize: 12, instrLen: 12 };
  if (sig <= 0x8004) return { headerSize: 12, instrLen: 20 };
  if (sig <= 0x8006) return { headerSize: 12, instrLen: 21 };
  return { headerSize: sig >= 0x8009 ? 13 : 12, instrLen: 23 };
}
function readInstruction(d, o, sig) {
  const opStart = sig <= 0x8004 ? 4 : sig <= 0x8006 ? 5 : 7;
  const wide = sig >= 0x8007;
  const gt = wide ? d.readUInt16LE(o + 2) : d[o + 2];
  const gf = wide ? d.readUInt16LE(o + 4) : d[o + 3];
  return { opcode: d.readUInt16LE(o), gt, gf, nodeVersion: sig >= 0x8005 ? d[o + (wide ? 6 : 4)] : 0, op: d.subarray(o + opStart, o + opStart + 16) };
}

function target(t, wide) {
  const T = wide ? 0xFFFD : 0xFD, F = wide ? 0xFFFE : 0xFE, E = wide ? 0xFFFC : 0xFC;
  if (t === T) return 'TRUE'; if (t === F) return 'FALSE'; if (t === E) return 'ERROR';
  return String(t);
}

module.exports = { PRIMS, OWNERS, OWNER_LABEL_TABLE, OPS, cstr, readTextList, decSTR, decBCON, decTRCN, decTPRP, decGLOB, decOBJD, decOBJf, decNREF, bhavHeader, bhavLayout, readInstruction, target };
