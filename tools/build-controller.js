// Builds llm_bridge_controller.package: a global controller object whose script, running in the game's own
// thread, asks a Lua file for commands and queues interactions for Sims (Push Interaction).
//
// The object definition is taken from the game itself: the stock global object
// "Accessory - Food - Utensil - Spatula - BBQ" (GUID 0xEC17044A), which is already a global object, and is
// turned into a controller by writing a known list of fields. Nothing from third-party mods is used, and the
// builder proves that the result matches the layout that has been running in the game: the area of the
// definition's fields and the function table must have the SHA-256 written below (see "proven layout").
//
// usage: node build-controller.js <out.package> [--guid 0xHEX] [--no-check]
//   --no-check  skips the search for another object with the same GUID in the game and in Downloads
// The game is found with tools\paths.js (SIMS2_GAME_ROOT, else usual install locations).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readPackage, getBody, close } = require('./dbpf');
const { writePackage } = require('./dbpfw');
const { findGameRoot, userDir, gamePackages } = require('./paths');

const args = process.argv.slice(2);
const out = args[0];
let guid = 0x6B27D14C, check = true;
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--guid') guid = parseInt(args[++i], 16);
  else if (args[i] === '--no-check') check = false;
}
if (!out) { console.log('usage: node build-controller.js <out.package> [--guid 0xHEX] [--no-check]'); process.exit(1); }
guid = guid >>> 0;

const NAME = 'Controller - LLM Bridge';
const OBJD = 0x4F424A44, OBJF = 0x4F424A66, GLOB = 0x474C4F42, NREF = 0x4E524546, STR = 0x53545223, BHAV = 0x42484156;
const LOCAL = 0xFFFFFFFF;
const TRUE = 0xFFFD, FALSE = 0xFFFE, ERROR = 0xFFFC;

// ---------- the stock object the controller is made from ----------
// The definition exists in three revisions in the game's packages (Base/EP1-2, EP3/SP1-SP5, EP4 and later);
// they differ in seven fields, all of which are written below, so every revision gives the same controller.
const STOCK_GUID = 0xEC17044A;
const STOCK_NAME = 'Accessory - Food - Utensil - Spatula - BBQ';
const STOCK_OBJD_SHA256 = [
  '7799efe2d27cd723480da559c6455115b212447d2f3e42c15e3bbc36b5432aec',
  'f8371ba19fd89ae48bae535181ad76f52f03882628de4b22ccb24d4585e45f07',
  '5ddf4f5093f42f90dd39ba3e62a6dfcd858b4751fa76afb85bd4f1f45f8dd182',
];
const STOCK_OBJF_SHA256 = 'aea5171f48aaf62f16942e198f43b44c94d7ab7a0763992d91f545b85ec4b1a3';
// The semi-global group name the accessory uses. Kept as it is: the controller's own scripts call nothing
// from a semi-global group, and with this name the package is byte for byte the one tested in the game.
const STOCK_SEMI_GLOBAL = 'Accessory_Utensil_Spatula_BBQ';

// Definition fields (16-bit, counted from offset 0x40) that turn the accessory into the controller.
// Names follow the open-source engine reimplementation NeoTS2 (src/formats/objd.hpp) where it has them.
const OBJD_FIELDS = [
  [0x00, 0x008C, 'definition version'],
  [0x09, 0x0007, 'object type: 4 = ordinary object, 7 = as the working controllers have it'],
  [0x14, 0x0000, 'slot table: none'],
  [0x2A, 0x0001, ''],
  [0x2E, 0x0000, ''],
  [0x3A, 0x0001, 'number of attributes (the loop counters of the controller are attributes 0..2)'],
  [0x3B, 0x0001, 'object array count'],
  [0x3C, 0x0001, ''],
  [0x40, 0x0001, ''],
  [0x4B, 0x0000, ''],
  [0x4C, 0x0001, ''],
  [0x4F, 0x0000, ''],
  [0x63, 0x0000, 'scene class: 0 = plain object (an animated accessory has 1)'],
];
// SHA-256 of bytes 0x40..0x113 of the finished definition with the three GUID fields zeroed.
const PROVEN_OBJD_FIELDS_SHA256 = '399acef707502f2753127300b04e048537b025385ef1c1c959b4673063a3d812';
// SHA-256 of the finished function table (for the standard three trees).
const PROVEN_OBJF_SHA256 = '5acb24bc7b97f1bd1c1883ccf47d1e9d7d9499b929b2398e48c2033a699ca083';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

