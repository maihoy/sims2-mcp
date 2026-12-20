// Pie-menu interactions of an object by GUID: the number "Push|sim|object|number" needs, with the name.
// The number is a line's string index (see ttab.js). Maxis object definitions live in the same resource
// group as their scripts and tables; mod objects usually in 0xFFFFFFFF - so the table is looked up in the
// definition's own group.
// usage: node pielist.js <gameRoot> <guidHex|decimal> [<downloadsFolder>] [nameRegex]
'use strict';
const fs = require('fs');
const path = require('path');
const { readPackage, getBody, close, hex8 } = require('./dbpf');
const { parseTTAB } = require('./ttab');
const T = require('./ts2');

const [gameRoot, guidArg, downloads, pat] = process.argv.slice(2);
if (!gameRoot || !guidArg) { console.log('usage: node pielist.js <gameRoot> <guid> [<downloadsFolder>] [nameRegex]'); process.exit(1); }
const guid = guidArg.toLowerCase().startsWith('0x') ? parseInt(guidArg, 16) : (/^\d+$/.test(guidArg) ? parseInt(guidArg, 10) : parseInt(guidArg, 16));
const OBJD = 0x4F424A44, TTAB = 0x54544142, TTAS = 0x54544173;
const re = pat ? new RegExp(pat, 'i') : null;
const files = fs.readdirSync(gameRoot).map(ep => path.join(gameRoot, ep, 'TSData', 'Res', 'Objects', 'objects.package')).filter(p => fs.existsSync(p));
if (downloads) (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (/\.package$/i.test(e.name)) files.push(p); } })(downloads);
for (const f of files) {
  const pk = readPackage(f);
  for (const r of pk.res) {
    if (r.type !== OBJD) continue;
    const d = getBody(pk, r).data;
    if (d.length < 0x70 || (d.readUInt32LE(0x5C) >>> 0) !== (guid >>> 0)) continue;
    const name = T.cstr(d, 0, 64).s, ttab = d.readUInt16LE(0x4E);
    console.log(`"${name}"  GUID ${hex8(guid)}  definition ${hex8(r.group)}/${hex8(r.inst)}  table 0x${ttab.toString(16).toUpperCase()}  from ${f.includes('Downloads') ? 'Downloads' + path.sep + path.relative(downloads, path.dirname(f)) : path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f)))))}`);
    const tb = pk.res.find(x => x.type === TTAB && x.inst === ttab && x.group === r.group);
    const ta = pk.res.find(x => x.type === TTAS && x.inst === ttab && x.group === r.group);
    if (!tb || !ta) { console.log(`  no TTAB/TTAs 0x${ttab.toString(16).toUpperCase()} in group ${hex8(r.group)} (${tb ? '' : 'TTAB missing '}${ta ? '' : 'TTAs missing'})`); close(pk); process.exit(0); }
    let t; try { t = parseTTAB(getBody(pk, tb).data); } catch (err) { console.log('  TTAB parse failed: ' + err.message); close(pk); process.exit(1); }
    const english = {};
    T.readTextList(getBody(pk, ta).data, 64).strings.forEach((s, i) => { if (s.used === 1) english[i] = s.s; });
    console.log(`  TTAB version 0x${t.version.toString(16).toUpperCase()}, ${t.lines.length} lines, ${t.consumed === t.length ? 'parsed exactly' : `parsed to ${t.consumed} of ${t.length} bytes`}`);
    t.lines.forEach(l => { const text = english[l.stringIndex]; if (text === undefined) return; if (re && !re.test(text)) return; console.log(`  ${String(l.stringIndex).padStart(4)} (0x${l.stringIndex.toString(16).toUpperCase()})  "${text}"   line ${l.line}: action 0x${l.action.toString(16).toUpperCase()}, test 0x${l.test.toString(16).toUpperCase()}, flags 0x${l.flags.toString(16).toUpperCase()}`); });
    close(pk);
    process.exit(0);
  }
  close(pk);
}
console.log(`no object definition with GUID ${hex8(guid)} found in ${files.length} packages`);
