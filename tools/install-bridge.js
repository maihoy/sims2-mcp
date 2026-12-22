// Puts the bridge into the game's user folder and builds the controller package into Downloads.
// The game's install folder is never touched. Only the files listed in FILES and the one package are
// added; --uninstall removes exactly those. Nothing is written into Downloads while the game is running.
// usage: node install-bridge.js [--dry-run] [--uninstall]
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { userDir, findGameRoot } = require('./paths');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run'), uninstall = args.includes('--uninstall');
const root = path.join(__dirname, '..');
const user = userDir();
const game = findGameRoot();

// [folder and file in this repository, where it goes under the user folder]
const FILES = [
  [['bridge', 'zz_runner.lua'], path.join('Lua', 'zz_runner.lua')],
  [['bridge', 'scripts', 'zz_llm_probe.lua'], path.join('llm_bridge', 'scripts', 'zz_llm_probe.lua')],
  [['bridge', 'game_thread', 'zz_game_thread.lua'], path.join('llm_bridge', 'game_thread', 'zz_game_thread.lua')],
  // loaded at every call by the tree "LLM Bridge - In Sim" of the controller package: runs in the script context of a Sim
  [['bridge', 'game_thread', 'zz_in_sim.lua'], path.join('llm_bridge', 'game_thread', 'zz_in_sim.lua')],
];
const PACKAGE = path.join('Downloads', 'llm_bridge_controller.package');

function gameRunning() {
  try { return /^Sims2EP9\.exe\s+\d+/mi.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq Sims2EP9.exe', '/NH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); }
  catch (err) { return false; }
}

console.log(`user folder: ${user}`);
console.log(`game:        ${game || 'NOT FOUND (set SIMS2_GAME_ROOT to its folder)'}${dryRun ? '   [dry run: nothing is written]' : ''}`);

if (uninstall) {
  for (const rel of FILES.map(f => f[1]).concat(PACKAGE)) {
    const p = path.join(user, rel);
    if (!fs.existsSync(p)) { console.log(`  absent   ${p}`); continue; }
    console.log(`  remove   ${p}`);
    if (!dryRun) fs.unlinkSync(p);
  }
  // folders that may have been created by the install go only when they are empty
  for (const rel of [path.join('llm_bridge', 'scripts'), path.join('llm_bridge', 'game_thread'), 'Downloads', 'Lua', 'llm_bridge']) {
    const p = path.join(user, rel);
    if (fs.existsSync(p) && fs.readdirSync(p).length === 0) { console.log(`  remove   ${p} (empty)`); if (!dryRun) fs.rmdirSync(p); }
  }
  console.log('The reports in the llm_bridge folder (state.txt, objects.txt, ...) stay; delete that folder to remove them.');
  process.exit(0);
}

const missing = FILES.filter(f => !fs.existsSync(path.join(root, ...f[0])));
if (missing.length) { console.log('files missing from this copy of the repository: ' + missing.map(f => f[0].join(path.sep)).join(', ')); process.exit(1); }
for (const [src, target] of FILES) {
  const from = path.join(root, ...src), to = path.join(user, target);
  console.log(`  copy     ${src.join(path.sep)}\n        -> ${to}`);
  if (!dryRun) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); }
}
const reports = path.join(user, 'llm_bridge');
if (!fs.existsSync(reports)) { console.log(`  create   ${reports}`); if (!dryRun) fs.mkdirSync(reports, { recursive: true }); }

if (game && !fs.existsSync(path.join(game, 'EP9', 'TSBin', 'TS2Extender.asi'))) {
  console.log('\nWARNING: TS2Extender.asi is not in EP9\\TSBin of the game. The bridge needs TS2-Extender by LazyDuchess\n(https://github.com/LazyDuchess/TS2-Extender): install it first, as its README describes.');
}
if (!game) { console.log('\nWithout the game files the controller package cannot be built: node tools\\build-controller.js <out.package>'); process.exit(0); }
if (dryRun) { console.log(`\nwould build the controller object into ${gameRunning() ? path.join('bridge', 'out') + ' (the game is running)' : path.join(user, PACKAGE)}`); process.exit(0); }

const packageOut = gameRunning() ? path.join(root, 'bridge', 'out', 'llm_bridge_controller.package') : path.join(user, PACKAGE);
console.log(`\nbuilding the controller object: ${packageOut}`);
try {
  console.log(execFileSync(process.execPath, [path.join(__dirname, 'build-controller.js'), packageOut], { encoding: 'utf8' }).trim().split(/\r?\n/).map(l => '  ' + l).join('\n'));
} catch (err) {
  const said = (err.stdout || '') + (err.stderr || '');
  console.log(`the controller package was NOT built:\n${said.trim().split(/\r?\n/).map(l => '  ' + l).join('\n')}`);
  process.exit(1);
}
if (gameRunning()) console.log('The game is running, so Downloads was not touched: close the game and copy bridge\\out\\llm_bridge_controller.package\ninto the Downloads folder yourself.');
else console.log('Done. Register mcp\\server.js in your MCP client (README.md), start the game, load a lot and call bridge_status.');
