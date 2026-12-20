// Minimal read-only DBPF (The Sims 2 .package) parser with lazy, on-demand body reads.
// Supports DBPF 1.0/1.1 with index 7.0 (20-byte entries) and 7.1 (24-byte entries).
// All header/index DWORDs are little-endian. Compression is marked by a DIR resource
// (type/group 0xE86B1EEF); compressed bodies carry a 9-byte header + byte-oriented QFS stream.
'use strict';
const fs = require('fs');

const T_DIR = 0xE86B1EEF;
const PAGE = 96;

function typeStr(t) {
  let s = '';
  for (const sh of [24, 16, 8, 0]) { const c = t >>> sh & 0xFF; s += (c >= 0x20 && c <= 0x7E) ? String.fromCharCode(c) : '.'; }
  return s;
}
function hex8(n) { return '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0'); }

// Byte-oriented QFS ("refpack") used by The Sims 2.
function qfs(src, expected) {
  const out = Buffer.alloc(expected);
  let sp = 0, op = 0;
  const plain = (n) => {
    if (op + n > expected || sp + n > src.length) throw new Error(`plain overflow n=${n} op=${op} sp=${sp}`);
    src.copy(out, op, sp, sp + n); sp += n; op += n;
  };
  const back = (offset, len) => {
    const from = op - offset;
    if (from < 0 || op + len > expected) throw new Error(`bad copy off=${offset} len=${len} at ${op}`);
    for (let i = 0; i < len; i++) { out[op] = out[from + i]; op++; }
  };
  for (;;) {
    if (sp >= src.length) return { data: out, terminated: false };
    const cc = src[sp++];
    if (cc >= 0xFC) { plain(cc & 0x03); return { data: out, terminated: cc === 0xFC }; }
    if (cc >= 0xE0) { plain(((cc & 0x1F) << 2) + 4); continue; }
    if (cc >= 0xC0) {
      const b1 = src[sp++], b2 = src[sp++], b3 = src[sp++];
      plain(cc & 0x03);
      back(((cc & 0x10) << 12) + (b1 << 8) + b2 + 1, ((cc & 0x0C) << 6) + b3 + 5);
      continue;
    }
    if (cc >= 0x80) {
      const b1 = src[sp++], b2 = src[sp++];
      plain((b1 & 0xC0) >> 6);
      back(((b1 & 0x3F) << 8) + b2 + 1, (cc & 0x3F) + 4);
      continue;
    }
    const b1 = src[sp++];
    plain(cc & 0x03);
    back(((cc & 0x60) << 3) + b1 + 1, ((cc & 0x1C) >> 2) + 3);
  }
}

function readAt(fd, offset, length) {
  const b = Buffer.alloc(length);
  const n = fs.readSync(fd, b, 0, length, offset);
  return n === length ? b : b.subarray(0, n);
}

function readPackage(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = readAt(fd, 0, PAGE);
    if (head.toString('ascii', 0, 4) !== 'DBPF') throw new Error('not DBPF: ' + file);
    const major = head.readUInt32LE(4), minor = head.readUInt32LE(8);
    const indexMajor = head.readUInt32LE(32);
    const indexMinor = head.readUInt32LE(60);
    const count = head.readUInt32LE(36);
    const indexOff = head.readUInt32LE(40);
    const indexSize = head.readUInt32LE(44);
    const entrySize = count > 0 ? Math.floor(indexSize / count) : (indexMinor >= 2 ? 24 : 20);
    if (![20, 24].includes(entrySize)) throw new Error(`unsupported index entry size ${entrySize} in ${file}`);
    const index = readAt(fd, indexOff, count * entrySize);
    const res = [];
    for (let i = 0; i < count; i++) {
      const o = i * entrySize;
      res.push({
        i, type: index.readUInt32LE(o), typeStr: '', group: index.readUInt32LE(o + 4),
        inst: index.readUInt32LE(o + 8), inst2: entrySize === 24 ? index.readUInt32LE(o + 12) : 0,
        off: index.readUInt32LE(o + (entrySize === 24 ? 16 : 12)), csize: index.readUInt32LE(o + (entrySize === 24 ? 20 : 16)),
      });
    }
    for (const r of res) r.typeStr = typeStr(r.type);

    // DIR lists the compressed entries: type, group, instance, [instance2 when index 7.1], decompressed size.
    const compressed = new Map();
    const dirEntrySize = entrySize === 24 ? 20 : 16;
    for (const d of res.filter(r => r.type === T_DIR && r.group === T_DIR)) {
      const body = readAt(fd, d.off, d.csize);
      for (let o = 0; o + dirEntrySize <= body.length; o += dirEntrySize) {
        const inst = body.readUInt32LE(o + 8);
        const inst2 = dirEntrySize === 20 ? body.readUInt32LE(o + 12) : 0;
        compressed.set([body.readUInt32LE(o), body.readUInt32LE(o + 4), inst, inst2].join('/'), body.readUInt32LE(o + dirEntrySize - 4));
      }
    }
    for (const r of res) r.compressed = compressed.has([r.type, r.group, r.inst, r.inst2].join('/'));
    return { file, fd, version: `${major}.${minor}`, indexVersion: `${indexMajor}.${indexMinor}`, count, indexOff, indexSize, entrySize, res, compressedCount: compressed.size };
  } catch (e) { fs.closeSync(fd); throw e; }
}

function getBody(pk, r) {
  const raw = readAt(pk.fd, r.off, r.csize);
  if (!r.compressed) return { data: raw, stats: null };
  if (raw.readUInt16LE(4) !== 0xFB10) throw new Error(`expected QFS signature at ${r.off}, got 0x${raw.readUInt16LE(4).toString(16)}`);
  const csize = raw.readUInt32LE(0);
  const usize = (raw[6] << 16) | (raw[7] << 8) | raw[8];
  const q = qfs(raw.subarray(9, csize), usize);
  return { data: q.data, stats: { terminated: q.terminated }, usize, csize };
}

// Convenience: read whole packages (mod files) with all bodies decoded in memory.
function loadAll(file) {
  const copy = Object.assign({}, readPackage(file));
  copy.res = copy.res.map(r => Object.assign({}, r));
  copy.buf = null;
  for (const r of copy.res) r.data = getBody(copy, r).data;
  return copy;
}
function close(pk) { if (pk.fd !== undefined) fs.closeSync(pk.fd); pk.fd = undefined; }

module.exports = { readPackage, getBody, typeStr, hex8, qfs, loadAll, close };