// ---------- tiny assembler for BHAV trees ----------
// Signature 0x8007: 76-byte header, 23-byte instructions
// (opcode u16, true target u16, false target u16, node version u8 = 0, 16 operand bytes).
const op16 = a => { if (a.length > 16) throw new Error('instruction has more than 16 operand bytes'); return Buffer.concat([Buffer.from(a), Buffer.alloc(16 - a.length)]); };
function tree(name, instrs, params, locals) {
  const b = Buffer.alloc(76 + instrs.length * 23, 0);
  b.write(name, 0, 'latin1');
  b.writeUInt16LE(0x8007, 64); b.writeUInt16LE(instrs.length, 66); b[69] = params; b[70] = locals; b.writeUInt32LE(0, 72);
  instrs.forEach((ins, i) => {
    const o = 76 + i * 23;
    if (ins.op === undefined || ins.gt === undefined || ins.gf === undefined) throw new Error(`instruction ${i} of "${name}" lacks op or targets`);
    op16(ins.b).copy(b, o + 7);
    b.writeUInt16LE(ins.op, o); b.writeUInt16LE(ins.gt, o + 2); b.writeUInt16LE(ins.gf, o + 4);
  });
  return b;
}
// expression: left [value, owner]  operator  right [value, owner];  operators: 0x05 :=, 0x03 +=
const expr = (gt, gf, lv, lo, oper, rv, ro) => ({ op: 0x02, gt, gf, b: [lv & 255, lv >> 8, rv & 255, rv >> 8, 0, oper, lo, ro] });
// call of a global/private function with three literal arguments (byte 12 = 0: literal mode)
const callLit = (opcode, gt, gf, a, b2, c) => ({ op: opcode, gt, gf, b: [a & 255, a >> 8, 0, b2 & 255, b2 >> 8, 0, c & 255, c >> 8, 0, 0, 0, 0, 0, 0, 0, 0] });
// call of a global/private function with up to four [owner, value16] arguments (byte 12 = 1: data-owner mode)
const callOwner = (opcode, gt, gf, args) => {
  const b = new Array(16).fill(0);
  for (let i = 0; i < 4; i++) {
    const a = args[i] || [0x07, 0];
    b[i * 3] = a[0]; b[i * 3 + 1] = a[1] & 255; b[i * 3 + 2] = (a[1] >> 8) & 255;
  }
  b[12] = 1;
  return { op: opcode, gt, gf, b };
};
// LUA primitive. Layout from the open-source engine reimplementation NeoTS2 (vm_objects.cpp), and it agrees
// with the way Story Progression uses it: [0..1] string table instance, [2..3] entry index (1-based), [4] flags
// (0x02 = the table is in the object's own group, 0x08 = three parameters follow; without 0x01 the entry's text
// is run as a script), [5] 0, three parameters [owner, value16] at [6..8], [9..11], [12..14], [15] 0.
const lua = p => [0x30, 0x01, 0x01, 0x00, 0x0A, 0x00, p[0][0], p[0][1] & 255, p[0][1] >> 8, p[1][0], p[1][1] & 255, p[1][1] >> 8, p[2][0], p[2][1] & 255, p[2][1] >> 8, 0];

