// Lookup of Sims 2 object pie-menu interactions (TTAB/TTAs) by GUID, or by the name of the definition.
// Uses the existing DBPF and TTAB parsers in ../tools/. Read-only towards game packages and Downloads.
//
// How the game resolves an object: it reads every package in a fixed order (the game's own packages, oldest pack
// first, then the Downloads folder) and for one and the same resource (type, group, instance) the one read last
// wins. A default replacement in Downloads overrides a Maxis object under the same key; it may bring only the
// definition and leave the pie menu (TTAB/TTAs) to the game's own package. So one index remembers where every
// object definition, TTAB, TTAs and GLOB was read last, and every answer comes from that.
//
// An object without a table of its own (index 0xFFFF) gets the pie menu of its OWN group (_menuOfGroup): in this
// game every object group carries its family's menu, and Maxis used one semi-global name for dozens of groups
// whose tables differ (found in play on 2026-12-23: by name, the lead tile of a two-tile tub was given a menu
// without "Take Shower", while the game ran interaction 20 on it, which exists only in the table of its own
// group). A group that holds no readable table at all (windows, sinks) gets the menu of the semi-global's hashed
// group, as before.
'use strict';

const fs = require('fs');
const path = require('path');
const { readPackage, getBody, close, hex8 } = require('../tools/dbpf');
const { parseTTAB } = require('../tools/ttab');
const { gamePackages, downloadsLoadOrder } = require('../tools/paths');
const T = require('../tools/ts2');

const OBJD = 0x4F424A44;
const TTAB = 0x54544142;
const TTAS = 0x54544173;
const GLOB = 0x474C4F42;
const BHAV = 0x42484156;
const PERSON_GLOBALS_GROUP = 0x7F01EC29;
const PERSON_GLOBALS_TTAB = 0x81;
// the globals of the game: their functions are the BHAVs of this group
const GLOBAL_GROUP = 0x7FD46CD0;
// The global function "Hide Menu" (it sets the Sim's "hide interaction" flag and returns true). A pie-menu line
// whose test function it is never appears in a pie menu: it is a choice of a menu (the player's pick is pushed
// with p0 = the chosen Sim), an internal state, or the target Sim's part of an interaction.
const HIDE_MENU = 0x109;
// A package that keeps its resources in the group 0xFFFFFFFF has that group to itself: the game - and SimPe,
// which indexes such resources a second time under a "local group" (FileIndex.AddIndexFromPfd) - gives every
// such package a group of its own. Its pie menus and semi-globals are therefore found in its own file, never in
// another one that uses the same numbers (seen on 2026-12-21: 0x81 was the Sim Blender's table in one package
// and a tile's table of the InSIMenator in another, and the menu of one was given for the other).
const LOCAL_GROUP = 0xFFFFFFFF;

// What the 32 flag bits of a pie-menu line say, by the names SimPE's TTAB editor gives them (pjse,
// TtabForm.resx and PJSE_help/PieMenus.htm): above all, which Sims may use the line. The names are those of
// table format 0x54 and later (Pets); in the older tables bits 4, 5 and 6 mean the opposite (TtabForm.doFlags
// flips them). "demo child" is SimPE's own "not sure", so it is not read as a stage of life.
const TTAB_FLAG_BITS = ['visitor', 'joinable', 'immediately', 'consecutive', 'children', 'demo child', 'adults', 'debug menu', 'auto first', 'toddlers', 'elders', 'teens', 'dogs', 'cats', 'allow nested', 'nest',
  'babies', '?', '?', '?', '?', '?', '?', '?', 'puppies', 'kittens', 'elder big dogs', 'elder cats', 'adult small dogs', 'elder small dogs', '?', '?'];
const STAGE_OF_BIT = { 16: 'baby', 9: 'toddler', 4: 'child', 11: 'teen', 6: 'adult', 10: 'elder' };
const PET_BITS = [12, 13, 24, 25, 26, 27, 28, 29];
const STAGE_ORDER = ['baby', 'toddler', 'child', 'teen', 'adult', 'elder'];

