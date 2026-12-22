// Async client for the file-based Sims 2 TS2-Extender bridge (<userDir>/llm_bridge).
// Uses non-blocking polling and serialized command queues so the MCP server stays responsive.
'use strict';

const fs = require('fs');
const path = require('path');

const MOTIVE_MAP = {
  mood: 3,
  moodmem: 4,
  energy: 5,
  comfort: 6,
  hunger: 7,
  hygiene: 8,
  bladder: 9,
  sleep: 11,
  environment: 13,
  social: 14,
  fun: 15,
};

// What the game answers when it did not queue a pushed interaction (primitive result of the controller's Push
// Interaction). Code 2 is the game's "no" to this Sim on this object; which of the causes it was, the answer
// does not say (on 2026-12-21 a co-player read "wrong age" in it and gave up on cribs and fridges).
const PUSH_REFUSAL_REASONS = {
  '1': 'priority too low (current interaction has higher priority)',
  '2': 'the game refused this interaction for this Sim on this object. The usual causes: the Sim\'s stage of life is not among the line\'s "ages" (get_object_actions), its test function said no (the object is in use or not ready), or the line is a hidden, menu-internal one whose parent is pushed instead, usually with p0 = the chosen Sim (crib: 0 Put To Bed, fridge: 10 Baby Bottle)',
  '3': 'Sim interaction queue is full',
  '4': 'Sim sub-queue is full',
  '6': 'not allowed right now',
};

// The value of "Person Age" for each stage of life: the global table "Person Ages" (0x0110) of the game, with
// which the game's own functions "Age - Am I a Baby?" ... "Age - Am I an Elder?" compare it (read from the
// game's packages on 2026-12-21). It is a code, not a number of days; a young adult carries the adult's code.
const LIFE_STAGES = { 1: 'baby', 2: 'toddler', 3: 'child', 16: 'teen', 19: 'adult', 51: 'elder' };