const MY_ID = [0x03, 0x0B], LIT0 = [0x07, 0], LIT7 = [0x07, 7];
const TEMP4 = [0x08, 4], TEMP5 = [0x08, 5], TEMP6 = [0x08, 6], TEMP7 = [0x08, 7];
const setCategory = () => expr(TRUE, ERROR, 0x3B, 0x03, 0x05, 0x392, 0x07);  // My object data 0x3B (category) := 914
const attrSet = (gt, attr, v) => expr(gt, ERROR, attr, 0x00, 0x05, v, 0x07);  // My attr <attr> := <v>
const attrAdd = (gt, attr) => expr(gt, ERROR, attr, 0x00, 0x03, 1, 0x07);      // My attr <attr> += 1

// Push Interaction: interaction number from Temp 3 (owner byte 5, value bytes 6-7, flag 0x10 in byte 3),
// object from Local 0 (flag 0x02 in byte 3, byte 1 = 0), priority 1 = high, the Sim is the Stack Object,
// byte 14 = 0x01 ("Use Caller's Params": forwards this helper BHAV's Param 0..3 into the pushed interaction),
// icon index 1.
const PUSH = [0x00, 0x00, 0x01, 0x12, 0x00, 0x08, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01];

// Primitive 0x1C "Run Tree by Name" that starts "LLM Bridge - In Sim" in the stack object's stack: the name is
// entry 0 of the controller's own string table 0x12F (byte 2 = 0x08: a private name, semi-global trees not searched),
// type 1 = run in the stack object's stack. As in the game's own "Run in Object's Stack" (0x115: 00 00 09 00 67 01).
const IN_SIM_BY_NAME = [0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const trees = [
  { inst: 0x1000, name: 'Function - Init', t: tree('Function - Init', [setCategory()], 0, 0) },
  { inst: 0x1002, name: 'Function - Load', t: tree('Function - Load', [setCategory()], 0, 0) },
  // Helper called with (Temp 4, Temp 5, Temp 6, Temp 7) as Param 0..3 so Push Interaction byte 14 = 0x01
  // forwards those four values into the pushed interaction (needed for dynamic submenus like Fridge -> Have a Snack).
  { inst: 0x1003, name: 'Sub - Push With Params', t: tree('Sub - Push With Params', [
    expr(1, ERROR, 0, 0x0A, 0x05, 1, 0x08),                // 0: Stack Object ID := Temp 1 (the Sim)
    expr(2, ERROR, 0, 0x19, 0x05, 2, 0x08),                // 1: Local 0 := Temp 2 (the object)
    { op: 0x0D, gt: TRUE, gf: FALSE, b: PUSH },            // 2: Push Interaction with Param 0..3
  ], 4, 1) },
  // The loop. Attributes of the object tell from outside where the script is:
  //   attr 0 = loop counter, attr 1 = last poll (1 = command waiting, 2 = none), attr 2 = interactions pushed.
  // (Unchanged since the first proven build. The package installed on 2026-12-22 at 11:46 carries a dead branch in
  // this tree - instructions 5, 13 and 14 of it, "Temp 3 == -1 -> run a tree in the Sim's stack" - which the Lua
  // never triggers; it jumped past the report call, and is not rebuilt. The Lua uses "Sub - In Sim Stack" by name.)
  { inst: 0x1001, name: 'Function - Main', t: tree('Function - Main', [
    callLit(0x0287, 1, 2, 0, 0, 0),                        // 0: Lot - Is CAS?   yes -> 1, no -> 2 (the loop)
    callLit(0x0118, 0, ERROR, 20000, 0, 0),                // 1: Idle 20000 ticks, then ask again (dormant in Create-A-Sim)
    callLit(0x0118, 3, ERROR, 30, 0, 0),                   // 2: loop start: Idle 30 ticks (1 sim-minute)
    attrAdd(4, 0),                                         // 3: My attr 0 += 1
    { op: 0x7E, gt: 5, gf: 10, b: lua([MY_ID, LIT0, LIT0]) },            // 4: poll; TRUE = a command waiting in Temp 1..7
    attrSet(6, 1, 1),                                      // 5: My attr 1 := 1
    callOwner(0x1003, 7, 8, [TEMP4, TEMP5, TEMP6, TEMP7]), // 6: Sub - Push With Params (Temp 4..7 -> Param 0..3)
    attrAdd(9, 2),                                         // 7: My attr 2 += 1 (pushed)
    expr(11, ERROR, 4, 0x08, 0x05, 0, 0x07),               // 8: Temp 4 := 0 (refused)
    expr(11, ERROR, 4, 0x08, 0x05, 1, 0x07),               // 9: Temp 4 := 1 (pushed)
    attrSet(2, 1, 2),                                      // 10: My attr 1 := 2 (no command); back to loop start
    { op: 0x7E, gt: 2, gf: 2, b: lua([MY_ID, LIT7, TEMP4]) },            // 11: report the result; back to loop start
  ], 0, 0) },
  // A tree run from Lua (RunTree) runs as the controller: "My" in it is the controller. The trees of the game that
  // change a Sim itself (Vampire - Become Vampire, Pregnancy - Make Pregnant, ...) read My, so from the controller
  // they answer false and do nothing. This helper hands the call to the Sim (the main tree does the same from its
  // poll, which is what the Lua uses: a private tree of this package was not found by name on 2026-12-22).
  { inst: 0x1004, name: 'Sub - In Sim Stack', t: tree('Sub - In Sim Stack', [
    expr(1, ERROR, 0, 0x0A, 0x05, 0, 0x09),                 // 0: Stack Object ID := Param 0 (the Sim)
    { op: 0x1C, gt: TRUE, gf: FALSE, b: IN_SIM_BY_NAME },   // 1: run "LLM Bridge - In Sim" in the Sim's stack
  ], 1, 0) },
  // Diagnostic: a private tree that is always true - tells "a private tree found by name" from "not found"
  { inst: 0x1005, name: 'Sub - Always True', t: tree('Sub - Always True', [
    expr(TRUE, ERROR, 0, 0x08, 0x05, 1, 0x07),              // 0: Temp 0 := 1; true
  ], 0, 0) },
];
// The tree that is started in the Sim's stack. It runs in the script context of the Sim, so the LUA primitive in it
// runs Lua with the Sim as the running object (GetRunningObjectId() is the Sim, and RunTree from there has My = Sim).
// The LUA primitive runs the text of its string table entry as a script (the controller's "LLM" entry works so).
// The Sim looks the name up in its own, then its semi-global (PersonGlobals), then the global trees: one and the same
// tree is put into PersonGlobals and into the global group, so that it is found whichever of them the game searches.
// The numbers are low on purpose. The first build (2026-12-22 11:14) had 0x7F00 / 0x7F02 and the game did not find
// them (GetString gave an empty string, RunTree by name false), while mods that add global trees keep to
// 0x676..0xA2A; 0x67C..0x6FF were free in every package of this game, and PersonGlobals' own trees end at 0x25BF.
const GLOBAL = 0x7FD46CD0, PERSON = 0x7F01EC29;
const IN_SIM_STR = 0x6F0, IN_SIM_GLOBAL = 0x6F1, IN_SIM_PERSON = 0x25C0, NAMED_TREE_STR = 0x12F, IN_SIM_NAME = 'LLM Bridge - In Sim';
// "LLM Bridge - In Sim" ends true whatever the primitive does: an error of it is written by its own script
// (in_sim_result.txt) and must not become a script error of the Sim. The LUA primitive reads global STR# 0x6F0
// entry 0 and runs its text as a script.
const inSimTree = tree(IN_SIM_NAME, [
  { op: 0x7E, gt: TRUE, gf: TRUE, b: [IN_SIM_STR & 255, IN_SIM_STR >> 8, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
], 0, 0);
const inSimStub = [
  '-- LLM: run in the script context of a Sim. The tree "LLM Bridge - In Sim" (llm_bridge_controller.package) is started',
  '-- there by "Controller - LLM Bridge", so the Sim is the running object: RunTree(name, id, ...) from here runs a tree',
  '-- with My = the Sim. The work is in zz_in_sim.lua, loaded at every call so that it can be changed while the game runs.',
  'local ok, err = pcall(function()',
  '\tlocal f, e = loadstring(ReadFile(GetUserDirectory() .. "/llm_bridge/game_thread/zz_in_sim.lua") or "")',
  '\tif f == nil then error(e or "compile error") end',
  '\tf()',
  'end)',
  'if not ok then',
  '\tpcall(function() WriteFile(GetUserDirectory() .. "/llm_bridge/in_sim_result.txt", "0|error|" .. tostring(err) .. "\\nEND\\n") end)',
  'end',
].join('\n');
// ---------- the Lua stub stored in the package ----------
const stub = [
  '-- LLM: called by the script of "Controller - LLM Bridge" through the LUA primitive.',
  '-- Loads the real logic from a text file at every call, so that it can be changed while the game runs.',
  '-- An error is written to thread_error.txt instead of raising.',
  'local ok, err = pcall(function()',
  '\tlocal f, e = loadstring(ReadFile(GetUserDirectory() .. "/llm_bridge/game_thread/zz_game_thread.lua") or "")',
  '\tif f == nil then error(e or "compile error") end',
  '\tf()',
  'end)',
  'if not ok then',
  '\tpcall(function() WriteFile(GetUserDirectory() .. "/llm_bridge/thread_error.txt", tostring(err) .. "\\n") end)',
  'end',
].join('\n');
// A string table of the game's plain format: 64-byte name, 0xFFFD, number of entries, then per entry a used byte
// (1), the text and the note, both null-terminated.
function strTable(tableName, entryName, note) {
  const b = Buffer.alloc(64 + 4 + 1 + entryName.length + 1 + note.length + 1, 0);
  b.write(tableName, 0, 'latin1');
  b.writeUInt16LE(0xFFFD, 64); b.writeUInt16LE(1, 66); b[68] = 1;
  b.write(entryName, 69, 'latin1'); b.write(note, 69 + entryName.length + 1, 'latin1');
  return b;
}
function strLua(entryName, note) { return strTable('Lua Scripts', entryName, note); }

// ---------- the stock object ----------
const gameRoot = findGameRoot();
if (!gameRoot) { console.log('The Sims 2 Legacy Collection was not found. Set SIMS2_GAME_ROOT to its folder (the one that holds Base, EP1..EP9).'); process.exit(1); }
let stockObjd = null, stockObjf = null, stockFrom = null, stockRevision = -1;
for (const f of gamePackages(gameRoot)) {
  const pk = readPackage(f);
  try {
    for (const x of pk.res) {
      if (x.type !== OBJD) continue;
      const d = getBody(pk, x).data;
      if ((d.readUInt32LE(0x5C) >>> 0) !== STOCK_GUID) continue;
      const revision = STOCK_OBJD_SHA256.indexOf(sha256(d));
      if (revision <= stockRevision) continue;	// any known revision gives the same controller; keep the newest seen
      const fo = pk.res.find(y => y.type === OBJF && y.group === x.group && y.inst === x.inst);
      if (!fo || sha256(getBody(pk, fo).data) !== STOCK_OBJF_SHA256) continue;
      stockObjd = Buffer.from(d); stockObjf = Buffer.from(getBody(pk, fo).data); stockFrom = f; stockRevision = revision;
    }
  } finally { close(pk); }
}
if (!stockObjd) { console.log(`The stock object "${STOCK_NAME}" (GUID 0x${STOCK_GUID.toString(16).toUpperCase()}) was not found in ${gameRoot}.`); process.exit(1); }

// ---------- object definition ----------
const objd = Buffer.from(stockObjd);
objd.fill(0, 0, 64); objd.write(NAME, 0, 'latin1');
for (const [field, value] of OBJD_FIELDS) objd.writeUInt16LE(value, 0x40 + 2 * field);
for (const off of [0x5C, 0x7A, 0xCC]) objd.writeUInt32LE(guid, off);    // GUID (fields 14/15) and its two copies
const nameBlock = 0x114;                                                        // trailing copy of the name: u16 length, then characters
const tail = Buffer.alloc(2 + NAME.length + 1, 0); tail.writeUInt16LE(NAME.length + 1, 0); tail.write(NAME, 2, 'latin1');
const objdOut = Buffer.concat([objd.subarray(0, nameBlock), tail]);
{
  const checkArea = Buffer.from(objdOut.subarray(0x40, nameBlock));
  for (const off of [0x5C, 0x7A, 0xCC]) checkArea.fill(0, off - 0x40, off - 0x40 + 4);
  if (sha256(checkArea) !== PROVEN_OBJD_FIELDS_SHA256) {
    console.log('The definition fields do not match the proven layout - nothing is written.');
    process.exit(1);
  }
}

// ---------- function table ----------
// "fJBO", then the number of 4-byte slots [guardian u16, action u16]: 0 init, 1 main, 2 load.
// Four empty slots are appended, as the layout that has been running in the game has them.
const objf = Buffer.concat([Buffer.from(stockObjf), Buffer.alloc(16, 0)]);
objf.writeUInt16LE(0x29, 0x4C);
[[0x52, 0x1000], [0x56, 0x1001], [0x5A, 0x1002]].forEach(([o, v]) => objf.writeUInt16LE(v, o));
if (sha256(objf) !== PROVEN_OBJF_SHA256) { console.log('The function table does not match the proven layout - nothing is written.'); process.exit(1); }

// ---------- GUID uniqueness ----------
if (check) {
  const roots = [gameRoot, path.join(userDir(), 'Downloads')];
  let packages = 0, clash = null, earlierCopy = null;
  const look = f => {
    let q; try { q = readPackage(f); } catch (err) { return; }
    packages++;
    try {
      for (const r of q.res) {
        if (r.type !== OBJD) continue;
        let d; try { d = getBody(q, r).data; } catch (err) { continue; }
        if (d.length <= 0x60 || (d.readUInt32LE(0x5C) >>> 0) !== guid) continue;
        // an earlier build of this same controller (its definition carries our name) is not a clash
        if (d.subarray(0, NAME.length).toString('latin1') === NAME) { earlierCopy = earlierCopy || f; continue; }
        clash = f; break;
      }
    } finally { close(q); }
  };
  (function walk(p) {
    if (clash || !fs.existsSync(p)) return;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (clash) return;
      const f = path.join(p, e.name);
      if (e.isDirectory()) { if (!/^(Support|__Installer)$/.test(e.name)) walk(f); continue; }
      if (/\.package$/i.test(e.name)) look(f);
    }
  })(gameRoot);
  if (!clash) (function walk(p) {
    if (clash || !fs.existsSync(p)) return;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (clash) return;
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f); else if (/\.package$/i.test(e.name)) look(f);
    }
  })(roots[1]);
  if (clash) { console.log(`GUID 0x${guid.toString(16).toUpperCase()} is already used by an object in ${clash} - choose another`); process.exit(2); }
  console.log(`GUID 0x${guid.toString(16).toUpperCase()} is free (${packages} packages searched)${earlierCopy ? `; an earlier build of this controller is in ${earlierCopy}` : ''}`);
}

