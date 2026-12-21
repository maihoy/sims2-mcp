// Sims 2 Wants & Fears dictionary (XWNT + localized Text/Wants.package STR#),
// SWAF (0xCD95548E) saved parser, and LIVE read-only memory reader (tools/read_wants.exe).
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { readPackage, getBody, close, hex8 } = require('../tools/dbpf');

const SWAF_TYPE = 0xCD95548E;
const STR_TYPE = 0x53545223;
const OBJD_TYPE = 0x4F424A44;
const CTSS_TYPE = 0x43545353;
const LANG_EN = 1;
const LANG_RU = 13;

const SKILL_NAMES_RU = {
  0: 'любой навык',
  9: 'Уборка',
  10: 'Кулинария',
  11: 'Обаяние',
  12: 'Механика',
  15: 'Творчество',
  17: 'Тело',
  18: 'Логика',
};

const SKILL_NAMES_EN = {
  0: 'Any Skill',
  9: 'Cleaning',
  10: 'Cooking',
  11: 'Charisma',
  12: 'Mechanical',
  15: 'Creativity',
  17: 'Body',
  18: 'Logic',
};

const BADGE_NAMES_RU = {
  0x1215A8C1: 'Садоводство',
  0x12297157: 'Рыболовство',
  0xD05FDB91: 'Изготовление игрушек',
  0x105FDC52: 'Кладовщик',
  0x305FDC9F: 'Охрана',
  0xB05FDC1B: 'Продавец',
  0x505FDBC6: 'Робототехника',
  0x905FDBB5: 'Флористика',
  0x705FDC8F: 'Стилист',
  0x505FDC28: 'Кассир',
  0xF3D9B8DA: 'Гончарное дело',
  0xD3DB2A27: 'Шитьё',
};

function packRank(pkgPath) {
  const tag = path.basename(path.dirname(path.dirname(path.dirname(path.dirname(pkgPath)))));
  const ep = /^EP(\d+)$/i.exec(tag);
  if (ep) return 100 + Number(ep[1]);
  const sp = /^SP(\d+)$/i.exec(tag);
  if (sp) return 50 + Number(sp[1]);
  return 0;
}

function parseStrListUtf8(buf) {
  const out = {};
  if (!buf || buf.length < 68) return out;
  let off = 64;
  off += 2; // format
  const cnt = buf.readUInt16LE(off);
  off += 2;
  for (let i = 0; i < cnt && off < buf.length; i++) {
    const lang = buf[off++];
    const e1 = buf.indexOf(0, off);
    if (e1 < 0) break;
    const s = buf.slice(off, e1).toString('utf8');
    off = e1 + 1;
    const e2 = buf.indexOf(0, off);
    if (e2 < 0) break;
    off = e2 + 1;
    if (lang === LANG_EN || lang === LANG_RU) {
      if (!out[lang]) out[lang] = [];
      out[lang].push(s);
    }
  }
  return out;
}

class WantsCatalog {
  constructor(gameRoot) {
    this.gameRoot = gameRoot;
    this.dict = null; // guidUint32 -> { guid, guidHex, name, folder, objectType, stringSet }
    this.strings = null; // strInst -> { en, ru }
    this.guidNames = null; // objGuidUint32 -> { en, ru, raw }
  }

  _listResPackages(subDir, fileName) {
    if (!this.gameRoot || !fs.existsSync(this.gameRoot)) return [];
    const files = [];
    for (const entry of fs.readdirSync(this.gameRoot)) {
      const p = path.join(this.gameRoot, entry, 'TSData', 'Res', subDir, fileName);
      if (fs.existsSync(p)) files.push(p);
    }
    files.sort((a, b) => packRank(a) - packRank(b));
    return files;
  }