// The zodiac sign of a Sim. PersonData "zodiac" (index 70 in the game's own table of names) holds the game's
// code for it: one of the values of the game's table "Zodiac Sign" (1 to 13), and the game's text lists name
// the signs in this order (Base\TSData\Res\Text\CAS.package, STR# 0x8A; UIText.package, STR# 0xA4 - read on
// 2026-12-21): 1 Aries, 2 Taurus, ... 12 Pisces. The 13 is in the table and names no sign of the list.
// SimPe's enum ZodiacSignes (MetaData.cs) numbers them the same way.
const ZODIAC_SIGNS = ['Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo', 'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// state.txt is rewritten every 3 seconds while a lot is loaded; older than this means the game is not reporting.
const LIVE_WINDOW_MS = 15000;
// No command is waited for longer than 25 seconds, so a command file at least this old has nobody waiting.
const STALE_COMMAND_MS = 30000;

// Every command is written as "@<seconds>|<command>": the bridge scripts in the game throw away a command older
// than their limit (15 s in the per-frame callback, 30 s in the game thread, which only polls while the game runs
// unpaused). So a command whose server was killed while it waited for the answer can never run hours later,
// possibly on another lot where the same ids mean other objects. A command without a stamp (written by hand, or
// by an older tool) is run as before.
function stampCommand(text) {
  return `@${Math.floor(Date.now() / 1000)}|${text}`;
}

// the text of a command file -> the command and the moment it was written (null without a stamp)
function unstampCommand(text) {
  const s = String(text === undefined || text === null ? '' : text).trim();
  const m = /^@(\d+)\|([\s\S]*)$/.exec(s);
  return m ? { writtenAt: new Date(Number(m[1]) * 1000), text: m[2] } : { writtenAt: null, text: s };
}

// The answer of a bridge script ("command: ...\nresult: ...") -> what the tools get. A refusal is an error, never
// an "ok" with a text that merely says REFUSED.
function interpretAnswer(clean) {
  const refusedMatch = /refused \(primitive result (\d+)\)/.exec(clean);
  if (refusedMatch) {
    const code = refusedMatch[1];
    return {
      ok: false,
      refused: true,
      primitiveResult: Number(code),
      reason: PUSH_REFUSAL_REASONS[code] || `unknown primitive result ${code}`,
      raw: clean,
    };
  }
  const staleMatch = /^result: REFUSED: the command is (-?\d+) s old/m.exec(clean);
  if (staleMatch) {
    return {
      ok: false,
      refused: true,
      stale: true,
      error: `Refused by the game: the command was ${staleMatch[1]} s old when the game read it (older than the bridge's limit), so it was not run. Nothing is left in the folder.`,
      raw: clean,
    };
  }
  const bridgeRefusal = /^result: (REFUSED: .*)$/m.exec(clean);
  if (bridgeRefusal) return { ok: false, refused: true, error: `Refused by the bridge in the game: ${bridgeRefusal[1]}`, raw: clean };
  return { ok: true, raw: clean };
}

function parseNum(s) {
  if (s === undefined || s === null || s === '?' || s === 'nil') return null;
  const n = Number(String(s).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function round2(n) {
  return n === null ? null : Math.round(n * 100) / 100;
}

// The queue line of state.txt is "<n> [<index>@<object>:<name> ...]": first the interaction that runs, then the
// n that wait behind it; n = 0 and "?@?:?" means nothing runs and nothing waits.
function queueLength(queueText) {
  const m = /^(\d+)\s*\[/.exec(String(queueText || '').trim());
  return m ? Number(m[1]) : null;
}
function somethingRunning(currentText) {
  const c = String(currentText || '').trim();
  return c !== '' && !/^\?@\?:\?/.test(c);
}

function parseLoc(locStr) {
  if (!locStr || locStr.startsWith('?')) return null;
  const parts = locStr.split(',');
  // Handle both clean dot-formatted "x,y,level,nil,nil" and legacy ru-RU comma-decimal strings gracefully
  if (parts.length === 5) {
    return {
      x: round2(parseNum(parts[0])),
      y: round2(parseNum(parts[1])),
      level: parseNum(parts[2]),
    };
  }
  return { raw: locStr };
}

const HOBBY_NAMES = {
  204: 'Cuisine',
  205: 'Arts and Crafts',
  206: 'Films and Literature',
  207: 'Sports',
  208: 'Games',
  209: 'Nature',
  210: 'Tinkering',
  211: 'Fitness',
  212: 'Science',
  213: 'Music and Dance',
};

// The aspiration of a Sim is a flag of its person data 0x2E: read in play on 2026-12-22 by changing it with the game's own
// "Aspiration - Cheat" and reading the wants it rolled (a teen and an adult): 1 pleasure, 2 romance, 4 fortune, 8 family,
// 16 popularity, 32 knowledge; 64 is "grow up" (children, and what pets carry). 128 / 256 belong to the later packs.
const ASPIRATION_NAMES = {
  1: 'Pleasure',
  2: 'Romance',
  4: 'Fortune',
  8: 'Family',
  16: 'Popularity',
  32: 'Knowledge',
  64: 'Grow Up',
  128: 'Pleasure (128)',
  256: 'Grilled Cheese',
};

function decodeAspirationLevel(score) {
  if (score === null) return null;
  if (score >= 75) return 'platinum';
  if (score >= 25) return 'gold';
  if (score >= 0) return 'green';
  return 'red';
}

function parseHealthItem(raw) {
  const m = /^(\d+):(.*?)\(([^)]*)\)$/.exec(raw);
  if (!m) return { raw };
  const item = { id: Number(m[1]), name: m[2] };
  for (const part of m[3].split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = parseNum(part.slice(eq + 1).trim());
    if (k === 'food') item.foodUnits = v;
    else if (k === 'repair') item.repairLevel = v;
    else item[k] = v;
  }
  return item;
}

class BridgeClient {
  constructor(bridgeDir) {
    this.dir = bridgeDir;
    this._cmdLock = Promise.resolve();
    this._gcmdLock = Promise.resolve();
    this.discarded = [];          // stale commands that were thrown away instead of being left for the game
    this._pending = new Map();    // command file -> the command written last, to take it back if unanswered
    this.threadAnswers = 0;       // answers of the game thread read since this client was made
    this.lastThreadAnswerAt = 0;  // and when the last one was read (ms): the thread of the controller ran then
  }

  _file(name) {
    return path.join(this.dir, name);
  }

  _exists(name) {
    return fs.existsSync(this._file(name));
  }

  _read(name) {
    const p = this._file(name);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  }

  _write(name, text) {
    fs.writeFileSync(this._file(name), text, 'utf8');
  }

  _mtime(name) {
    const p = this._file(name);
    return fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0;
  }

  _ageMs(name) {
    return Date.now() - this._mtime(name);
  }

  _serialize(lockName, fn) {
    const next = this[lockName].then(fn, fn);
    this[lockName] = next.catch(() => {});
    return next;
  }

  getState() {
    const text = this._read('state.txt');
    if (text === null) {
      return {
        gameRunning: false,
        error: `state.txt not found in ${this.dir} — is Sims 2 running on a lot with TS2 Extender?`,
      };
    }
    const ageSeconds = Math.max(0, Math.round((Date.now() - this._mtime('state.txt')) / 100) / 10);
    const st = {
      gameRunning: ageSeconds < 15,
      stateAgeSeconds: ageSeconds,
      clock: null,
      family: null,
      lotHealth: {},
      sims: [],
      relationships: [],
    };

    for (const line of text.split(/\r?\n/)) {
      let m;
      if ((m = /^clock: (\S+):(\S+):(\S+)\s+day (\S+)\s+speed (\S+)\s+paused (\S+)\s+free will (\S+)/.exec(line))) {
        st.clock = {
          time: `${String(m[1]).padStart(2, '0')}:${String(m[2]).padStart(2, '0')}:${String(m[3]).padStart(2, '0')}`,
          hour: parseNum(m[1]),
          minute: parseNum(m[2]),
          dayOfWeek: parseNum(m[4]),
          speed: parseNum(m[5]),
          paused: parseNum(m[6]) !== 0,
          freeWill: parseNum(m[7]) !== 0,
        };
        continue;
      }
      if ((m = /^family: (\S+) (.*?)\s+funds (\S+)\s+house (\S+)\s+zoning (\S+)\s+selected (\S+)/.exec(line))) {
        st.family = {
          id: parseNum(m[1]),
          name: m[2],
          funds: parseNum(m[3]),
          houseId: parseNum(m[4]),
          zoning: parseNum(m[5]),
          selectedSimId: parseNum(m[6]),
        };
        continue;
      }
      if ((m = /^SIM (\d+) \| (.*)$/.exec(line))) {
        const kv = {};
        for (const part of m[2].split(' | ')) {
          const idx = part.lastIndexOf('=');
          if (idx > 0) kv[part.slice(0, idx)] = part.slice(idx + 1);
        }
        const activeFamilyId = st.family ? st.family.id : null;
        const familyId = parseNum(kv['family number']);
        const personType = parseNum(kv['Person Type']);
        const unselectable = parseNum(kv['Unselectable Sim']) === 1;
        const npcType = parseNum(kv['NPC Type']);
        const motivesStatic = parseNum(kv['Motives Static?']) === 1;
        const simName = kv['fullname'] || '';
        const isHouseholdMember = activeFamilyId !== null && activeFamilyId > 0 && familyId === activeFamilyId;
        const isTechnicalNpc = (personType !== null && personType !== 0) || (npcType !== null && npcType !== 0) || motivesStatic || simName.startsWith('*');
        const controllable = isHouseholdMember && !unselectable && !isTechnicalNpc;
        const role = isTechnicalNpc
          ? 'npc'
          : isHouseholdMember
            ? (unselectable ? 'household_unselectable' : 'household')
            : 'visitor';
        const sim = {
          id: Number(m[1]),
          neighborId: parseNum(kv['neighbor id']),
          name: simName,
          role,
          controllable,
          familyId,
          personType,
          unselectable,
          npcType,
          age: parseNum(kv['Person Age']),
          // "Person Age" is the code of the stage of life (LIFE_STAGES), not a number of days
          lifeStage: LIFE_STAGES[parseNum(kv['Person Age'])] || null,
          ageDaysLeft: parseNum(kv['Age Days Left']),
          // the game's code for the zodiac sign (1 Aries ... 12 Pisces, see ZODIAC_SIGNS) and its name
          zodiac: parseNum(kv['zodiac']),
          zodiacSign: ZODIAC_SIGNS[parseNum(kv['zodiac']) - 1] || null,
          gender: parseNum(kv['Gender(0=male/1=female)']) === 1 ? 'female' : 'male',
          species: parseNum(kv['Species']),
          aspirationMask: parseNum(kv['Aspiration']),
          aspiration: {
            mask: parseNum(kv['Aspiration']),
            score: parseNum(kv['Aspiration Score']),
            level: decodeAspirationLevel(parseNum(kv['Aspiration Score'])),
            rewardPoints: parseNum(kv['Aspiration Score Raw (/10)']) !== null ? parseNum(kv['Aspiration Score Raw (/10)']) * 10 : null,
            longTerm: parseNum(kv['Long Term Aspiration']),
          },
          schoolGrade: parseNum(kv['School Grade']),
          influenceScore: parseNum(kv['kEP1 - Influence Score']),
          priority: parseNum(kv['Priority']),
          location: parseLoc(kv['loc']),
          currentInteraction: kv['current'] || '',
          queue: kv['queue'] || '',
          // how many interactions wait behind the running one, and whether the Sim has nothing to do at all
          queueLength: queueLength(kv['queue']),
          idle: queueLength(kv['queue']) === 0 && !somethingRunning(kv['current']),
          motives: {
            Energy: round2(parseNum(kv['Energy'])),
            Comfort: round2(parseNum(kv['Comfort'])),
            Hunger: round2(parseNum(kv['Hunger'])),
            Hygiene: round2(parseNum(kv['Hygiene'])),
            Bladder: round2(parseNum(kv['Bladder'])),
            Environment: round2(parseNum(kv['Environment'])),
            Social: round2(parseNum(kv['Social'])),
            Fun: round2(parseNum(kv['Fun'])),
            Mood: round2(parseNum(kv['Mood'])),
            Sleep: round2(parseNum(kv['Sleep'])),
          },
          skills: {
            Cooking: parseNum(kv['Cooking Skill']),
            Mechanical: parseNum(kv['Mechanical Skill']),
            Charisma: parseNum(kv['Charisma Skill']),
            Body: parseNum(kv['Body Skill']),
            Logic: parseNum(kv['Logic Skill']),
            Creativity: parseNum(kv['Creativity Skill']),
            Cleaning: parseNum(kv['Cleaning Skill']),
          },
          personality: {
            Neat: parseNum(kv['Personality Neat']),
            Outgoing: parseNum(kv['Personality Outgoing']),
            Active: parseNum(kv['Personality Active']),
            Playful: parseNum(kv['Personality Playful']),
            Nice: parseNum(kv['Personality Nice']),
          },
          hobbies: {
            predestinedId: parseNum(kv['Predestined Hobby']),
            predestined: HOBBY_NAMES[parseNum(kv['Predestined Hobby'])] || null,
            enthusiasm: {
              Cuisine: parseNum(kv['Hobby Enthusiasm: Cuisine']),
              ArtsAndCrafts: parseNum(kv['Hobby Enthusiasm: Arts and Crafts']),
              FilmsAndLiterature: parseNum(kv['Hobby Enthusiasm: Films and Literature']),
              Sports: parseNum(kv['Hobby Enthusiasm: Sports']),
              Games: parseNum(kv['Hobby Enthusiasm: Games']),
              Nature: parseNum(kv['Hobby Enthusiasm: Nature']),
              Tinkering: parseNum(kv['Hobby Enthusiasm: Tinkering']),
              Fitness: parseNum(kv['Hobby Enthusiasm: Fitness']),
              Science: parseNum(kv['Hobby Enthusiasm: Science']),
              MusicAndDance: parseNum(kv['Hobby Enthusiasm: Music and Dance']),
            },
          },
          interests: {
            Politics: parseNum(kv['i: Politics']),
            Money: parseNum(kv['i: Money']),
            Environment: parseNum(kv['i: Environment']),
            Crime: parseNum(kv['i: Crime']),
            Entertainment: parseNum(kv['i: Entertainment']),
            Culture: parseNum(kv['i: Culture']),
            Food: parseNum(kv['i: Food']),
            Health: parseNum(kv['i: Health']),
            Fashion: parseNum(kv['i: Fashion']),
            Sports: parseNum(kv['i: Sports']),
            Paranormal: parseNum(kv['i: Paranormal']),
            Travel: parseNum(kv['i: Travel']),
            Work: parseNum(kv['i: Work']),
            Weather: parseNum(kv['i: Weather']),
            Animals: parseNum(kv['i: Animals']),
            School: parseNum(kv['i: School']),
            Toys: parseNum(kv['i: Toys']),
            SciFi: parseNum(kv['i: Sci-Fi']),
          },
        };
        st.sims.push(sim);
        continue;
      }
      if ((m = /^REL (\d+)-(\d+) LTR=(\S+) STR=(\S+) flags=(\S+) \[(.*)\]/.exec(line))) {
        st.relationships.push({
          neighborA: Number(m[1]),
          neighborB: Number(m[2]),
          ltr: parseNum(m[3]),
          str: parseNum(m[4]),
          marks: m[6].split(',').filter(Boolean),
        });
        continue;
      }
      if ((m = /^HEALTH (\S+) \| (.*)$/.exec(line))) {
        const bucket = m[1];
        st.lotHealth[bucket] = m[2].split(' | ').filter(Boolean).map(parseHealthItem);
      }
    }
    return st;
  }

  getObjects() {
    const text = this._read('objects.txt');
    if (text === null) {
      return { objects: [], error: `objects.txt not found in ${this.dir}` };
    }
    const ageSeconds = Math.max(0, Math.round((Date.now() - this._mtime('objects.txt')) / 100) / 10);
    const objects = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^OBJ (\d+) guid=(-?\d+|\?) cat=(-?\d+|\?) room=(-?\d+|\?)(.*?) name=(.*)$/.exec(line);
      if (!m) continue;
      const guidNum = m[2] === '?' ? null : (Number(m[2]) >>> 0);
      const id = Number(m[1]);
      const extraStr = m[5] || '';
      const obj = {
        id,
        guid: guidNum,
        guidHex: guidNum === null ? null : '0x' + guidNum.toString(16).toUpperCase().padStart(8, '0'),
        category: m[3] === '?' ? null : Number(m[3]),
        room: m[4] === '?' ? null : Number(m[4]),
        isPerson: false,
        name: m[6],
      };
      for (const tok of extraStr.trim().split(/\s+/).filter(Boolean)) {
        if (tok === 'PERSON') { obj.isPerson = true; continue; }
        const eq = tok.indexOf('=');
        if (eq <= 0) continue;
        const k = tok.slice(0, eq);
        const v = tok.slice(eq + 1);
        if (k === 'lead') {
          obj.leadTile = Number(v);
        } else if (k === 'dirty') {
          obj.dirty = Number(v);
        } else if (k === 'repair') {
          obj.repairLevel = Number(v);
          if (obj.repairLevel > 0) obj.broken = true;
        } else if (k === 'maint') {
          obj.maintainLevel = Number(v);
        } else if (k === 'food') {
          obj.foodUnits = Number(v);
        } else if (k === 'trash') {
          obj.trashUnits = Number(v);
        } else if (k === 'loc') {
          const lp = v.split(',');
          if (lp.length === 3) {
            obj.location = { x: round2(parseNum(lp[0])), y: round2(parseNum(lp[1])), level: parseNum(lp[2]) };
          }
        }
      }
      objects.push(obj);
    }
    return { ageSeconds, totalCount: objects.length, objects };
  }

  // One command to one channel: written with its stamp, waited for, and taken back if nobody answers. Runs
  // inside the channel's lock, so that two commands never share a file.
  async _sendLocked(cmdFile, resFile, text, timeoutSec, pollMs, describeTimeout) {
    const written = stampCommand(text);
    const started = Date.now();
    const limit = timeoutSec * 1000;
    try { fs.unlinkSync(this._file(resFile)); } catch { /* ignore */ }
    this._write(cmdFile, written + '\n');
    this._pending.set(cmdFile, written);
    while (Date.now() - started < limit) {
      await sleep(pollMs);
      const res = this._read(resFile);
      if (res !== null && res.includes('END') && this._mtime(resFile) >= started - 1000) {
        this._pending.delete(cmdFile);
        // an answer of the game thread means its Lua ran to the end (a refusal in it is written by that Lua too)
        if (cmdFile === 'queue.txt') { this.threadAnswers++; this.lastThreadAnswerAt = Date.now(); }
        return interpretAnswer(res.replace(/\r?\nEND\s*$/, '').trim());
      }
    }
    this._discard(cmdFile, written);
    this._pending.delete(cmdFile);
    return { ok: false, discarded: true, error: describeTimeout() };
  }

  sendCmd(text, timeoutSec = 10) {
    return this._serialize('_cmdLock', () => {
      this.sweepStaleCommands('before a per-frame command');
      if (!this.isLive()) return this._notReporting('per-frame command');
      return this._sendLocked('command.txt', 'result.txt', text, timeoutSec, 150, () =>
        `No answer to per-frame command "${text}" within ${timeoutSec}s. The command was taken back, so the game cannot run it later (did the game close or start loading?)`);
    });
  }

  sendGameThreadCmd(text, timeoutSec = 25) {
    return this._serialize('_gcmdLock', () => {
      this.sweepStaleCommands('before a game-thread command');
      const notReady = this._gameThreadReady();
      if (notReady) return notReady;
      return this._sendLocked('queue.txt', 'queue_result.txt', text, timeoutSec, 200, () =>
        `No answer from game-thread controller within ${timeoutSec}s. The command was taken back, so the game cannot run it later (the controller only ticks while the game is unpaused on a lot).`);
    });
  }

  // Ask the game for a new objects.txt, unless the present one is younger than maxAgeMs (Infinity: always). Calls
  // that come in together share one refresh: each following one finds the file young enough and sends nothing.
  refreshObjects(maxAgeMs, timeoutSec = 10) {
    return this._serialize('_cmdLock', () => {
      if (maxAgeMs !== Infinity && this._ageMs('objects.txt') < maxAgeMs) return { ok: true, skipped: true };
      if (!this.isLive()) return this._notReporting('object list refresh');
      return this._sendLocked('command.txt', 'result.txt', 'Objects', timeoutSec, 150, () =>
        `No answer to "Objects" within ${timeoutSec}s. The command was taken back, so the game cannot run it later (did the game close or start loading?)`);
    });
  }

  objectsAgeMs() {
    return this._ageMs('objects.txt');
  }

  // when a report of the game was written (ms), null when there is no such file
  writtenAt(name) {
    const t = this._mtime(name);
    return t ? t : null;
  }

  // What the bridge scripts say about their clock in state.txt ("bridge: clock os.time  command max age 15 s"):
  // with a clock they throw away a command older than their limit themselves; "none" with an older script.
  commandClock() {
    const m = /^bridge: clock (\S+)\s+command max age (\d+) s/m.exec(this._read('state.txt') || '');
    return m ? { clock: m[1], maxAgeSeconds: Number(m[2]) } : null;
  }

  async reloadScripts(timeoutSec = 10) {
    if (!this.isLive()) return this._notReporting('script reload');
    const started = Date.now();
    this._write('reload.txt', 'x');
    while (Date.now() - started < timeoutSec * 1000) {
      await sleep(200);
      if (this._read('reload.txt') === '') {
        return { ok: true, loader: (this._read('loader.txt') || '').trim() };
      }
    }
    return { ok: false, error: `Game did not pick up reload.txt within ${timeoutSec}s` };
  }

  readRaw(file) {
    return this._read(file);
  }

  // A command is only ever waited for for at most 25 seconds. A command file that is older than that and
  // still holds text has nobody waiting for it: it was left by a session in which the game did not answer
  // (closed, loading, or the server process was killed). The game would run it at its next opportunity -
  // possibly in another session, on another lot, where the same ids mean other objects. Such leftovers
  // are discarded; the newest few are remembered for bridge_status.
  sweepStaleCommands(reason) {
    for (const name of ['command.txt', 'queue.txt']) {
      try {
        if (!this._exists(name) || this._ageMs(name) < STALE_COMMAND_MS) continue;
        const left = this._read(name);
        if (left === null || left.trim() === '') continue;
        const { writtenAt, text } = unstampCommand(left);
        const ageSeconds = Math.round(this._ageMs(name) / 100) / 10;
        this._write(name, '');
        this.discarded.push({ file: name, text: text.slice(0, 120), writtenAt: writtenAt ? writtenAt.toISOString() : null, ageSeconds, reason });
        if (this.discarded.length > 10) this.discarded.shift();
      } catch (err) { /* nothing else to do about it */ }
    }
  }

  // The per-frame script rewrites state.txt every 3 seconds while a lot is loaded, and it is that same
  // callback which reads command.txt: a fresh state.txt means a command is picked up within moments.
  isLive() {
    return this._exists('state.txt') && this._ageMs('state.txt') < LIVE_WINDOW_MS;
  }

  _notReporting(channel) {
    const age = this._exists('state.txt') ? `${Math.round(this._ageMs('state.txt') / 100) / 10}s old` : 'missing';
    return {
      ok: false,
      notSent: true,
      error: `Refused, nothing was sent to the game: state.txt is ${age}, so the game is not reporting (is Sims 2 running on a lot with the bridge scripts loaded?). Needed for the ${channel}.`,
    };
  }

  // The game-thread channel is served by the "Controller - LLM Bridge" object, whose script only runs
  // while the game is unpaused on a lot.
  _gameThreadReady() {
    if (!this.isLive()) return this._notReporting('game thread');
    const clockLine = (this._read('state.txt') || '').split(/\r?\n/).find(l => l.startsWith('clock:')) || '';
    const paused = /paused (\S+)/.exec(clockLine);
    const pausedValue = paused ? parseNum(paused[1]) : null;
    if (pausedValue !== null && pausedValue !== 0) {
      return { ok: false, notSent: true, paused: true, error: 'Refused, nothing was sent to the game: the game is paused, and the controller only runs while the game runs. Unpause it and try again.' };
    }
    const objects = this._read('objects.txt');
    if (objects === null || !objects.includes('name=Controller - LLM Bridge')) {
      return { ok: false, notSent: true, error: 'Refused, nothing was sent to the game: "Controller - LLM Bridge" is not in objects.txt. Call list_objects with refresh=true; if it is still missing, the lot was loaded without Downloads\\llm_bridge_controller.package.' };
    }
    return null;
  }

  // After a timeout the command is taken back, so that the game cannot run it later. Only if the file
  // still holds exactly our command: a newer one belongs to somebody else.
  _discard(name, text) {
    try {
      const left = this._read(name);
      if (left !== null && left.trim() === String(text).trim()) this._write(name, '');
    } catch (err) { /* leave it */ }
  }

  // Called when the server goes away: whatever is still waiting cannot be answered any more.
  discardPending() {
    for (const [name, text] of this._pending) this._discard(name, text);
    this._pending.clear();
  }
}

module.exports = { BridgeClient, MOTIVE_MAP, LIFE_STAGES, ZODIAC_SIGNS, stampCommand, unstampCommand, queueLength };