// ---------- the instances we add must be free: a clash would replace a resource of the game or of a mod ----------
// (the same walk as for the GUID: the game's objects packages, then everything of Downloads)
const IN_SIM_RES = [[GLOBAL, IN_SIM_GLOBAL, BHAV, 'tree'], [GLOBAL, IN_SIM_STR, STR, 'string table'], [PERSON, IN_SIM_PERSON, BHAV, 'tree']];
const hex4 = v => '0x' + v.toString(16).toUpperCase().padStart(4, '0');
{
  let clashFile = null, clash = null, searched = 0;
  const look = f => {
    if (clash) return;
    let q; try { q = readPackage(f); } catch (err) { return; }
    searched++;
    try {
      // an earlier build of this same controller is not a clash: it carries our tree with our name
      const ownTree = q.res.find(x => x.type === BHAV && x.group === GLOBAL && x.inst === IN_SIM_GLOBAL);
      if (ownTree && getBody(q, ownTree).data.subarray(0, IN_SIM_NAME.length).toString('latin1') === IN_SIM_NAME) return;
      for (const [group, inst, type, what] of IN_SIM_RES) {
        const r = q.res.find(x => x.group === group && x.inst === inst && (x.type === type || x.typeStr === type));
        if (!r) continue;
        clashFile = f; clash = `${what} ${r.typeStr} ${hex4(inst)} of group ${'0x' + (group >>> 0).toString(16).toUpperCase()}`; break;
      }
    } finally { close(q); }
  };
  const walk = p => {
    if (clash || !fs.existsSync(p)) return;
    for (const e of fs.readdirSync(p)) {
      if (clash) return;
      const f = path.join(p, e);
      let isDir = false; try { isDir = fs.statSync(f).isDirectory(); } catch (err) { continue; }
      if (isDir) { if (!/^(Support|__Installer)$/.test(e)) walk(f); continue; }
      if (/\.package$/i.test(e)) look(f);
    }
  };
  for (const ep of fs.readdirSync(gameRoot)) { const f = path.join(gameRoot, ep, 'TSData', 'Res', 'Objects', 'objects.package'); if (fs.existsSync(f)) look(f); }
  walk(path.join(userDir(), 'Downloads'));
  if (clash) { console.log(`Already used by another file: ${clash} in ${clashFile} - nothing is written. Choose other numbers.`); process.exit(2); }
  console.log(`the added instances are free (${searched} packages searched): tree ${hex4(IN_SIM_GLOBAL)} and string table ${hex4(IN_SIM_STR)} of the global group, tree ${hex4(IN_SIM_PERSON)} of PersonGlobals`);
}

