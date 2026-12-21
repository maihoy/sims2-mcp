// Where The Sims 2 Legacy Collection and its user folder are on this machine. Read-only: nothing here is
// written or changed, only looked for.
//
//   game root   SIMS2_GAME_ROOT, else a few usual install locations that really contain the game files
//   user folder SIMS2_USER_DIR, else "<Documents>\EA Games\The Sims 2 Legacy" (Documents as Windows knows it)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const USER_SUBFOLDER = path.join('EA Games', 'The Sims 2 Legacy');

// "Documents" may be redirected (OneDrive, a different drive): ask Windows rather than guess.
function documentsDir() {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Personal'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/.exec(out);
    if (m && m[1].trim()) return m[1].trim().replace(/%([^%]+)%/g, (all, name) => process.env[name] || all);
  } catch (err) { /* fall back to the default below */ }
  return path.join(os.homedir(), 'Documents');
}

function userDir(env = process.env) {
  return (env.SIMS2_USER_DIR && path.resolve(env.SIMS2_USER_DIR)) || path.join(documentsDir(), USER_SUBFOLDER);
}

// The game root holds Base, EP1..EP9, SP1..SP7 (no SP3 was ever sold) and TSData under each of them.
function isGameRoot(p) {
  return Boolean(p) && fs.existsSync(path.join(p, 'Base', 'TSData', 'Res', 'Objects', 'objects.package')) && fs.existsSync(path.join(p, 'EP9', 'TSData', 'Res', 'Objects', 'objects.package'));
}

const INSTALL_SUBFOLDERS = [
  path.join('Program Files', 'EA Games', 'The Sims 2 Legacy Collection'),
  path.join('Program Files (x86)', 'Steam', 'steamapps', 'common', 'The Sims 2 Legacy Collection'),
  path.join('Program Files (x86)', 'EA Games', 'The Sims 2 Legacy Collection'),
  path.join('Games', 'The Sims 2 Legacy Collection'),
  path.join('Games', 'The Sims 2 Legacy'),
  path.join('EA Games', 'The Sims 2 Legacy Collection'),
  'The Sims 2 Legacy Collection',
  'The Sims 2 Legacy',
];

// Libraries of the Steam client, beyond its own install folder (from libraryfolders.vdf).
function steamLibraries() {
  const out = [];
  for (const base of ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam']) {
    const vdf = path.join(base, 'steamapps', 'libraryfolders.vdf');
    if (!fs.existsSync(vdf)) continue;
    try {
      for (const m of fs.readFileSync(vdf, 'utf8').matchAll(/"path"\s+"([^"]+)"/g)) out.push(m[1].replace(/\\\\/g, '\\'));
    } catch (err) { /* unreadable: skip */ }
    out.push(base);
  }
  return out;
}

function driveRoots() {
  const roots = [];
  for (let c = 67; c <= 90; c++) {	// C: .. Z:
    const d = String.fromCharCode(c) + ':\\';
    if (fs.existsSync(d)) roots.push(d);
  }
  return roots;
}

function findGameRoot(env = process.env) {
  if (env.SIMS2_GAME_ROOT) {
    const p = path.resolve(env.SIMS2_GAME_ROOT);
    return isGameRoot(p) ? p : null;
  }
  const candidates = [];
  for (const root of driveRoots()) for (const sub of INSTALL_SUBFOLDERS) candidates.push(path.join(root, sub));
  for (const lib of steamLibraries()) candidates.push(path.join(lib, 'steamapps', 'common', 'The Sims 2 Legacy Collection'));
  return candidates.find(isGameRoot) || null;
}

// Every package of the game that holds object definitions, oldest first (a later one overrides an earlier one).
// They are not only objects.package: the stuff packs keep theirs in StuffPack\Objects\SPObjects.package, later
// packs override single objects in Overrides\*.package ("Fridge - Romantic" of SP7 is defined only there), and
// the former Holiday editions live in Catalog\Bins\H05/H06.bundle.package of the Base game (206 definitions,
// among them the "Holiday - Food - ... - Menu" objects of a fridge).
function gamePackages(gameRoot) {
  const out = [];
  if (!gameRoot || !fs.existsSync(gameRoot)) return out;
  const rank = name => { const ep = /^EP(\d+)$/i.exec(name), sp = /^SP(\d+)$/i.exec(name); return ep ? 100 + Number(ep[1]) : sp ? 50 + Number(sp[1]) : 0; };
  for (const name of fs.readdirSync(gameRoot).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    for (const parts of [['TSData', 'Res', 'Objects'], ['TSData', 'Res', 'Catalog', 'Bins'], ['TSData', 'Res', 'StuffPack', 'Objects'], ['TSData', 'Res', 'Overrides']]) {
      const dir = path.join(gameRoot, name, ...parts);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) if (/\.package$/i.test(f)) out.push(path.join(dir, f));
    }
  }
  return out;
}

// The packages of a Downloads folder in the order the game reads them, as the HCDU+ load-order guide describes
// it: first the files of the folder, then its subfolders one by one (alphabetically), each read the same way.
// A file that is read later overrides an earlier one that holds the same resource, which is why modders name a
// compatibility patch "zzz_...". Sorted as NTFS sorts (upper-case first, i.e. "Z" before "a").
function downloadsLoadOrder(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  const ntfs = (a, b) => { const ua = a.toUpperCase(), ub = b.toUpperCase(); return ua < ub ? -1 : ua > ub ? 1 : (a < b ? -1 : a > b ? 1 : 0); };
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { return out; }
  for (const e of entries.filter(x => !x.isDirectory() && /\.package$/i.test(x.name)).map(x => x.name).sort(ntfs)) out.push(path.join(dir, e));
  for (const e of entries.filter(x => x.isDirectory()).map(x => x.name).sort(ntfs)) downloadsLoadOrder(path.join(dir, e), out);
  return out;
}

module.exports = { userDir, documentsDir, findGameRoot, isGameRoot, gamePackages, downloadsLoadOrder, USER_SUBFOLDER };
