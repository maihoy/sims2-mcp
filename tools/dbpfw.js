// Minimal DBPF writer for The Sims 2 packages. Resources are stored uncompressed (no DIR needed).
// usage (as a module): const { writePackage } = require('./dbpfw'); writePackage(file, [{ type, group, inst, data }, ...])
// Layout: 96-byte header, resource bodies, index of 24-byte entries (type, group, instance, instance2, offset, size).
'use strict';
const fs = require('fs');

function writePackage(file, entries) {
  if (!entries.length) throw new Error('a package needs at least one resource');
  const bodies = entries.map(e => (Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'latin1')));
  bodies.forEach((b, i) => { if (b.length === 0) throw new Error('empty resource #' + i); });
  const head = Buffer.alloc(96, 0);
  head.write('DBPF', 0, 'latin1');
  head.writeUInt32LE(1, 4);			// major version
  head.writeUInt32LE(1, 8);			// minor version
  head.writeUInt32LE(7, 32);			// index major version
  head.writeUInt32LE(2, 60);			// index minor version: 24-byte entries
  const indexOffset = 96 + bodies.reduce((n, b) => n + b.length, 0);
  head.writeUInt32LE(entries.length, 36);
  head.writeUInt32LE(indexOffset, 40);
  head.writeUInt32LE(entries.length * 24, 44);
  const idx = Buffer.alloc(entries.length * 24);
  let offset = 96;
  entries.forEach((e, i) => {
    idx.writeUInt32LE(e.type >>> 0, i * 24);
    idx.writeUInt32LE(e.group >>> 0, i * 24 + 4);
    idx.writeUInt32LE(e.inst >>> 0, i * 24 + 8);
    idx.writeUInt32LE(e.inst2 >>> 0, i * 24 + 12);
    idx.writeUInt32LE(offset, i * 24 + 16);
    idx.writeUInt32LE(bodies[i].length, i * 24 + 20);
    offset += bodies[i].length;
  });
  fs.writeFileSync(file, Buffer.concat([head, ...bodies, idx]));
  return { file, resources: entries.length, bytes: offset + idx.length };
}

module.exports = { writePackage };