// ages: the stages of life the line is flagged for, in the order of life; pets: the animals it is flagged for.
// Both empty: a line the flags say nothing about (an internal one, usually).
function decodeTtabFlags(flags, version) {
  let f = flags >>> 0;
  if (version < 0x54) f ^= 0x70; // children, "demo child" and adults are the other way round before Pets
  const stages = new Set(), pets = [];
  for (let b = 0; b < 32; b++) {
    if (!(f & (1 << b))) continue;
    if (STAGE_OF_BIT[b]) stages.add(STAGE_OF_BIT[b]);
    else if (PET_BITS.includes(b)) pets.push(TTAB_FLAG_BITS[b]);
  }
  return { ages: STAGE_ORDER.filter(s => stages.has(s)), pets };
}

function ts2GroupHash(name) {
  let crc = 0xB704CE;
  const s = String(name).toLowerCase();
  for (let i = 0; i < s.length; i++) {
    crc ^= (s.charCodeAt(i) << 16);
    for (let b = 0; b < 8; b++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864CFB;
    }
  }
  return (0x7F000000 | (crc & 0xFFFFFF)) >>> 0;
}

function parseGuid(guidInput) {
  if (typeof guidInput === 'number' && Number.isFinite(guidInput)) {
    return guidInput >>> 0;
  }
  const s = String(guidInput).trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16) >>> 0;
  if (/^-?\d+$/.test(s)) return Number(s) >>> 0;
  if (/^[0-9a-f]{1,8}$/i.test(s)) return parseInt(s, 16) >>> 0;
  return NaN;
}

class ActionCatalog {
  constructor(gameRoot, downloadsDir) {
    this.gameRoot = gameRoot;
    this.downloadsDir = downloadsDir;
    this.cache = new Map(); // guidUint32 -> result object
    this.nameCache = new Map(); // definition name -> result object (for objects whose run-time id is found nowhere)
    this.semiCache = new Map(); // semiGlobalName -> actions array
    this.groupMenuCache = new Map(); // "group|<group>" or "local|<file>" -> the pie menu of an object group ({ rec, actions } | null)
    this.personCache = null;
    this.gameFiles = null;
    this.downloadFiles = null;
    this.index = null; // built once per server: where every definition, TTAB, TTAs and GLOB was read last
    this._indexPromise = null;
    this._files = null;
    this._ownBhav = Object.create(null); // "<file>|<group>|<inst>" -> whether the group of a table has a BHAV of its own with that number
  }

  // A number below 0x1000 in a table's test column is a global function, unless the table's own group defines
  // a BHAV with that number (which a custom object may). pkOrRec: an open package, or the index record of a table.
  _testIsGlobal(pkOrRec, group, inst) {
    if (pkOrRec && pkOrRec.res) return !pkOrRec.res.some(x => x.type === BHAV && x.group === group && x.inst === inst);
    const key = `${pkOrRec.file}|${group}|${inst}`;
    if (!(key in this._ownBhav)) {
      let has = null, pk;
      try { pk = readPackage(pkOrRec.file); } catch { pk = null; }
      if (pk) { try { has = pk.res.some(x => x.type === BHAV && x.group === group && x.inst === inst); } finally { close(pk); } }
      this._ownBhav[key] = has;
    }
    return this._ownBhav[key] !== true;
  }