  _load() {
    if (this.dict) return this.dict;
    this.dict = new Map();
    const reText = /key="nodeText"[^>]*>([^<]+)</;
    const reFolder = /key="folder"[^>]*>([^<]+)</;
    const reObjType = /key="objectType"[^>]*>([^<]+)</;
    const reStrSet = /key="stringSet"[^>]*>([^<]+)</;

    for (const f of this._listResPackages('Wants', 'Wants.package')) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        for (const r of pk.res) {
          if (r.type === 0xE86B1EEF) continue;
          let buf;
          try { buf = getBody(pk, r).data; } catch { continue; }
          if (buf.length < 32 || buf[0] !== 0x3C) continue;
          const s = buf.toString('utf8');
          const m = reText.exec(s);
          if (!m) continue;
          const guid = r.inst >>> 0;
          const mf = reFolder.exec(s);
          const mo = reObjType.exec(s);
          const ms = reStrSet.exec(s);
          let stringSet = null;
          if (ms) {
            const raw = ms[1].trim();
            const n = /^0x/i.test(raw) ? parseInt(raw, 16) : Number(raw);
            if (Number.isFinite(n) && n > 0) stringSet = n >>> 0;
          }
          this.dict.set(guid, {
            guid,
            guidHex: hex8(guid),
            name: m[1].trim(),
            folder: mf ? mf[1].trim() : null,
            objectType: mo ? mo[1].trim() : null,
            stringSet,
          });
        }
      } finally {
        close(pk);
      }
    }
    return this.dict;
  }

  _loadStrings() {
    if (this.strings) return this.strings;
    this.strings = new Map();
    for (const f of this._listResPackages('Text', 'Wants.package')) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        for (const r of pk.res) {
          if (r.type !== STR_TYPE) continue;
          let buf;
          try { buf = getBody(pk, r).data; } catch { continue; }
          const parsed = parseStrListUtf8(buf);
          const en = parsed[LANG_EN] && parsed[LANG_EN][0] ? parsed[LANG_EN][0].trim() : null;
          const ru = parsed[LANG_RU] && parsed[LANG_RU][0] ? parsed[LANG_RU][0].trim() : null;
          if (!en && !ru) continue;
          const prev = this.strings.get(r.inst >>> 0) || {};
          this.strings.set(r.inst >>> 0, {
            en: en || prev.en || null,
            ru: ru || prev.ru || null,
          });
        }
      } finally {
        close(pk);
      }
    }
    return this.strings;
  }

  lookupString(strInst) {
    if (!strInst) return null;
    return this._loadStrings().get(strInst >>> 0) || null;
  }

  lookupObjectGuid(guid) {
    const g = guid >>> 0;
    if (!g) return null;
    if (!this.guidNames) this.guidNames = new Map();
    if (this.guidNames.has(g)) return this.guidNames.get(g);

    if (BADGE_NAMES_RU[g]) {
      const val = { ru: BADGE_NAMES_RU[g], en: BADGE_NAMES_RU[g], isBadge: true };
      this.guidNames.set(g, val);
      return val;
    }

    // Search newest EP first for OBJD + its CTSS localized name
    const files = this._listResPackages('Objects', 'objects.package').reverse();
    for (const f of files) {
      let pk;
      try { pk = readPackage(f); } catch { continue; }
      try {
        for (const r of pk.res) {
          if (r.type !== OBJD_TYPE) continue;
          let d;
          try { d = getBody(pk, r).data; } catch { continue; }
          if (d.length < 0x70 || (d.readUInt32LE(0x5C) >>> 0) !== g) continue;
          const rawName = d.slice(0, 64).toString('latin1').replace(/\0.*/, '').trim();
          const ctssInst = d.readUInt16LE(0x66);
          let en = rawName;
          let ru = rawName;
          const ctss = pk.res.find(x => x.type === CTSS_TYPE && x.group === r.group && x.inst === ctssInst)
            || pk.res.find(x => x.type === CTSS_TYPE && x.group === r.group);
          if (ctss) {
            try {
              const loc = parseStrListUtf8(getBody(pk, ctss).data);
              if (loc[LANG_EN] && loc[LANG_EN][0]) en = loc[LANG_EN][0].trim();
              if (loc[LANG_RU] && loc[LANG_RU][0]) ru = loc[LANG_RU][0].trim();
            } catch { /* ignore */ }
          }
          const val = { en, ru, raw: rawName };
          this.guidNames.set(g, val);
          return val;
        }
      } finally {
        close(pk);
      }
    }
    this.guidNames.set(g, null);
    return null;
  }

  lookup(guid) {
    return this._load().get(guid >>> 0) || null;
  }

  getAll() {
    return this._load();
  }
}

