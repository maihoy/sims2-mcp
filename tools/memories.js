// Reads a Sim's memories from the saved neighborhood (as of the last save). Read-only.
//
// Where things are (The Sims 2 Legacy Collection; found by reading the game's files, 2026-12-21):
// - Memories live in the record NGBH (type 0x4E474248) of <Neighborhoods>\Nxxx\Nxxx_Neighborhood.package as a flat
//   list of items: [u32 type GUID][u32 3][u32 0][u32 n][n x u16 fields]. The type GUID is the GUID of an invisible
//   "Memory - ..." object of the game, whose catalog strings (CTSS 0x7D0 for a male owner / 0x7D1 for a female
//   owner) hold the name of the memory in every language of the game, with $Subject for the other Sim.
//   Fields (u16): [0] 4 = a bad memory; [3] the owner's age in days; [4] the neighbor id of the subject (the owner
//   when there is none); [5..6] the owner's GUID; [7..11] values (relationship scores and the like); [12] (only in
//   the newer items with n = 13) the owner's neighbor id.
// - A Sim's record 0xAACE2EFB (instance = neighbor id) holds the Sim's GUID at offset 476; the character package
//   with that GUID (in Characters\) holds the first and last name in its CTSS 0x7D0 (language 1).
'use strict';
const fs = require('fs');
const path = require('path');
const { readPackage, getBody, close, hex8 } = require('./dbpf');
const T = require('./ts2');

const NGBH = 0x4E474248, SIMREC = 0xAACE2EFB, OBJD = 0x4F424A44, CTSS = 0x43545353;
const SIM_GUID_OFFSET = 476;
const LANG_EN = 1, LANG_RU = 13;

// strings of a text list by language: { 1: [...], 13: [...] }
function byLanguage(d) {
  const out = {};
  try {
    for (const s of T.readTextList(d, 64).strings) (out[s.used] = out[s.used] || []).push(s.s);
  } catch (err) { /* unreadable: nothing known about it */ }
  return out;
}

// first and last name of a Sim in the game's language (lang 'ru'), falling back to the English one
function namesOf(d, lang) {
  const t = byLanguage(d);
  const pick = l => (t[l] || []).filter(Boolean);
  const names = (lang === 'ru' && pick(LANG_RU).length ? pick(LANG_RU) : pick(LANG_EN));
  return { first: names[0] || '', last: names[1] || '' };
}

// the texts of a memory in the wanted language, for a female owner where the game has a separate form
function pickTexts(male, female, lang, isFemale) {
  const l = lang === 'ru' ? LANG_RU : LANG_EN;
  const from = t => (t && (t[l] || t[LANG_EN])) ? (t[l] || t[LANG_EN]) : null;
  return { main: (isFemale && from(female)) || from(male) || [] };
}

class Memories {
  // gameRoot: the game's install folder (for the memory objects); userDir: the game's user folder
  constructor(gameRoot, userDir) {
    this.gameRoot = gameRoot;
    this.userDir = userDir;
    this.types = null;		// memory GUID -> { name, male, female } (texts by language)
    this.hood = null;		// the open neighborhood
  }

  // Every "Memory - ..." object of the game with its strings. Later packages override earlier ones.
  _loadTypes() {
    if (this.types) return this.types;
    const types = new Map();
    const packages = [];
    for (const ep of fs.readdirSync(this.gameRoot)) { const p = path.join(this.gameRoot, ep, 'TSData', 'Res', 'Objects', 'objects.package'); if (fs.existsSync(p)) packages.push(p); }
    for (const f of packages.reverse()) {
      let pk; try { pk = readPackage(f); } catch (err) { continue; }
      try {
        for (const r of pk.res) {
          if (r.type !== OBJD) continue;
          let d; try { d = getBody(pk, r).data; } catch (err) { continue; }
          const name = d.length > 0x60 ? T.cstr(d, 0, 64).s : '';
          if (!/^Memory - /i.test(name)) continue;
          const guid = d.readUInt32LE(0x5C) >>> 0;
          const ctss = inst => { const c = pk.res.find(x => x.type === CTSS && x.group === r.group && x.inst === inst); if (!c) return {}; try { return byLanguage(getBody(pk, c).data); } catch (err) { return {}; } };
          types.set(guid, { name: name.replace(/^Memory - /, ''), male: ctss(0x7D0), female: ctss(0x7D1) });
        }
      } finally { close(pk); }
    }
    this.types = types;
    return types;
  }

  // The Sims of one neighborhood: GUID -> names, from their character packages.
  _loadSims(dir, lang) {
    const sims = new Map();
    const chars = path.join(dir, 'Characters');
    if (!fs.existsSync(chars)) return sims;
    for (const f of fs.readdirSync(chars)) {
      if (!/\.package$/i.test(f)) continue;
      let pk; try { pk = readPackage(path.join(chars, f)); } catch (err) { continue; }
      try {
        const o = pk.res.find(x => x.type === OBJD && x.inst !== 0);
        if (!o) continue;
        const d = getBody(pk, o).data;
        const guid = d.readUInt32LE(0x5C) >>> 0;
        const c = pk.res.find(x => x.type === CTSS && x.inst === 0x7D0);
        let first = '', last = '';
        if (c) { try { ({ first, last } = namesOf(getBody(pk, c).data, lang)); } catch (err) { /* names unknown */ } }
        if (!first) first = (T.cstr(d, 0, 64).s.split(' - ')[1] || '').trim();
        sims.set(guid, { first, last, file: f });
      } finally { close(pk); }
    }
    return sims;
  }