  // The lines of a pie-menu table with their English names. fallbackEnglish (index -> text) names the lines
  // whose text is blank in the table in force: a package that replaces a table with an older one leaves the
  // lines of later packs without text (seen on 2026-12-21 with the Sim's menu: 50 blank lines), and such a
  // line gets the game's own name, marked "unnamed".
  _extractActions(ttabBody, ttasBody, hideMenuTest, fallbackEnglish) {
    const parsed = parseTTAB(ttabBody);
    const english = {};
    T.readTextList(ttasBody, 64).strings.forEach((s, i) => {
      if (s.used === 1) english[i] = s.s;
    });
    const actions = [];
    const seen = new Set();
    for (const l of parsed.lines) {
      let text = english[l.stringIndex];
      let unnamed = false;
      if ((!text || !String(text).trim()) && fallbackEnglish && String(fallbackEnglish[l.stringIndex] || '').trim()) {
        text = fallbackEnglish[l.stringIndex];
        unnamed = true;
      }
      if (text === undefined || !String(text).trim()) continue;
      const key = `${l.stringIndex}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const decoded = decodeTtabFlags(l.flags, parsed.version);
      actions.push({
        action_id: l.stringIndex,
        name: text,
        line: l.line,
        action_bhav: `0x${l.action.toString(16).toUpperCase()}`,
        test_bhav: `0x${l.test.toString(16).toUpperCase()}`,
        autonomy: l.autonomy,
        flags: `0x${l.flags.toString(16).toUpperCase()}`,
        ages: decoded.ages,
        ...(decoded.pets.length ? { pets: decoded.pets } : {}),
        ...(unnamed ? { unnamed: true } : {}),
        debug_only: Boolean(l.flags & 0x80) || text.startsWith('*'),
        ...(hideMenuTest && l.test === HIDE_MENU ? { hidden: true } : {}),
      });
    }
    return actions;
  }

  // The pie menu of a Sim: PersonGlobals, the table read last - a package in Downloads may replace it, which
  // is how the "Spawn..." menu of the cheat objects is made (on 2026-12-21 one package renamed Maxis's own
  // test-object spawners and took their test functions away) - found like every other table.
  async lookupPersonActions() {
    if (this.personCache) return this.personCache;
    const idx = await this.ensureIndex();
    const tbRec = idx.byKey.get(`${TTAB}:${PERSON_GLOBALS_GROUP}:${PERSON_GLOBALS_TTAB}`);
    const taRec = idx.byKey.get(`${TTAS}:${PERSON_GLOBALS_GROUP}:${PERSON_GLOBALS_TTAB}`);
    const tb = tbRec ? this._body(tbRec, TTAB) : null;
    const ta = taRec ? this._body(taRec, TTAS) : null;
    if (!tb || !ta) return { found: false, error: 'PersonGlobals TTAB not found in game packages.' };
    // the game's own text of the lines, for those the table in force leaves blank
    let gameEnglish = null;
    for (const f of this._getGameFiles()) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        const gta = pk.res.find(x => x.type === TTAS && x.group === PERSON_GLOBALS_GROUP && x.inst === PERSON_GLOBALS_TTAB);
        if (!gta) continue;
        gameEnglish = {};
        T.readTextList(getBody(pk, gta).data, 64).strings.forEach((s, i) => { if (s.used === 1) gameEnglish[i] = s.s; });
        break;
      } finally {
        close(pk);
      }
    }
    const actions = this._extractActions(tb, ta, this._testIsGlobal(tbRec, PERSON_GLOBALS_GROUP, HIDE_MENU), gameEnglish);
    const spawns = actions.filter(a => /^Spawn\.\.\.\//.test(String(a.name).trim()));
    const unnamed = actions.filter(a => a.unnamed).length;
    this.personCache = {
      found: true,
      name: 'Person (PersonGlobals)',
      group: hex8(PERSON_GLOBALS_GROUP),
      ttabInstance: `0x${PERSON_GLOBALS_TTAB.toString(16).toUpperCase()}`,
      semiGlobal: 'PersonGlobals',
      source: this._label(tbRec.file),
      actions,
      ...(unnamed ? { note: `${unnamed} lines of the Sim's menu have no text in the table in force (${this._label(tbRec.file)} replaces the game's table and carries no text for them): their names here are the game's own, marked "unnamed", and their entries in the game's pie menu are blank.` } : {}),
      ...(spawns.length ? { spawnHint: `This game has the "Spawn..." menu on its Sims (${spawns.length} lines, shown with include_debug = true). Pushed on a Sim with object_id = that same Sim, a line is meant to create the named object next to the Sim: ${spawns.map(a => `${a.action_id} ${a.name.trim()}`).join('; ')}.` } : {}),
      hint: 'Social interactions go with object_id = the target Sim\'s id (Talk.../Chat = 139, Entertain.../Joke = 127, Hug.../Friendly = 91, Hug.../Romantic = 56, Greet = 29). A baby or toddler is the target of an older Sim: Change Diaper = 97, Snuggle = 88, Cuddle Baby = 79, Play With Baby = 171, Play.../Peek-A-Boo = 567. With include_debug = true come the lines Maxis stars although they are ordinary care: *Toss In Air = 124, *Teach To Walk = 128, *Teach To Talk = 129, *Carry Youngster = 189. 460 Toss In Air and 461 Cuddle With Toddler are the pets\' lines, and lines marked "hidden" are internal parts of interactions, not pie-menu entries: to feed a baby or toddler use the fridge (10 Baby Bottle, p0 = the child\'s Sim id), to put it to bed the crib (0 Put To Bed, p0 = the child\'s Sim id).',
    };
    return this.personCache;
  }

  // The pie menu of a semi-global group (objects of one family share it through their GLOB): in the group the
  // name hashes to, or else in any group whose GLOB carries the name.
  _semiInFiles(files, semiName, sgGroup) {
    for (const f of files) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        const srcTag = this._label(f);
        const ownTb = pk.res.find(x => x.type === TTAB && x.group === sgGroup);
        if (ownTb) {
          const ownTa = pk.res.find(x => x.type === TTAS && x.group === sgGroup && x.inst === ownTb.inst);
          if (ownTa) {
            return { group: hex8(sgGroup), ttabInstance: `0x${ownTb.inst.toString(16).toUpperCase()}`, source: srcTag, actions: this._extractActions(getBody(pk, ownTb).data, getBody(pk, ownTa).data, this._testIsGlobal(pk, sgGroup, HIDE_MENU)) };
          }
        }
        for (const gl of pk.res) {
          if (gl.type !== GLOB) continue;
          let semi;
          try { semi = T.decGLOB(getBody(pk, gl).data).semi; } catch { continue; }
          if (semi !== semiName) continue;
          const tb = pk.res.find(x => x.type === TTAB && x.group === gl.group);
          if (!tb) continue;
          const ta = pk.res.find(x => x.type === TTAS && x.group === gl.group && x.inst === tb.inst);
          if (!ta) continue;
          return { group: hex8(gl.group), ttabInstance: `0x${tb.inst.toString(16).toUpperCase()}`, source: srcTag, actions: this._extractActions(getBody(pk, tb).data, getBody(pk, ta).data, this._testIsGlobal(pk, gl.group, HIDE_MENU)) };
        }
      } catch {
        continue;
      } finally {
        close(pk);
      }
    }
    return null;
  }

  lookupSemiGlobal(semiName) {
    if (!semiName) return null;
    if (this.semiCache.has(semiName)) return this.semiCache.get(semiName);
    const res = this._semiInFiles(this._getGameFiles(), semiName, ts2GroupHash(semiName))
      || this._semiInFiles(this._getDownloadFiles(), semiName, ts2GroupHash(semiName));
    this.semiCache.set(semiName, res);
    return res;
  }

  // newest first, for the searches that do not use the index
  _getGameFiles() {
    if (!this.gameFiles) this.gameFiles = gamePackages(this.gameRoot).reverse();
    return this.gameFiles;
  }

  _getDownloadFiles() {
    if (!this.downloadFiles) this.downloadFiles = downloadsLoadOrder(this.downloadsDir).reverse();
    return this.downloadFiles;
  }

  // "EP9" for a package of the game, "Downloads/<folder>/<file>" for custom content
  _label(f) {
    if (this.downloadsDir) {
      const rel = path.relative(this.downloadsDir, f);
      if (rel && !path.isAbsolute(rel) && !rel.startsWith('..')) return 'Downloads/' + rel;
    }
    return path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f)))));
  }

  // every package in the order the game reads them: its own packages first, Downloads last
  _allFiles() {
    if (!this._files) this._files = [...gamePackages(this.gameRoot), ...downloadsLoadOrder(this.downloadsDir)];
    return this._files;
  }

  // The index is read once per server, in the background. It takes a few seconds over thousands of packages,
  // and is built in slices so that the server keeps answering meanwhile; a lookup that comes early waits for it.
  ensureIndex() {
    if (this.index) return Promise.resolve(this.index);
    if (!this._indexPromise) {
      this._indexPromise = this._buildIndex().catch(err => { this._indexPromise = null; throw err; });
    }
    return this._indexPromise;
  }

  warmUp() {
    this.ensureIndex().catch(() => { /* the next lookup tries again and reports */ });
  }

  async _buildIndex() {
    const started = Date.now();
    const idx = { byGuid: new Map(), byName: new Map(), byGuidGame: new Map(), byNameGame: new Map(), byKey: new Map(), globByGroup: new Map(), ttabsByGroup: new Map(), local: new Map(), objdsByFile: new Map(), files: 0, unreadable: 0, definitions: 0, localDefinitions: 0, ms: 0 };
    const files = this._allFiles();
    for (let i = 0; i < files.length; i++) {
      this._indexFile(idx, files[i]);
      if (i % 40 === 39) await new Promise(resolve => setImmediate(resolve));
    }
    idx.ms = Date.now() - started;
    this.index = idx;
    return idx;
  }

  _indexFile(idx, f) {
    let pk;
    try { pk = readPackage(f); } catch { idx.unreadable++; return; }
    idx.files++;
    const inDownloads = this._label(f).startsWith('Downloads/');
    const local = new Map(); // the tables and the semi-global of this file, when it keeps to the group 0xFFFFFFFF
    try {
      for (const r of pk.res) {
        if (r.type === OBJD) {
          let d;
          try { d = getBody(pk, r).data; } catch { continue; }
          if (d.length < 0x70) continue;
          const rec = { file: f, group: r.group, inst: r.inst, name: T.cstr(d, 0, 64).s, guid: d.readUInt32LE(0x5C) >>> 0 };
          idx.definitions++;
          if (r.group === LOCAL_GROUP) idx.localDefinitions++;
          idx.byGuid.set(rec.guid, rec); // a later file overrides an earlier one with the same GUID
          idx.byName.set(rec.name, rec);
          if (!idx.objdsByFile.has(f)) idx.objdsByFile.set(f, []);
          idx.objdsByFile.get(f).push(rec);
          if (!inDownloads) { idx.byGuidGame.set(rec.guid, rec); idx.byNameGame.set(rec.name, rec); }
        } else if (r.type === TTAB || r.type === TTAS) {
          const rec = { file: f, group: r.group, inst: r.inst };
          if (r.group === LOCAL_GROUP) local.set(`${r.type}:${r.inst}`, rec);
          else {
            idx.byKey.set(`${r.type}:${r.group}:${r.inst}`, rec);
            // the pie menus a group holds, by instance: the menu an object without a table of its own reads
            if (r.type === TTAB) {
              if (!idx.ttabsByGroup.has(r.group)) idx.ttabsByGroup.set(r.group, new Map());
              idx.ttabsByGroup.get(r.group).set(r.inst, rec); // a later file overrides the same table
            }
          }
        } else if (r.type === GLOB) {
          const rec = { file: f, group: r.group, inst: r.inst };
          if (r.group === LOCAL_GROUP) local.set(`${GLOB}`, rec);
          else idx.globByGroup.set(r.group, rec);
        }
      }
      if (local.size) idx.local.set(f, local);
    } finally {
      close(pk);
    }
  }

  // the body of one resource the index points at, or null when it cannot be read now
  _body(rec, type) {
    let pk;
    try { pk = readPackage(rec.file); } catch { return null; }
    try {
      const r = pk.res.find(x => x.type === type && x.group === rec.group && x.inst === rec.inst);
      if (!r) return null;
      try { return getBody(pk, r).data; } catch { return null; }
    } finally {
      close(pk);
    }
  }

  // Where the tables and the semi-global of a definition are found: in its own package when the definition
  // lives in the group 0xFFFFFFFF, else by (group, instance) over every package, the one read last winning.
  _tablesOf(rec, idx) {
    const local = rec.group === LOCAL_GROUP ? (idx.local.get(rec.file) || new Map()) : null;
    return {
      table: (type, inst) => (local ? local.get(`${type}:${inst}`) : idx.byKey.get(`${type}:${rec.group}:${inst}`)),
      glob: local ? local.get(`${GLOB}`) : idx.globByGroup.get(rec.group),
    };
  }

  // The lines of the tiles of a multi-tile object, each table read in the tile's own right
  _menusOfTiles(parts, idx) {
    const seen = new Set(), actions = [];
    for (const part of parts) {
      const d = this._body(part, OBJD);
      if (!d || d.length < 0x70) continue;
      const inst = d.readUInt16LE(0x4E);
      const tables = this._tablesOf(part, idx);
      const tbRec = tables.table(TTAB, inst), taRec = tables.table(TTAS, inst);
      const tb = tbRec ? this._body(tbRec, TTAB) : null, ta = taRec ? this._body(taRec, TTAS) : null;
      if (!tb || !ta) continue;
      for (const a of this._extractActions(tb, ta, this._testIsGlobal(tbRec, part.group, HIDE_MENU))) {
        const key = `${a.action_id}:${a.name}`;
        if (!seen.has(key)) { seen.add(key); actions.push(a); }
      }
    }
    return actions;
  }

  _resultFor(rec, idx) {
    const d = this._body(rec, OBJD);
    if (!d || d.length < 0x70) return null;
    const objName = T.cstr(d, 0, 64).s;
    const ttabInst = d.readUInt16LE(0x4E);
    const guid = d.readUInt32LE(0x5C) >>> 0;
    const tables = this._tablesOf(rec, idx);
    let semiGlobal = null;
    const gl = tables.glob;
    if (gl) {
      const body = this._body(gl, GLOB);
      if (body) { try { semiGlobal = T.decGLOB(body).semi; } catch { /* ignore */ } }
    }
    const result = {
      found: true,
      name: objName,
      guid,
      guidHex: hex8(guid),
      group: hex8(rec.group),
      ttabInstance: `0x${ttabInst.toString(16).toUpperCase()}`,
      semiGlobal,
      source: this._label(rec.file),
      actions: [],
    };

    const tbRec = tables.table(TTAB, ttabInst);
    const taRec = tables.table(TTAS, ttabInst);
    const tb = tbRec ? this._body(tbRec, TTAB) : null;
    const ta = taRec ? this._body(taRec, TTAS) : null;
    if (!tb || !ta) {
      // a multi-tile object whose lead tile carries no table (0xFFFF): the game shows the menu of the tile that
      // was clicked, so the lines of all its tiles ("Name - (x,y)") are given together
      const parts = (idx.objdsByFile.get(rec.file) || []).filter(p => p !== rec && p.name.startsWith(`${objName} - (`));
      const merged = this._menusOfTiles(parts, idx);
      if (merged.length) {
        result.actions = merged;
        result.note = `The lead tile of this multi-tile object has no table of its own: these are the lines of its ${parts.length} tiles, and in the game the tile that is clicked decides which of them appear.`;
        const familyHint = this._familyHint(semiGlobal);
        if (familyHint) result.hint = familyHint;
        return result;
      }
      // No table of its own (index 0xFFFF, or the table it names is not in its group): in this game every object
      // group carries its family's pie menu, and the game reads that one. Maxis used one semi-global name for
      // dozens of groups whose tables differ: found by name, the lead tile of a two-tile tub got a menu without
      // "Take Shower", while the game ran interaction 20 on it, which exists only in the table of its own group
      // (seen in play on 2026-12-23).
      const own = this._menuOfGroup(rec, idx);
      if (own) {
        result.actions = own.actions;
        result.menuSource = this._label(own.rec.file);
        result.menuGroup = hex8(rec.group);
        result.menuInstance = `0x${own.rec.inst.toString(16).toUpperCase()}`;
        result.note = `No table of its own (${!tb ? 'TTAB' : 'TTAs'} 0x${ttabInst.toString(16).toUpperCase()}): this is the pie menu of the object's own group (TTAB ${result.menuInstance} of group ${result.menuGroup}), the one the game reads for it.`;
        const familyHint = this._familyHint(semiGlobal);
        if (familyHint) result.hint = familyHint;
        return result;
      }
      const sg = semiGlobal ? this.lookupSemiGlobal(semiGlobal) : null;
      if (sg) {
        result.actions = sg.actions;
        result.note = `Inherited TTAB ${sg.ttabInstance} from semi-global "${semiGlobal}" (${sg.source}, group ${sg.group}): the object's own group holds no readable pie menu.`;
        const familyHint = this._familyHint(semiGlobal);
        if (familyHint) result.hint = familyHint;
      } else {
        result.note = `Object definition found, but ${!tb ? 'TTAB' : 'TTAs'} 0x${ttabInst.toString(16).toUpperCase()} is missing in group ${hex8(rec.group)}, which holds no other pie menu (may inherit semi-global interactions).`;
      }
      return result;
    }