function resolvePlaceholders(template, lang, otype, oval, prop, simNames, catalog) {
  let text = template || '';
  const isRu = lang === 'ru';

  if (otype === 4) {
    const sk = (isRu ? SKILL_NAMES_RU[oval] : SKILL_NAMES_EN[oval]) || `Skill #${oval}`;
    text = text.replace(/\$skill/gi, sk);
  }
  if (otype === 3 && oval > 0 && catalog) {
    const catStr = catalog.lookupString(oval);
    const label = catStr ? ((isRu ? catStr.ru : catStr.en) || catStr.en || `#${oval}`) : `#${oval}`;
    text = text.replace(/\$objecttype|\$category/gi, label);
  }
  if (otype === 2 && oval > 0 && catalog) {
    const objInfo = catalog.lookupObjectGuid(oval);
    const label = objInfo ? ((isRu ? objInfo.ru : objInfo.en) || objInfo.raw) : hex8(oval);
    text = text.replace(/\$object/gi, label);
  }
  if (otype === 6 && oval > 0 && catalog) {
    const badgeInfo = catalog.lookupObjectGuid(oval);
    const label = badgeInfo ? ((isRu ? badgeInfo.ru : badgeInfo.en) || badgeInfo.raw) : hex8(oval);
    if (/\$badge|\$object/i.test(text)) {
      text = text.replace(/\$badge|\$object/gi, label);
    } else {
      text = `${text} — ${label}`;
    }
  }
  if (prop > 0) {
    text = text.replace(/\$level|\$value|\$int/gi, String(prop));
  }
  if (otype === 1 && oval > 0) {
    const who = (simNames && simNames[oval]) || `Sim #${oval}`;
    if (/\$neighbor|\$sim/i.test(text)) {
      text = text.replace(/\$neighbor|\$sim/gi, who);
    } else {
      text = `${text} (${who})`;
    }
  }
  if (otype === 5 && /\$jobtitle/i.test(text)) {
    // Fallback to readable XWNT nodeText (e.g. "Become a Supervillian") when Russian string uses $JobTitle
    return null;
  }
  // Clean leftover generic placeholders if oval == 0 (e.g. "Any Sim")
  text = text.replace(/\$neighbor|\$sim/gi, isRu ? 'персонажем' : 'a Sim');
  text = text.replace(/\$skill/gi, isRu ? 'любой навык' : 'Any Skill');
  return text.replace(/\s+/g, ' ').trim();
}

function parseSwafEntry(d, off, catalog) {
  if (off + 20 > d.length) return null;
  const ver = d.readUInt32LE(off); off += 4;
  const simId = d.readUInt16LE(off); off += 2;
  const guid = d.readUInt32LE(off); off += 4;
  const otype = d.readUInt8(off); off += 1;
  let objectValue = 0;
  if (otype === 1 || otype === 4) {
    objectValue = d.readUInt16LE(off); off += 2;
  } else if (otype === 2 || otype === 3 || otype === 5 || otype >= 6) {
    objectValue = d.readUInt32LE(off); off += 4;
  }
  const property = d.readUInt16LE(off); off += 2;
  const counter = d.readUInt32LE(off); off += 4;
  const score = d.readInt32LE(off); off += 4;
  const influence = d.readInt32LE(off); off += 4;
  const flags = d.readUInt8(off); off += 1;
  const meta = catalog ? catalog.lookup(guid) : null;
  const strEntry = meta && meta.stringSet ? catalog.lookupString(meta.stringSet) : null;
  return {
    next: off,
    ver,
    simId,
    guid,
    guidHex: hex8(guid),
    name: resolvePlaceholders((strEntry && strEntry.ru) || (meta && meta.name) || hex8(guid), 'ru', otype, objectValue, property, null, catalog),
    nameEn: resolvePlaceholders((strEntry && strEntry.en) || (meta && meta.name) || hex8(guid), 'en', otype, objectValue, property, null, catalog),
    folder: meta ? meta.folder : null,
    objectType: otype,
    objectValue,
    property,
    counter,
    score,
    influence,
    locked: Boolean(flags & 0x01),
    flags,
  };
}

function readSwafFromPackage(pkgPath, neighborIds, catalog) {
  const pk = readPackage(pkgPath);
  const out = {};
  try {
    const wanted = neighborIds ? new Set(neighborIds.map(Number)) : null;
    for (const r of pk.res) {
      if (r.type !== SWAF_TYPE) continue;
      if (wanted && !wanted.has(r.inst)) continue;
      const d = getBody(pk, r).data;
      let off = 0;
      const version = d.readUInt32LE(off); off += 4;
      const ltw = [];
      if (version >= 5) {
        const ltwCount = d.readUInt32LE(off); off += 4;
        for (let i = 0; i < ltwCount; i++) {
          const e = parseSwafEntry(d, off, catalog);
          if (!e) break;
          off = e.next;
          ltw.push(e);
        }
      }
      const maxWants = d.readUInt32LE(off); off += 4;
      const wCount = d.readUInt32LE(off); off += 4;
      const wants = [];
      for (let i = 0; i < wCount; i++) {
        const e = parseSwafEntry(d, off, catalog);
        if (!e) break;
        off = e.next;
        wants.push(e);
      }
      const maxFears = d.readUInt32LE(off); off += 4;
      const fCount = d.readUInt32LE(off); off += 4;
      const fears = [];
      for (let i = 0; i < fCount; i++) {
        const e = parseSwafEntry(d, off, catalog);
        if (!e) break;
        off = e.next;
        fears.push(e);
      }
      out[r.inst] = { neighborId: r.inst, version, maxWants, maxFears, lifetimeWants: ltw, wants, fears };
    }
  } finally {
    close(pk);
  }
  return out;
}

