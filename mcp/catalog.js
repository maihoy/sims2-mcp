// Fast lazy-cached lookup of Sims 2 object pie-menu interactions (TTAB/TTAs) by GUID.
// Uses the existing DBPF and TTAB parsers in ../tools/. Read-only towards game packages.
'use strict';

const fs = require('fs');
const path = require('path');
const { readPackage, getBody, close, hex8 } = require('../tools/dbpf');
const { parseTTAB } = require('../tools/ttab');
const T = require('../tools/ts2');

const OBJD = 0x4F424A44;
const TTAB = 0x54544142;
const TTAS = 0x54544173;
const GLOB = 0x474C4F42;
const PERSON_GLOBALS_GROUP = 0x7F01EC29;
const PERSON_GLOBALS_TTAB = 0x81;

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

function packRank(pkgPath) {
  const tag = path.basename(path.dirname(path.dirname(path.dirname(path.dirname(pkgPath)))));
  const ep = /^EP(\d+)$/i.exec(tag);
  if (ep) return 100 + Number(ep[1]);
  const sp = /^SP(\d+)$/i.exec(tag);
  if (sp) return 50 + Number(sp[1]);
  return 0;
}

function listGamePackages(gameRoot) {
  if (!gameRoot || !fs.existsSync(gameRoot)) return [];
  const files = [];
  for (const entry of fs.readdirSync(gameRoot)) {
    const p = path.join(gameRoot, entry, 'TSData', 'Res', 'Objects', 'objects.package');
    if (fs.existsSync(p)) files.push(p);
  }
  // Newest EP first because EP9 is cumulative and overrides older packages.
  files.sort((a, b) => packRank(b) - packRank(a));
  return files;
}

function walkPackages(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkPackages(p, out);
    else if (/\.package$/i.test(e.name)) out.push(p);
  }
  return out;
}

class ActionCatalog {
  constructor(gameRoot, downloadsDir) {
    this.gameRoot = gameRoot;
    this.downloadsDir = downloadsDir;
    this.cache = new Map(); // guidUint32 -> result object
    this.nameCache = new Map(); // definition name -> result object (for objects whose run-time id is found nowhere)
    this.semiCache = new Map(); // semiGlobalName -> actions array
    this.personCache = null;
    this.gameFiles = null;
    this.downloadFiles = null;
  }