    result.actions = this._extractActions(tb, ta, this._testIsGlobal(tbRec, rec.group, HIDE_MENU));
    const foreign = [...new Set([tbRec.file, taRec.file])].filter(f => f !== rec.file);
    if (foreign.length) {
      result.menuSource = foreign.map(f => this._label(f)).join(', ');
      result.note = `The definition comes from ${result.source}, its pie menu (TTAB/TTAs) from ${result.menuSource}: the package brings no menu of its own, as a default replacement often does.`;
    }

    const familyHint = this._familyHint(semiGlobal);
    if (familyHint) result.hint = familyHint;
    return result;
  }

  // The pie menu of an object's own group: its table with the lowest instance (the main one; 0x82, 0x83 ... are
  // sub-menus), read where it was read last. null when the group has none that can be read. A package that keeps
  // to the group 0xFFFFFFFF has that group to itself: its own tables.
  _menuOfGroup(rec, idx) {
    const local = rec.group === LOCAL_GROUP;
    const key = local ? `local|${rec.file}` : `group|${rec.group}`;
    if (this.groupMenuCache.has(key)) return this.groupMenuCache.get(key);
    const own = local ? (idx.local.get(rec.file) || new Map()) : null;
    const tables = local
      ? [...own.entries()].filter(([k]) => k.startsWith(`${TTAB}:`)).map(([, r]) => r)
      : [...(idx.ttabsByGroup.get(rec.group) || new Map()).values()];
    tables.sort((a, b) => a.inst - b.inst);
    let menu = null;
    for (const tbRec of tables) {
      const taRec = local ? own.get(`${TTAS}:${tbRec.inst}`) : idx.byKey.get(`${TTAS}:${rec.group}:${tbRec.inst}`);
      const tb = this._body(tbRec, TTAB), ta = taRec ? this._body(taRec, TTAS) : null;
      if (!tb || !ta) continue;
      menu = { rec: tbRec, actions: this._extractActions(tb, ta, this._testIsGlobal(tbRec, rec.group, HIDE_MENU)) };
      break;
    }
    this.groupMenuCache.set(key, menu);
    return menu;
  }

  // What a model misread in play (2026-12-21) about the object families whose menu is a semi-global: the
  // numbers were read from the game's own tables and their BHAVs (NOTES.md, "Malyshi i krovatki": the babies and the cribs).
  _familyHint(semiGlobal) {
    if (!semiGlobal) return null;
    if (/fridge/i.test(semiGlobal)) {
      return 'Fridge food interactions (0=Have a Snack, 2=Have Meal, 3=Serve Meal) require p0 = object_id of a hidden Food Menu object (category 40). Use list_objects(category=40) for real meals (e.g. Cereal, Omelette, Pancakes, Chef Salad, Grilled Cheese, Lunch Meat Sandwich, Mac & Cheese, Spaghetti, Salmon). To feed a child with a bottle an older Sim uses 10 "Baby Bottle" with p0 = the toddler\'s Sim id, or 4 "Feed Baby" with p0 = the baby\'s Sim id (the game offers them when the child is hungry); 15 "Get Bottle" and 16 "Feed Baby" are their hidden, menu-internal parts.';
    }
    if (/foodcontainer/i.test(semiGlobal)) {
      return 'FoodContainer Dynamic Menu: action_id 0 = Resume Cooking, action_id 1 = Clean Up w/o Dish; both require p0 = object_id of the Food object inside the container (same location).';
    }
    if (/^crib/i.test(semiGlobal)) {
      return 'A crib is used by an older Sim (a teen or an adult; the lines are flagged for teens and older) with object_id = the crib: 0 "Put To Bed" with p0 = the baby\'s or toddler\'s Sim id puts the child in (the crib must be empty; the game offers it when the child is tired, Energy <= -50), 2 "Get Sleeper Out" takes the child out and 7 "Tuck In..." tucks in the child sleeping there (both without p0). There is no Sleep here, and a baby or toddler never sleeps in a bed. The lines marked hidden (Put In Crib, Be Put To Bed, In Crib, Let Sleeper Out) are the internal parts of these interactions, not pie-menu entries: "Put In Crib" and "Let Sleeper Out" 9 are flagged for teens and older like their parents, "Be Put To Bed" and "In Crib" for the child (they are what runs on the child). On 2026-12-21 a co-player pushed "Put In Crib" to the toddler himself, and "Test Cancel Interaction" as if it were Sleep: the game refused the first, as it refuses any line that is not flagged for the Sim\'s stage of life, and never answered the second. "Test Cancel Interaction" (5) and "Be Tested" (6) have no test function at all: they are the game\'s own service lines, not Sleep.';
    }
    if (/^bed/i.test(semiGlobal)) {
      return 'Beds are for children and older: a baby or toddler cannot Sleep or Relax here (a toddler sleeps in a crib, put to bed by an older Sim). 0 and 5 are both "Sleep".';
    }
    return null;
  }

  // The object the game uses for a GUID: custom content before the game's own packages, the file read last
  // before the others. With includeDownloads = false only the game's own packages count.
  async lookup(guidInput, includeDownloads = true) {
    const guid = parseGuid(guidInput);
    if (Number.isNaN(guid)) {
      return { found: false, error: `Invalid GUID: ${guidInput}` };
    }
    if (this.cache.has(guid)) {
      return this.cache.get(guid);
    }
    const idx = await this.ensureIndex();
    const rec = includeDownloads ? idx.byGuid.get(guid) : idx.byGuidGame.get(guid);
    const res = rec ? this._resultFor(rec, idx) : null;
    const out = res || {
      found: false,
      guid,
      guidHex: hex8(guid),
      error: `No OBJD with GUID ${hex8(guid)} found in the game's packages${includeDownloads ? ' or Downloads' : ''}.`,
    };
    this.cache.set(guid, out);
    return out;
  }

  // A few objects report an id at run time that no definition carries. Their name on the lot is the name of
  // their definition, so they are found by it.
  async lookupByName(name) {
    if (this.nameCache.has(name)) return this.nameCache.get(name);
    const idx = await this.ensureIndex();
    const rec = idx.byName.get(name);
    const out = rec ? this._resultFor(rec, idx) : null;
    this.nameCache.set(name, out);
    return out;
  }

  // for bridge_status: whether the index is there, and what it holds
  stats() {
    const idx = this.index;
    return {
      ready: Boolean(idx),
      packagesRead: idx ? idx.files : null,
      packagesUnreadable: idx ? idx.unreadable : null,
      definitions: idx ? idx.definitions : null,
      localDefinitions: idx ? idx.localDefinitions : null,
      builtInMs: idx ? idx.ms : null,
    };
  }

  // The global functions of the game (the BHAVs of the globals group), by name: about 1,400, read on the first
  // call and kept. A later pack may bring a function again; the newest pack wins, as the game reads them.
  // { list: [{ inst, name }] in the order of their numbers, byName: lower-case name -> the same }
  async gameFunctions() {
    if (this._functions) return this._functions;
    const byInst = new Map();
    for (const f of this._getGameFiles()) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        for (const r of pk.res) {
          if (r.type !== BHAV || r.group !== GLOBAL_GROUP || byInst.has(r.inst)) continue;
          let name = '';
          try { name = T.cstr(getBody(pk, r).data, 0, 64).s; } catch { continue; }
          if (!name.trim()) continue;
          byInst.set(r.inst, { inst: r.inst, name: name.trim() });
        }
      } finally {
        close(pk);
      }
    }
    const list = [...byInst.values()].sort((a, b) => a.inst - b.inst);
    this._functions = { list, byName: new Map(list.map(f => [f.name.toLowerCase(), f])) };
    return this._functions;
  }
}

module.exports = { ActionCatalog, parseGuid, decodeTtabFlags };
