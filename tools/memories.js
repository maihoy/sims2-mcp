// Reads a Sim's memories: live from the running game, and from the saved neighborhood. Read-only.
//
// Where things are (The Sims 2 Legacy Collection; found by reading the game's files and memory, 2026-12-21):
// - Saved: memories live in the record NGBH (type 0x4E474248) of <Neighborhoods>\Nxxx\Nxxx_Neighborhood.package
//   as a flat list of items: [u32 type GUID][u32 3][u32 0][u32 n][n x u16 fields]. The type GUID is the GUID of
//   an invisible "Memory - ..." object of the game, whose catalog strings (CTSS 0x7D0 for a male owner / 0x7D1
//   for a female owner) hold the name of the memory in every language of the game, with $Subject for the other Sim.
//   Fields (u16): [0] 4 = a bad memory; [1..3] the date, year / month / day (0 0 0 in old items);
//   [4] the neighbor id of the subject, meaningful when the phrase of the memory names one ($Subject);
//   [5..6] the owner's GUID; [7..11] values (relationship scores and the like); [12] (only in the newer items
//   with n = 13) the owner's neighbor id.
// - Live: the running game keeps the description of every Sim it has loaded (on the lot or visiting), and at
//   +0x228 after the Sim's neighbor id in it a std::vector of 28-byte records
//     [u32 type GUID][u32 subject GUID][u32 flags: 4 = a bad memory][4 x i32 values].
//   A record holds no date. The subject is the Sim the memory is about (the owner when there is none, the GUID
//   of an object for a few); 0x6DD33865 marks internal records ("has had a first kiss" and the like) that the
//   game neither shows nor saves. tools\read_wants.exe --memories reads them.
// - A Sim's record 0xAACE2EFB (instance = neighbor id) holds the Sim's GUID at offset 476; the character package
//   with that GUID (in Characters\) holds in its CTSS 0x7D0, per language, three strings: first name, biography,
//   last name.
'use strict';
const fs = require('fs');
const path = require('path');
const { readPackage, getBody, close, hex8 } = require('./dbpf');
const T = require('./ts2');

const NGBH = 0x4E474248, SIMREC = 0xAACE2EFB, OBJD = 0x4F424A44, CTSS = 0x43545353;
const SIM_GUID_OFFSET = 476;
const LANG_EN = 1, LANG_RU = 13;
const NULL_SUBJECT = 0x6DD33865;		// the "subject" of the game's internal live records

// ts2.js reads the strings of a text list that are not UTF-16 as windows-1252. In a Sim's character package the
// Russian name and biography are UTF-8, and read that way they come out as "Ð¢Ð°Ñ€Ð°Ñ" (seen on 2026-12-21). A
// string whose bytes are valid UTF-8 is therefore read again as UTF-8; anything else stays as it was read.
// The bytes 0x80 to 0x9F are the ones windows-1252 does not read as their own number; the five it leaves
// undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) come back as U+0081 and so on, which is their number.
const CP1252_HIGH = { 0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8A: 'Š', 0x8B: '‹', 0x8C: 'Œ', 0x8E: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9A: 'š', 0x9B: '›', 0x9C: 'œ', 0x9E: 'ž', 0x9F: 'Ÿ' };
const BYTE_OF = new Map(Object.keys(CP1252_HIGH).map(b => [CP1252_HIGH[b], Number(b)]));
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function utf8Again(s) {
  if (!/[^\u0000-\u007F]/.test(s)) return s;
  const bytes = [];
  for (const ch of s) {
    const mapped = BYTE_OF.get(ch);
    if (mapped !== undefined) bytes.push(mapped);
    else if (ch.codePointAt(0) <= 0xFF) bytes.push(ch.codePointAt(0));
    else return s; // a character that is no byte of a windows-1252 text: the string was never UTF-8
  }
  try { return UTF8.decode(Uint8Array.from(bytes)); } catch (err) { return s; }
}

// strings of a text list by language: { 1: [...], 13: [...] }
function byLanguage(d) {
  const out = {};
  try {
    for (const s of T.readTextList(d, 64).strings) (out[s.used] = out[s.used] || []).push(utf8Again(s.s));
  } catch (err) { /* unreadable: nothing known about it */ }
  return out;
}