// GLOB: 64-byte header, then the length of the semi-global group name (one byte) and the name itself.
const glob = Buffer.alloc(64 + 1 + STOCK_SEMI_GLOBAL.length, 0);
glob[64] = STOCK_SEMI_GLOBAL.length;
glob.write(STOCK_SEMI_GLOBAL, 65, 'latin1');
const nref = Buffer.from(NAME + '\0', 'latin1');
const entries = [
  { type: OBJD, group: LOCAL, inst: 0x41A7, data: objdOut },
  { type: OBJF, group: LOCAL, inst: 0x41A7, data: objf },
  { type: NREF, group: LOCAL, inst: 0x41A7, data: nref },
  { type: GLOB, group: LOCAL, inst: 0x1, data: glob },
  { type: STR, group: LOCAL, inst: 0x130, data: strLua('LLM', stub) },
  { type: STR, group: LOCAL, inst: NAMED_TREE_STR, data: strTable('Call Named Tree prim string set', IN_SIM_NAME, '') },
  ...trees.map(x => ({ type: BHAV, group: LOCAL, inst: x.inst, data: x.t })),
  // the tree that runs in the Sim's own context (in both groups a Sim looks names up in) and the string table its
  // LUA primitive reads
  { type: BHAV, group: GLOBAL, inst: IN_SIM_GLOBAL, data: inSimTree },
  { type: BHAV, group: PERSON, inst: IN_SIM_PERSON, data: inSimTree },
  { type: STR, group: GLOBAL, inst: IN_SIM_STR, data: strTable('Lua Scripts', 'LLM', inSimStub) },
];
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
const r = writePackage(out, entries);
console.log(`stock object taken from: ${stockFrom}`);
console.log(`written ${out}: ${r.resources} resources, ${r.bytes} bytes, GUID 0x${guid.toString(16).toUpperCase()}`);