  // Opens the neighborhood that holds the given Sim (by neighbor id, and by GUID when known).
  // lang: 'ru' names the Sims in the game's Russian texts where they have them.
  open(nid, simGuid, lang) {
    // the open neighborhood is reused until the game saves it again or another language is asked for
    if (this.hood && this.hood.lang === lang && (simGuid ? this.hood.byGuid.has(simGuid) : this.hood.byNid.has(nid))) {
      let unchanged = false;
      try { unchanged = fs.statSync(this.hood.file).mtimeMs === this.hood.savedAt.getTime(); } catch (err) { /* saved somewhere else meanwhile */ }
      if (unchanged) return this.hood;
      this.hood = null;
    }
    const root = path.join(this.userDir, 'Neighborhoods');
    if (!fs.existsSync(root)) throw new Error(`no Neighborhoods folder in ${this.userDir}`);
    let best = null;
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      const file = path.join(dir, `${name}_Neighborhood.package`);
      if (!fs.existsSync(file)) continue;
      let pk; try { pk = readPackage(file); } catch (err) { continue; }
      try {
        const byNid = new Map(), byGuid = new Map();
        for (const r of pk.res) {
          if (r.type !== SIMREC) continue;
          const d = getBody(pk, r).data;
          if (d.length <= SIM_GUID_OFFSET + 4) continue;
          const guid = d.readUInt32LE(SIM_GUID_OFFSET) >>> 0;
          byNid.set(r.inst, guid);
          byGuid.set(guid, r.inst);
        }
        if (!byNid.has(nid) || (simGuid && byNid.get(nid) !== simGuid)) continue;
        const ng = pk.res.find(x => x.type === NGBH);
        if (!ng) continue;
        best = { name, lang, file, savedAt: fs.statSync(file).mtime, byNid, byGuid, items: parseMemories(getBody(pk, ng).data, this._loadTypes()), sims: this._loadSims(dir, lang) };
        if (simGuid) break;
      } finally { close(pk); }
    }
    if (!best) throw new Error(`no saved neighborhood holds a Sim with the neighbor id ${nid}`);
    this.hood = best;
    return best;
  }

  // The memories of one Sim, oldest first, as of the last save of the neighborhood.
  // lang: 'ru' for the game's Russian texts (English where there are none), anything else for English.
  // female: the texts written for a female owner where the game has them ("моя близкая подруга").
  ofSim(nid, simGuid, lang, female) {
    const hood = this.open(nid, simGuid, lang);
    const guid = hood.byNid.get(nid);
    const owner = hood.sims.get(guid) || null;
    const sim = { neighborId: nid, guid: hex8(guid), first: owner ? owner.first : '', last: owner ? owner.last : '' };
    const memories = [];
    for (const it of hood.items) {
      const isOwner = it.fields.length >= 13 ? it.fields[12] === nid : it.ownerGuid === guid;
      if (!isOwner) continue;
      const subjectNid = it.fields[4];
      const subject = subjectNid === nid ? null : hood.sims.get(hood.byNid.get(subjectNid)) || null;
      const who = subject && subject.first ? `${subject.first}${subject.last ? ' ' + subject.last : ''}`.trim() : `Sim #${subjectNid}`;
      const texts = pickTexts(it.type.male, it.type.female, lang, female);
      const fill = (list, which) => ((list || [])[which] || '').replace(/\$Subject/g, who);
      memories.push({
        type: it.type.name,
        name: fill(texts.main, 0),
        nameEn: fill(it.type.male[LANG_EN], 0),
        text: fill(texts.main, 1),
        textEn: (it.type.male[LANG_EN] || [])[1] || '',
        negative: Boolean(it.fields[0] & 4),
        ageDays: it.fields[3],
        ...(subjectNid !== nid ? { subject: { neighborId: subjectNid, name: who } } : {}),
        values: it.fields.slice(7, 12),
      });
    }
    return { neighborhood: hood.name, savedAt: hood.savedAt, sim, count: memories.length, memories };
  }
}

// The flat list of memory items of an NGBH record.
function parseMemories(d, types) {
  const items = [];
  for (let i = 0; i + 18 <= d.length; i++) {
    const g = d.readUInt32LE(i) >>> 0;
    if (!types.has(g)) continue;
    const a = d.readUInt32LE(i + 4), b = d.readUInt32LE(i + 8), c = d.readUInt16LE(i + 12), n = d.readUInt32LE(i + 14);
    if (a !== 3 || b !== 0 || c !== 0 || n < 12 || n > 16 || i + 18 + 2 * n > d.length) continue;
    const fields = [];
    for (let j = 0; j < n; j++) fields.push(d.readUInt16LE(i + 18 + 2 * j));
    items.push({ offset: i, type: types.get(g), ownerGuid: (fields[5] | fields[6] << 16) >>> 0, fields });
  }
  return items;
}

module.exports = { Memories, parseMemories, LANG_EN, LANG_RU };