// first name, biography and last name of a Sim in the game's language (lang 'ru'), falling back to the English
// ones. The strings of one language are: first name, biography, last name.
function namesOf(d, lang) {
  const t = byLanguage(d);
  const ru = lang === 'ru' ? (t[LANG_RU] || []) : [];
  const raw = (ru[0] ? ru : t[LANG_EN]) || [];
  return { first: raw[0] || '', bio: raw[1] || '', last: raw.length >= 3 ? raw[2] || '' : raw[1] || '' };
}

// the texts of a memory in the wanted language, for a female owner where the game has a separate form
function pickTexts(male, female, lang, isFemale) {
  const l = lang === 'ru' ? LANG_RU : LANG_EN;
  const from = t => (t && (t[l] || t[LANG_EN])) ? (t[l] || t[LANG_EN]) : null;
  return { main: (isFemale && from(female)) || from(male) || [] };
}

const fullName = s => (s && s.first ? `${s.first}${s.last ? ' ' + s.last : ''}`.trim() : '');

class Memories {
  // gameRoot: the game's install folder (for the memory objects); userDir: the game's user folder
  constructor(gameRoot, userDir) {
    this.gameRoot = gameRoot;
    this.userDir = userDir;
    this.types = null;		// memory GUID -> { guid, name, male, female } (texts by language)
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
          types.set(guid, { guid, name: name.replace(/^Memory - /, ''), male: ctss(0x7D0), female: ctss(0x7D1) });
        }
      } finally { close(pk); }
    }
    this.types = types;
    return types;
  }

  // The Sims of one neighborhood: GUID -> names and biography, from their character packages.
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
        let first = '', last = '', bio = '';
        if (c) { try { ({ first, last, bio } = namesOf(getBody(pk, c).data, lang)); } catch (err) { /* names unknown */ } }
        if (!first) first = (T.cstr(d, 0, 64).s.split(' - ')[1] || '').trim();
        sims.set(guid, { first, last, bio, file: f });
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
      // saved meanwhile: read the same neighborhood again (through the Sim it was opened with), never search
      // for the id elsewhere: another neighborhood can have a Sim with the same number
      const stale = this.hood;
      this.hood = null;
      const again = this.open(stale.sample.neighborId, stale.sample.guid, lang);
      if (simGuid ? again.byGuid.has(simGuid) : again.byNid.has(nid)) return again;
      throw new Error(`${again.name} no longer holds a Sim with the ${simGuid ? `GUID ${hex8(simGuid)}` : `neighbor id ${nid}`} in its last save`);
    }
    const root = path.join(this.userDir, 'Neighborhoods');
    if (!fs.existsSync(root)) throw new Error(`no Neighborhoods folder in ${this.userDir}`);
    // Without a GUID the id alone would pick any neighborhood that has a Sim with that number (two
    // neighborhoods can both have a Sim number 392): so when the neighborhood of the lot is open and has no
    // such Sim, the Sim is not in the last save, not elsewhere.
    if (simGuid === undefined) {
      const open = this._currentHood(lang);
      if (open && !open.byNid.has(nid)) throw new Error(`${open.name}, the neighborhood of the lot, has no Sim with the neighbor id ${nid} in its last save (a Sim born since the last save is in none yet)`);
    }
    let best = null;
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      const file = path.join(dir, `${name}_Neighborhood.package`);
      if (!fs.existsSync(file)) continue;
      // The game rewrites the package while it saves, and a read that starts meanwhile gets half a file:
      // when it changed during the read, wait until it is still and read it again.
      let hood = null;
      for (let attempt = 0; attempt < 4 && !hood; attempt++) {
        let before = null;
        try { before = fs.statSync(file); } catch (err) { break; }
        const read = this._readHood(name, lang, file);
        if (!read) break;
        let after = null;
        try { after = fs.statSync(file); } catch (err) { /* being replaced right now */ }
        if (!after || !before || after.size !== before.size || after.mtimeMs !== before.mtimeMs) { this._settled(file); continue; }
        hood = read;
      }
      if (!hood || !hood.byNid.has(nid) || (simGuid && hood.byNid.get(nid) !== simGuid)) continue;
      hood.sims = this._loadSims(dir, lang);
      best = hood;
      if (simGuid) break;
    }
    if (!best) throw new Error(`no saved neighborhood holds a Sim with the neighbor id ${nid}`);
    this.hood = best;
    return best;
  }

  // One saved neighborhood from its package, without the names of its Sims (they are loaded only for the
  // neighborhood that is asked for): { name, lang, file, savedAt, byNid, byGuid, items, sample } or null.
  // sample is the first Sim the neighborhood can be reopened through.
  _readHood(name, lang, file) {
    let pk;
    try { pk = readPackage(file); } catch (err) { return null; }
    try {
      const ng = pk.res.find(x => x.type === NGBH);
      if (!ng) return null;
      const byNid = new Map(), byGuid = new Map();
      for (const r of pk.res) {
        if (r.type !== SIMREC) continue;
        const d = getBody(pk, r).data;
        if (d.length <= SIM_GUID_OFFSET + 4) continue;
        const guid = d.readUInt32LE(SIM_GUID_OFFSET) >>> 0;
        byNid.set(r.inst, guid);
        byGuid.set(guid, r.inst);
      }
      const items = parseMemories(getBody(pk, ng).data, this._loadTypes());
      const first = byNid.keys().next().value;
      return { name, lang, file, savedAt: fs.statSync(file).mtime, byNid, byGuid, items, sims: new Map(), sample: { neighborId: first, guid: byNid.get(first) } };
    } catch (err) {
      return null;		// unreadable or half written: not this time
    } finally { close(pk); }
  }

  // Waits (a few seconds at most) until the size and the time of the file stop changing.
  _settled(file) {
    let last = null;
    for (let i = 0; i < 40; i++) {
      let st;
      try { st = fs.statSync(file); } catch (err) { return false; }
      if (last && last.size === st.size && last.mtimeMs === st.mtimeMs) return true;
      last = st;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    return false;
  }

  // The open neighborhood, when it is still the one on disk; reopened through the Sim it was opened with when
  // the game has saved it meanwhile. null when none is open in this language.
  _currentHood(lang) {
    const h = this.hood;
    if (!h || h.lang !== lang) return null;
    let same = false;
    try { same = fs.statSync(h.file).mtimeMs === h.savedAt.getTime(); } catch (err) { /* gone: open it again */ }
    return same ? h : this.open(h.sample.neighborId, h.sample.guid, lang);
  }

  // The saved neighborhood of the lot, opened through one of its Sims: their GUID tells the neighborhoods apart,
  // which the neighbor id alone does not (two neighborhoods can both have a Sim number 392).
  // pairs: [{ neighborId, guid }]. null when none of them is in a saved neighborhood.
  openCurrent(pairs, lang) {
    const open = this._currentHood(lang);
    if (open) return open;
    for (const p of pairs || []) {
      try { return this.open(p.neighborId, p.guid, lang); } catch (err) { /* this Sim is in no saved neighborhood */ }
    }
    return null;
  }

  // One memory in the wanted language. `who` names the other Sim; only phrases with $Subject use it.
  _format(type, lang, female, who) {
    const texts = pickTexts(type.male, type.female, lang, female);
    const main = texts.main[0] || '';
    const en = type.male[LANG_EN] || [];
    const fill = (s, i) => (s || [])[i] ? s[i].replace(/\$Subject/g, who || '') : '';
    return {
      type: type.name,
      name: fill(texts.main, 0),
      nameEn: fill(en, 0),
      text: fill(texts.main, 1),
      textEn: en[1] || '',
      hasSubject: /\$Subject/.test(main) || /\$Subject/.test(en[0] || ''),
    };
  }

  // The memories of one Sim, oldest first, as of the last save of the neighborhood.
  // lang: 'ru' for the game's Russian texts (English where there are none), anything else for English.
  // female: the texts written for a female owner where the game has them (the Russian texts differ by the owner's sex).
  ofSim(nid, simGuid, lang, female) {
    const hood = this.open(nid, simGuid, lang);
    const guid = hood.byNid.get(nid);
    const owner = hood.sims.get(guid) || null;
    const sim = { neighborId: nid, guid: hex8(guid), first: owner ? owner.first : '', last: owner ? owner.last : '' };
    const memories = [];
    for (const it of hood.items) {
      const f = it.fields;
      const isOwner = f.length >= 13 ? f[12] === nid : it.ownerGuid === guid;
      if (!isOwner) continue;
      const subjectNid = f[4];
      const subject = subjectNid === nid ? owner : hood.sims.get(hood.byNid.get(subjectNid)) || null;
      const who = fullName(subject) || `Sim #${subjectNid}`;
      const m = this._format(it.type, lang, female, who);
      memories.push({
        type: m.type,
        name: m.name,
        nameEn: m.nameEn,
        text: m.text,
        textEn: m.textEn,
        negative: Boolean(f[0] & 4),
        date: f[1] ? `${f[1]}-${String(f[2]).padStart(2, '0')}-${String(f[3]).padStart(2, '0')}` : null,
        ...(m.hasSubject && subjectNid !== nid ? { subject: { neighborId: subjectNid, name: who } } : {}),
        values: f.slice(7, 12),
      });
    }
    return { source: 'saved', neighborhood: hood.name, savedAt: hood.savedAt, sim, count: memories.length, memories };
  }

  // A saved neighborhood that can name the Sims of the live list: the one that is open for this language
  // (the neighborhood of the lot, opened through the GUID of one of its Sims), the Sim's own when it is in
  // one, else one that holds the id. null when none can be opened.
  _hoodFor(nid, simGuid, lang) {
    const open = this._currentHood(lang);
    if (open && (!simGuid || open.byNid.get(nid) === simGuid)) return open;
    try { return this.open(nid, simGuid, lang); } catch (err) { /* the Sim is in no saved neighborhood (yet) */ }
    if (open) return open;		// a Sim born since the last save: the others of the lot have opened the right neighborhood
    try { return this.open(nid, undefined, lang); } catch (err) { /* the id is in none either */ }
    return null;
  }

  // The memories of one Sim as the running game holds them right now.
  // `lists` is what read_wants.exe --memories found behind the Sim's neighbor id; the one whose every record
  // has a known memory type is the Sim's list. Returns null when the game holds no list for the Sim
  // (a Sim who is not on the lot or visiting is not loaded), so that the caller can fall back to the save.
  // `known` names Sims of the lot that no saved neighborhood knows yet (born since the last save):
  // [{ neighborId, guid, name }].
  ofSimLive(nid, simGuid, lang, female, lists, known = []) {
    const types = this._loadTypes();
    const good = (Array.isArray(lists) ? lists : []).filter(l => Array.isArray(l.records) && l.records.length > 0 && l.records.every(r => Array.isArray(r) && r.length >= 7 && types.has(r[0]) && r[2] < 0x100));
    if (!good.length) return null;
    const hood = this._hoodFor(nid, simGuid, lang);
    const guid = (simGuid || (hood && hood.byNid.get(nid)) || 0) >>> 0;
    const savedSim = (hood && hood.sims.get(guid)) || null;
    const lotSim = known.find(k => (k.guid >>> 0) === guid);
    const sim = { neighborId: nid, guid: hex8(guid), first: savedSim ? savedSim.first : (lotSim ? String(lotSim.name || '').split(' ')[0] : ''), last: savedSim ? savedSim.last : '' };
    const memories = [];
    let internal = 0;
    for (const r of good[0].records) {
      const type = types.get(r[0]);
      if (r[1] === NULL_SUBJECT) { internal++; continue; }
      const self = r[1] === guid;
      const subjectSim = !self && hood ? hood.sims.get(r[1]) : null;
      const lotSubject = !self && !subjectSim ? known.find(k => (k.guid >>> 0) === r[1]) : null;
      const who = fullName(subjectSim) || (lotSubject ? String(lotSubject.name || '') : '') || (self ? fullName(savedSim) : `unknown (${hex8(r[1])})`);
      const m = this._format(type, lang, female, who);
      memories.push({
        type: m.type,
        name: m.name,
        nameEn: m.nameEn,
        text: m.text,
        textEn: m.textEn,
        negative: Boolean(r[2] & 4),
        date: null,
        ...(m.hasSubject && !self ? { subject: { guid: hex8(r[1]), neighborId: subjectSim ? hood.byGuid.get(r[1]) : (lotSubject ? lotSubject.neighborId : undefined), name: who, ...(!subjectSim && !lotSubject ? { unknown: true } : {}) } } : {}),
        values: r.slice(3, 7).map(toInt32),
      });
    }
    return { source: 'live', neighborhood: hood ? hood.name : null, savedAt: hood ? hood.savedAt : null, sim, count: memories.length, internal, memories };
  }
}

const toInt32 = v => { v = Number(v) >>> 0; return v >= 0x80000000 ? v - 0x100000000 : v; };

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

module.exports = { Memories, parseMemories, LANG_EN, LANG_RU, NULL_SUBJECT };