// Runs the read-only reader with the given arguments and returns its JSON, or { ok: false, error }.
function runReader(args, timeout = 8000) {
  const exePath = path.join(__dirname, '..', 'tools', 'read_wants.exe');
  if (!fs.existsSync(exePath)) {
    return { ok: false, error: `read_wants.exe not found at ${exePath}. Build it once: tools\\build-read-wants.cmd (needs only the C# compiler that ships with Windows).` };
  }
  let stdout;
  try {
    stdout = execFileSync(exePath, args, { encoding: 'utf8', timeout });
  } catch (err) {
    // The reader answers with a JSON line and a non-zero exit code when the game is not running or the
    // simulator cannot be found; that line says why and is worth more than the bare "command failed".
    const out = err && typeof err.stdout === 'string' ? err.stdout.trim() : '';
    if (out) {
      try {
        const said = JSON.parse(out);
        if (said && said.ok === false && said.error) return { ok: false, error: `read_wants.exe: ${said.error}` };
      } catch (parseErr) { /* not JSON: fall through */ }
    }
    return { ok: false, error: `read_wants.exe failed: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch (err) {
    return { ok: false, error: `Invalid JSON from read_wants.exe: ${err.message}` };
  }
  return parsed;
}

// The live memory lists of Sims: one pass over the game's memory for all of them at once.
// { ok: true, sims: [{ neighborId, lists: [{ address, records: [[type GUID, subject GUID, flags, v1..v4], ...] }], emptyCandidates }] }
function readLiveMemories(neighborIds) {
  const ids = (Array.isArray(neighborIds) ? neighborIds : [neighborIds]).map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 0xFFFF);
  if (!ids.length) return { ok: false, error: 'No valid neighbor id to look for.' };
  return runReader(['--memories', ids.join(',')], 30000);
}

function readLiveWants(neighborIds, catalog, simNames = {}) {
  const arg = Array.isArray(neighborIds) && neighborIds.length > 0 ? neighborIds.join(',') : '';
  const parsed = arg ? runReader([arg]) : runReader([]);
  if (!parsed.ok) return parsed;

  const bySim = {};
  const seen = new Set();
  for (const e of parsed.entries || []) {
    const meta = catalog ? catalog.lookup(e.guid) : null;
    const strEntry = meta && meta.stringSet ? catalog.lookupString(meta.stringSet) : null;
    const isLtw = e.kind === 'ltw' || Boolean(e.isLtw) || (meta && meta.folder === 'EP1Lifetime');
    const kind = e.kind || (isLtw ? 'ltw' : (e.score > 0 ? 'want' : 'fear'));
    const dedupKey = `${e.sim}:${kind}:${e.guid}:${e.otype}:${e.oval}:${e.prop}:${e.score}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (!bySim[e.sim]) {
      bySim[e.sim] = {
        neighborId: e.sim,
        name: simNames[e.sim] || `Neighbor #${e.sim}`,
        lifetimeWants: [],
        wants: [],
        fears: [],
      };
    }

    const ruTpl = (strEntry && strEntry.ru) || (meta && meta.name) || hex8(e.guid);
    const enTpl = (strEntry && strEntry.en) || (meta && meta.name) || hex8(e.guid);
    const ruResolved = resolvePlaceholders(ruTpl, 'ru', e.otype, e.oval, e.prop, simNames, catalog);
    const enResolved = resolvePlaceholders(enTpl, 'en', e.otype, e.oval, e.prop, simNames, catalog);
    const fallbackNode = meta && meta.name ? meta.name : hex8(e.guid);
    const item = {
      guidHex: hex8(e.guid),
      name: ruResolved || fallbackNode,
      nameEn: enResolved || fallbackNode,
      score: e.score,
      influence: e.infl,
      locked: Boolean(e.flags & 0x01),
      ...(e.otype ? { objectType: e.otype, objectValue: e.oval } : {}),
      ...(e.prop ? { property: e.prop } : {}),
    };
    if (kind === 'ltw') bySim[e.sim].lifetimeWants.push(item);
    else if (kind === 'want') bySim[e.sim].wants.push(item);
    else bySim[e.sim].fears.push(item);
  }
  return {
    ok: true,
    pid: parsed.pid,
    exeBase: parsed.exeBase,
    sims: Object.values(bySim),
  };
}

module.exports = { WantsCatalog, readSwafFromPackage, parseSwafEntry, readLiveWants, readLiveMemories, runReader };