  _extractActions(pk, tb, ta) {
    const parsed = parseTTAB(getBody(pk, tb).data);
    const english = {};
    T.readTextList(getBody(pk, ta).data, 64).strings.forEach((s, i) => {
      if (s.used === 1) english[i] = s.s;
    });
    const actions = [];
    const seen = new Set();
    for (const l of parsed.lines) {
      const text = english[l.stringIndex];
      if (text === undefined) continue;
      const key = `${l.stringIndex}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      actions.push({
        action_id: l.stringIndex,
        name: text,
        line: l.line,
        action_bhav: `0x${l.action.toString(16).toUpperCase()}`,
        test_bhav: `0x${l.test.toString(16).toUpperCase()}`,
        autonomy: l.autonomy,
        flags: `0x${l.flags.toString(16).toUpperCase()}`,
        debug_only: Boolean(l.flags & 0x80) || text.startsWith('*'),
      });
    }
    return actions;
  }

  lookupPersonActions() {
    if (this.personCache) return this.personCache;
    for (const f of this._getGameFiles()) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        const tb = pk.res.find(x => x.type === TTAB && x.group === PERSON_GLOBALS_GROUP && x.inst === PERSON_GLOBALS_TTAB);
        const ta = pk.res.find(x => x.type === TTAS && x.group === PERSON_GLOBALS_GROUP && x.inst === PERSON_GLOBALS_TTAB);
        if (!tb || !ta) continue;
        this.personCache = {
          found: true,
          name: 'Person (PersonGlobals)',
          group: hex8(PERSON_GLOBALS_GROUP),
          ttabInstance: `0x${PERSON_GLOBALS_TTAB.toString(16).toUpperCase()}`,
          semiGlobal: 'PersonGlobals',
          source: path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f))))),
          actions: this._extractActions(pk, tb, ta),
          hint: 'Social interactions pushed directly onto a target Sim ID (e.g. Talk.../Chat = 139, Entertain.../Joke = 127, Hug.../Friendly = 91, Hug.../Romantic = 56, Greet = 29). Baby/Toddler care directly on baby ID: Change Diaper = 97, Feed Baby = 89, Cuddle Baby = 79, Snuggle = 88, Toss In Air = 460.',
        };
        return this.personCache;
      } finally {
        close(pk);
      }
    }
    return { found: false, error: 'PersonGlobals TTAB not found in game packages.' };
  }

  lookupSemiGlobal(semiName) {
    if (!semiName) return null;
    if (this.semiCache.has(semiName)) return this.semiCache.get(semiName);
    const sgGroup = ts2GroupHash(semiName);
    for (const f of this._getGameFiles()) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        const srcTag = path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f)))));
        // 1) Check the semi-global's own hashed group first (e.g. JobDataGlobals 0x7F8F4EB6)
        const ownTb = pk.res.find(x => x.type === TTAB && x.group === sgGroup);
        if (ownTb) {
          const ownTa = pk.res.find(x => x.type === TTAS && x.group === sgGroup && x.inst === ownTb.inst);
          if (ownTa) {
            const res = {
              group: hex8(sgGroup),
              ttabInstance: `0x${ownTb.inst.toString(16).toUpperCase()}`,
              source: srcTag,
              actions: this._extractActions(pk, ownTb, ownTa),
            };
            this.semiCache.set(semiName, res);
            return res;
          }
        }
        // 2) Otherwise scan ALL sibling object groups referencing this GLOB and pick one with TTAB+TTAs
        for (const gl of pk.res) {
          if (gl.type !== GLOB) continue;
          let semi;
          try { semi = T.decGLOB(getBody(pk, gl).data).semi; } catch { continue; }
          if (semi !== semiName) continue;
          const tb = pk.res.find(x => x.type === TTAB && x.group === gl.group);
          if (!tb) continue;
          const ta = pk.res.find(x => x.type === TTAS && x.group === gl.group && x.inst === tb.inst);
          if (!ta) continue;
          const res = {
            group: hex8(gl.group),
            ttabInstance: `0x${tb.inst.toString(16).toUpperCase()}`,
            source: srcTag,
            actions: this._extractActions(pk, tb, ta),
          };
          this.semiCache.set(semiName, res);
          return res;
        }
      } catch {
        continue;
      } finally {
        close(pk);
      }
    }
    this.semiCache.set(semiName, null);
    return null;
  }

  _getGameFiles() {
    if (!this.gameFiles) this.gameFiles = listGamePackages(this.gameRoot);
    return this.gameFiles;
  }

  _getDownloadFiles() {
    if (!this.downloadFiles) this.downloadFiles = walkPackages(this.downloadsDir);
    return this.downloadFiles;
  }

  _searchInFiles(files, guid, sourceLabelFn, name) {
    for (const f of files) {
      let pk;
      try {
        pk = readPackage(f);
      } catch {
        continue;
      }
      try {
        for (const r of pk.res) {
          if (r.type !== OBJD) continue;
          let d;
          try {
            d = getBody(pk, r).data;
          } catch {
            continue;
          }
          if (d.length < 0x70) continue;
          if (name !== undefined && name !== null ? T.cstr(d, 0, 64).s !== name : (d.readUInt32LE(0x5C) >>> 0) !== guid) continue;

          const objName = T.cstr(d, 0, 64).s;
          const ttabInst = d.readUInt16LE(0x4E);
          const tb = pk.res.find(x => x.type === TTAB && x.inst === ttabInst && x.group === r.group);
          const ta = pk.res.find(x => x.type === TTAS && x.inst === ttabInst && x.group === r.group);
          const gl = pk.res.find(x => x.type === GLOB && x.group === r.group);
          let semiGlobal = null;
          if (gl) {
            try { semiGlobal = T.decGLOB(getBody(pk, gl).data).semi; } catch { /* ignore */ }
          }

          const result = {
            found: true,
            name: objName,
            guid: d.readUInt32LE(0x5C) >>> 0,
            guidHex: hex8(d.readUInt32LE(0x5C) >>> 0),
            group: hex8(r.group),
            ttabInstance: `0x${ttabInst.toString(16).toUpperCase()}`,
            semiGlobal,
            source: sourceLabelFn(f),
            actions: [],
          };

          if (!tb || !ta) {
            const sg = semiGlobal ? this.lookupSemiGlobal(semiGlobal) : null;
            if (sg) {
              result.actions = sg.actions;
              result.note = `Inherited TTAB ${sg.ttabInstance} from semi-global "${semiGlobal}" (${sg.source}, group ${sg.group}).`;
            } else {
              result.note = `Object definition found, but ${!tb ? 'TTAB' : 'TTAs'} 0x${ttabInst.toString(16).toUpperCase()} is missing in group ${hex8(r.group)} (may inherit semi-global interactions).`;
            }
            return result;
          }

          result.actions = this._extractActions(pk, tb, ta);

          if (semiGlobal && /fridge/i.test(semiGlobal)) {
            result.hint = 'Fridge food interactions (0=Have a Snack, 2=Have Meal, 3=Serve Meal) require p0 = object_id of a hidden Food Menu object (category 40). Use list_objects(category=40) for real meals (e.g. Cereal, Omelette, Pancakes, Chef Salad, Grilled Cheese, Lunch Meat Sandwich, Mac & Cheese, Spaghetti, Salmon).';
          } else if (semiGlobal && /foodcontainer/i.test(semiGlobal)) {
            result.hint = 'FoodContainer Dynamic Menu: action_id 0 = Resume Cooking, action_id 1 = Clean Up w/o Dish; both require p0 = object_id of the Food object inside the container (same location).';
          }
          return result;
        }
      } finally {
        close(pk);
      }
    }
    return null;
  }

  lookup(guidInput, includeDownloads = true) {
    const guid = parseGuid(guidInput);
    if (Number.isNaN(guid)) {
      return { found: false, error: `Invalid GUID: ${guidInput}` };
    }
    if (this.cache.has(guid)) {
      return this.cache.get(guid);
    }

    let found = this._searchInFiles(
      this._getGameFiles(),
      guid,
      f => path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f)))))
    );

    if (!found && includeDownloads) {
      found = this._searchInFiles(
        this._getDownloadFiles(),
        guid,
        f => 'Downloads/' + path.relative(this.downloadsDir, f)
      );
    }

    const res = found || {
      found: false,
      guid,
      guidHex: hex8(guid),
      error: `No OBJD with GUID ${hex8(guid)} found in game packages${includeDownloads ? ' or Downloads' : ''}.`,
    };
    this.cache.set(guid, res);
    return res;
  }

  // A few objects report an id at run time that no definition carries (a dishwasher of the game, for one).
  // Their name on the lot is the name of their definition, so they are found by it.
  lookupByName(name) {
    if (this.nameCache.has(name)) return this.nameCache.get(name);
    const tag = f => path.basename(path.dirname(path.dirname(path.dirname(path.dirname(f)))));
    const found = this._searchInFiles(this._getGameFiles(), 0, tag, name)
      || this._searchInFiles(this._getDownloadFiles(), 0, f => 'Downloads/' + path.relative(this.downloadsDir, f), name)
      || null;
    this.nameCache.set(name, found);
    return found;
  }
}

module.exports = { ActionCatalog, parseGuid };
