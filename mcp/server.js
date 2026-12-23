#!/usr/bin/env node
// Model Context Protocol (MCP) stdio server for The Sims 2 Legacy Collection.
// Talks to the live game through TS2-Extender + llm_bridge_controller.package (<userDir>/llm_bridge)
// and resolves pie-menu interaction IDs directly from Sims 2 TTAB/TTAs game packages.
// Can be started in safe mode (SIMS2_SAFE_MODE=1 or --safe) for a model that is tried on a save that matters.
// Zero external npm dependencies (Node.js built-ins + ../tools/*).
'use strict';

const readline = require('readline');
const fs = require('fs');
const path = require('path');
const { BridgeClient, MOTIVE_MAP } = require('./bridge_client');
const { ActionCatalog, parseGuid } = require('./catalog');
const { WantsCatalog, readLiveWants, readLiveMemories } = require('./wants');
const { Memories } = require('../tools/memories');

const { findGameRoot, userDir } = require('../tools/paths');
const userFolder = userDir();
const BRIDGE_DIR = process.env.SIMS2_BRIDGE_DIR || path.join(userFolder, 'llm_bridge');
const GAME_ROOT = process.env.SIMS2_GAME_ROOT || findGameRoot();
const DOWNLOADS_DIR = process.env.SIMS2_DOWNLOADS_DIR || path.join(userFolder, 'Downloads');

const bridge = new BridgeClient(BRIDGE_DIR);
const catalog = new ActionCatalog(GAME_ROOT, DOWNLOADS_DIR);
const wantsCatalog = new WantsCatalog(GAME_ROOT);
const memories = GAME_ROOT ? new Memories(GAME_ROOT, userFolder) : null;

// The biographies of the Sims of the lot, as of the last save: they stand in the character packages of the
// neighborhood, and going through that folder takes seconds (561 packages, 3 s, on 2026-12-21). They are read
// once per lot, in a worker thread so that the server keeps answering meanwhile, and kept by the Sim's GUID
// (neighbor ids are not unique). get_game_state answers at once and carries a biography as soon as it is read;
// null means: none in the last save.
const biographies = new Map(); // GUID -> biography | null
let biographyJob = null;       // the promise of the running read
function readBiographies(state) {
  if (!memories || biographyJob || !WORKERS) return;
  const sims = state.sims || [];
  const guidOf = new Map((bridge.getObjects().objects || []).map(o => [o.id, o.guid]));
  const pairs = [];
  for (const s of sims) {
    const guid = guidOf.get(s.id);
    if (!s.controllable || !(guid >>> 0) || biographies.has(guid >>> 0)) continue;
    pairs.push({ neighborId: s.neighborId, guid: guid >>> 0 });
  }
  if (!pairs.length) return;
  // the language the lot shows them in: Russian when the lot shows Russian names
  const lang = sims.some(s => /[^\u0000-\u007F]/.test(s.name || '')) ? 'ru' : 'en';
  biographyJob = readBiographiesInWorker(pairs, lang).then(found => {
    for (const [guid, bio] of found.bios) biographies.set(guid, bio);
  }).catch(() => {
    for (const p of pairs) biographies.set(p.guid, null);
  }).then(() => { biographyJob = null; });
}

// A worker thread (Node.js built-in, no file of its own) that opens the saved neighborhood of one of the Sims
// and answers the biographies: { savedAt, bios: [[GUID, biography], ...] }.
let WORKERS = null;
try { WORKERS = require('worker_threads'); } catch (err) { WORKERS = null; }
function readBiographiesInWorker(pairs, lang) {  return new Promise((resolve, reject) => {
    const worker = new WORKERS.Worker(`
      const { parentPort, workerData } = require('worker_threads');
      const path = require('path');
      const { Memories } = require(path.join(workerData.repo, 'tools', 'memories.js'));
      const { findGameRoot, userDir } = require(path.join(workerData.repo, 'tools', 'paths.js'));
      try {
        const hood = new Memories(findGameRoot(), userDir()).open(workerData.pairs[0].neighborId, workerData.pairs[0].guid, workerData.lang);
        const bios = workerData.pairs.map(p => [p.guid, (hood.sims.get(p.guid) || {}).bio || null]);
        parentPort.postMessage({ savedAt: hood.savedAt.getTime(), bios });
      } catch (err) { parentPort.postMessage({ savedAt: 0, bios: workerData.pairs.map(p => [p.guid, null]), error: err.message }); }
    `, { eval: true, workerData: { repo: path.join(__dirname, '..'), pairs, lang } });
    worker.on('message', resolve);
    worker.on('error', reject);
    worker.unref(); // it must not keep the server alive
  });
}

// Safe mode, for a model that is tried on a save that matters: SIMS2_SAFE_MODE=1 (or true, yes) in the
// environment, or --safe on the command line. The server then does judge. The tools that write straight into
// the game - cheats, needs, teleporting - are not offered at all; a simulator global can be set by name only,
// and only "Free Will" and "Speed"; the starred debug lines of a pie menu are neither shown nor queued.
// Reading, notifications, cancelling and the ordinary pie-menu interactions work as before. Without the flag
// the server does not judge, as before: the client and its prompt do.
const SAFE_MODE = ['1', 'true', 'yes'].includes(String(process.env.SIMS2_SAFE_MODE || '').trim().toLowerCase()) || process.argv.includes('--safe');
const SAFE_MODE_TOOLS = ['run_cheat', 'cheat', 'set_motive', 'teleport_object', 'set_sim_data', 'set_relationship', 'cheat_sim', 'age_up', 'run_game_function'];
const SAFE_MODE_GLOBALS = ['Free Will', 'Speed'];

// Running a game function by name (RunTree in the game's script thread) is switched off unless the server is
// started with SIMS2_ALLOW_GAME_FUNCTIONS=1 in its environment or --allow-functions on its command line. From the
// per-frame callback of the bridge the same call crashed the game twice on 2026-12-21 (a null call inside
// Sims2EP9.exe); from the script thread it has not been tried in play yet, so it is the player's decision.
const ALLOW_GAME_FUNCTIONS = ['1', 'true', 'yes'].includes(String(process.env.SIMS2_ALLOW_GAME_FUNCTIONS || '').trim().toLowerCase()) || process.argv.includes('--allow-functions');

// ---- Cheats without cheat objects ----
// The console of this game. Its cheat table was read from Sims2EP9.exe 1.18.0.189 on 2026-12-21: every entry
// carries its help text there, quoted in "text". A cheat marked "selected" acts on the Sim the player has
// selected (family.selectedSimId in get_game_state) - the bridge cannot select a Sim.
const CONSOLE_CHEATS = {
  money: { value: 'a whole number: positive adds to the family funds, negative subtracts', arg: 'a number: + adds, - subtracts', text: "familyFunds [familyName] [+/-][value]: add/subtract from current funds (the console's 'money' cheat, named in the executable too, took the command and did nothing on 2026-12-21)", command: (v, family) => `familyFunds ${family} ${v >= 0 ? '+' : ''}${v}` },
  max_motives: { text: 'Sets all the motives to maximum for all sims on the lot', command: () => 'maxMotives' },
  motive_decay: { on: true, text: 'Turns motive decay on/off for all sims on the lot', command: on => `motiveDecay ${on ? 'on' : 'off'}` },
  aging: { on: true, text: 'Turns aging on or off', command: on => `aging ${on ? 'on' : 'off'}` },
  lock_aspiration: { on: true, text: 'Locks/Unlocks the aspiration score of sims on the lot', command: on => `lockAspiration ${on ? 'on' : 'off'}` },
  aspiration_points: { value: 'a whole number of points to add', arg: 'points to add', selected: true, text: 'give the selected sim some extra aspiration reward points', command: v => `aspirationPoints ${v}` },
  aspiration_level: { value: 'a whole number from 0 (Failure) to 5 (Platinum)', arg: '0 to 5', selected: true, text: 'Sets the aspiration level of the selected sim [0-5]', command: v => `aspirationLevel ${v}` },
  unlock_career_rewards: { selected: true, text: 'Unlocks all career reward objects for the selected sim', command: () => 'unlockCareerRewards' },
  force_twins: { selected: true, text: 'Force the selected pregnant sim to have twins', command: () => 'forcetwins' },
  set_hour: { value: 'a whole number from 0 to 23', text: 'sets the hour of the day', command: v => `setHour ${v}` },
  slow_motion: { value: 'a whole number from 0 to 8', text: 'slows the animation time', command: v => `slowMotion ${v}` },
  show_headlines: { on: true, text: 'Shows/Hides all thought bubbles, speech balloons etc', command: on => `showHeadlines ${on ? 'on' : 'off'}` },
  control_pets: { on: true, text: 'boolprop controlPets: makes the pets of the household selectable', command: on => `boolprop controlPets ${on ? 'true' : 'false'}` },
};
const CONSOLE_CHEATS_NEVER = ['deleteAllCharacters', 'moveObjects', 'quit', 'loadLot', 'deleteAllWalls', 'deleteAllFences', 'deleteAllHalfwalls', 'deleteAllAwnings', 'deleteAllObjects', 'changeLotZoning'];

// Fields of a Sim that a cheater may write straight into the Sim (the game's PersonData table, tables.txt - the
// same fields the "manipulators" of the mods write): skills and personality are 0..1000 in the game (10 points
// = 1000), the zodiac is the game's code 1..12 (Aries..Pisces). Everything else - the stage of life, the family,
// the NPC flags, the queue, the route - is refused: writing those breaks the Sim.
const SIM_DATA_FIELDS = [
  ...['Cooking', 'Mechanical', 'Charisma', 'Body', 'Logic', 'Creativity', 'Cleaning'].map(s => ({ field: `${s} Skill`, kind: 'skill', min: 0, max: 1000 })),
  ...['Neat', 'Outgoing', 'Active', 'Playful', 'Nice'].map(s => ({ field: `Personality ${s}`, kind: 'personality', min: 0, max: 1000 })),
  { field: 'zodiac', kind: 'zodiac', min: 1, max: 12 },
  { field: 'Aspiration Score', kind: 'aspiration score (-100..100: platinum from 75, gold from 25)', min: -100, max: 100 },
  { field: 'School Grade', kind: 'school grade (the game\'s own number: read it first)' },
  { field: 'Job Promotion Level', kind: 'career level', min: 0, max: 10 },
  { field: 'job performance', kind: 'job performance', min: -100, max: 100 },
  { field: 'kEP1 - Influence Score', kind: 'influence' },
  { field: 'Predestined Hobby', kind: 'predestined hobby (204 Cuisine, 205 Arts and Crafts, 206 Films and Literature, 207 Sports, 208 Games, 209 Nature, 210 Tinkering, 211 Fitness, 212 Science, 213 Music and Dance)', min: 204, max: 213 },
  { field: 'Fatness [0-1000]', kind: 'fatness (0 thin .. 1000 fat; the Sim Blender\'s "Appearance - Fitness"; tried in play 2026-12-22)', min: 0, max: 1000 },
  ...['Cuisine', 'Arts and Crafts', 'Films and Literature', 'Sports', 'Games', 'Nature', 'Tinkering', 'Fitness', 'Science', 'Music and Dance'].map(h => ({ field: `Hobby Enthusiasm: ${h}`, kind: 'hobby enthusiasm' })),
  ...['Politics', 'Money', 'Environment', 'Crime', 'Entertainment', 'Culture', 'Food', 'Health', 'Fashion', 'Sports', 'Paranormal', 'Travel', 'Work', 'Weather', 'Animals', 'School', 'Toys', 'Sci-Fi'].map(i => ({ field: `i: ${i}`, kind: 'interest' })),
];
function simDataField(name) {
  const wanted = String(name || '').trim().toLowerCase();
  return SIM_DATA_FIELDS.find(f => f.field.toLowerCase() === wanted) || null;
}

// Game functions a cheater may not run by name, whatever the player says: they kill, break or delete. Every
// keyword is a whole word. As a mere part of a word "kill" refused every "Skill - ..." function of the game
// (found on 2026-12-22: of the 1,404 names 70 were refused, 27 of them for "Skill"). "Break Up" ends a
// marriage, not an object: "Marriage - Break Up" is allowed. What is refused is still generous - the questions
// about death and electrocution, "Club - Remove From Club" - for a name is all the server sees of a function.
const GAME_FUNCTION_NEVER = /\bkill|\bdeath\b|\bdie\b|\bdying\b|\bdelete|\bremove|\belectroc|\bdrown|\bstarv|\bsatellite|\bflies\b|\bfright|\bdisease|\bold age\b|\bfire\b|\bburn|\bbreak\b(?!\s+up\b)|\bdemolish|\bpurge|\bwipe\b|\breset lot\b/i;
const GAME_FUNCTION_REFUSED = 'refused by its name: it speaks of killing, breaking or deleting';

// true / false from what a model may send
function onOff(value, label) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 0 || value === '0') return Boolean(Number(value));
  const s = String(value === undefined ? '' : value).trim().toLowerCase();
  if (['on', 'true', 'yes'].includes(s)) return true;
  if (['off', 'false', 'no'].includes(s)) return false;
  return null;
}
function wholeNumber(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : NaN);
  return Number.isInteger(n) ? n : null;
}
function cheatSheet() {
  return Object.entries(CONSOLE_CHEATS).map(([n, c]) => `${n}${c.on ? ' (true or false)' : c.value ? ` (${c.arg || c.value})` : ''}: ${c.text}${c.selected ? ' - on the Sim the player has selected' : ''}`).join('; ') + '.';
}
// The limits of the numeric cheats
const CHEAT_LIMITS = { money: [-99999999, 99999999], aspiration_points: [0, 1000000], aspiration_level: [0, 5], set_hour: [0, 23], slow_motion: [0, 8] };

// How a cheater gets what the cheat objects of the mods give. The calls were read on 2026-12-21 from the BHAVs of the
// InSIMenator and the Sim Manipulator; "tried" says what was seen in play on 2026-12-22.
const GAME_FUNCTION_RECIPES = [
  { does: 'set the relationships of Sim A towards Sim B (LTR, STR, the marks crush / love / going steady / engaged / married / enemy)', tool: 'set_relationship', why: 'The trees "Soc&Rel: Adjust LTR/STR to Other Sim" and "... From A->B w/ nIDs" change nothing when they run from the controller (tried in play: they keep their working values in the attributes of My). The tool writes the relationship with the game\'s own SetNeighborRelationship.' },
  { does: 'change the points of the lifetime want (the Sim Manipulator\'s "Max LTA")', name: 'Long Term Aspiration - Modify Points', object_id: 'the Sim', p0: "the Sim's neighborId", p1: 'the points (30000 fills it)', p2: '0', tried: 'from the controller: 20 319 -> 30 000' },
  { does: 'roll new wants for every Sim of the lot', name: 'Wants - Refresh All - Recalc', object_id: 'any', p0: '0', p1: '0', p2: '0', tried: 'from the controller: the wants of all four Sims changed' },
  { does: 'make a Sim pregnant', name: 'Pregnancy - Make Pregnant', object_id: 'the Sim who becomes pregnant', p0: 'her neighborId', p1: "the father's neighborId", p2: 'her object id', tried: 'as_sim, 2026-12-22: a man became pregnant by a Pollination Technician (father nID 368, "PT Vienna"): Is Sim Pregnant true, one pregnancy token' },
  { does: 'let a Sim become a vampire (skin, clothes, wants)', name: 'Vampire - Become Vampire', object_id: 'the Sim', as_sim: true, p0: '0', p1: '0', p2: '0', tried: 'as_sim, 2026-12-22: a teen became one; the game\'s own cure is the tree "Cure Vampirism" of Potion - Vampire Cure (as_sim with guid 0x8F9CACF7) - both are in cheat_sim' },
  { does: 'let a visitor move into the household', name: 'Move In - Normal', object_id: 'the visitor', as_sim: true, p0: '0', p1: '0', p2: '0', tried: 'as_sim, 2026-12-22: after "Selectable: Set" a visitor became a controllable member of the family and brought his funds; in cheat_sim' },
];

// A command left in the folder by an earlier session (the game did not answer it) must not be the first
// thing the game does when it is started: throw such leftovers away before anything else happens.
bridge.sweepStaleCommands('server start');
// Where every object definition of the game and of Downloads was read last is read once, in the background.
catalog.warmUp();

const SERVER_INFO = {
  name: 'sims2-mcp',
  version: '0.6.2',
};

// The list of objects is a snapshot the game wrote when the lot was loaded or when somebody last asked for it.
// Whatever was bought, born or arrived since then is not in it, so a snapshot older than this is asked for again
// (one command to the game, a fraction of a second) before it is used.
const OBJECTS_MAX_AGE_MS = 15000;

// wait: how long one call may last at most. Well under the request timeout of an MCP client (60 seconds in the
// reference SDK), so that the call is answered in time whatever the game does.
const WAIT_MAX_SECONDS = 50;
// With sim_id a wait does not end before this many seconds. state.txt is rewritten every 3 seconds, so a push
// sent right before the wait is not in the state yet: a Sim who is idle in that state need not be idle in the
// game, and the model would read a dropped interaction where there was an accepted one.
const WAIT_SIM_MIN_SECONDS = 4;
const WAIT_POLL_MS = 1000;
// the needs of a Sim the way the game's panel shows them
const WAIT_MOTIVES = ['Hunger', 'Energy', 'Bladder', 'Hygiene', 'Comfort', 'Social', 'Fun', 'Environment'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const TOOLS = [
  {
    name: 'get_game_state',
    description: 'Read live state of the currently loaded Sims 2 lot: clock, speed, pause/free-will status, active family & funds, lotHealth (fires, broken objects, dirty plumbing/appliances, dirty dishes/spoiled food, puddles, weeds, roaches, bills, clutter, fridge food units, vehicles), every Sim (id, name, lifeStage, zodiac and zodiacSign, biography as of the last save, location, motives, skills, personality, current interaction, queue, queueLength, idle), and relationships. lifeStage is the stage of life (baby, toddler, child, teen, adult, elder); age is the game\'s code for it (1, 2, 3, 16, 19, 51), not a number of days. idle is true when a Sim has nothing running and nothing queued; queueLength counts the interactions waiting behind the running one. biography is read from the saved neighborhood in the background and appears a few seconds after the first call (null: none in the last save). Motives run from -100 to 100, and 0 is the middle of the bar, not a low value: by the game\'s own checks (PersonGlobals "Motives - Fail/Distress - Values") a Sim is at ease down to -60, complains below -60, is bad off below -80 (visitors leave around -70 to -80), and fails at -99 (passes out, wets itself, starves). Act on a need below -60; do not put a Sim to bed or feed it for a value near 0. The needs of a pet count the same way. The state is refreshed every 3 seconds of real time whatever the game speed is, so the faster the game runs the more often it has to be read: a lot can happen between two calls. To let time pass, call wait rather than reading the state again at once.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'wait',
    description: 'Let game time pass without polling: the server waits up to seconds (1 to 50, default 20) and answers with a small summary - the clock and, for every controllable Sim, whether it is idle, what it is doing and what is queued, its mood and its lowest need. It answers at once when the game is paused (reason "paused") or not reporting ("not_running"), and before the time is up when the Sim sim_id has nothing running and nothing queued any more (reason "idle"; never during the first 4 seconds, because the state may be 3 seconds old and an interaction pushed just before is not in it yet) or when a controllable Sim has a need at or below stop_on_low (reason "low"). Use it after push_interaction and between looks: reading get_game_state twice in a row shows the same 3 seconds. Nothing is sent to the game.',
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'How long to wait at most, 1 to 50 seconds (default 20).' },
        sim_id: { type: 'integer', description: 'Optional Sim object ID (from get_game_state): answer as soon as this Sim is idle.' },
        stop_on_low: { type: 'number', description: 'Optional need value from -100 to 100: answer as soon as a controllable Sim has a need at or below it.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_sim_wants',
    description: 'Read LIVE Wants, Fears, Locked flags, and Lifetime Wants directly from Sims2EP9.exe memory (read-only PROCESS_VM_READ, ASLR-safe). By default returns all controllable household Sims on the active lot; optionally filter by sim_id or neighbor_id.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Optional Sim object ID on the lot (from get_game_state).' },
        neighbor_id: { type: 'integer', description: 'Optional Sim neighbor ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_sim_memories',
    description: 'Read the memories of Sims: what happened to them, with whom, whether it was good or bad, and when. By default every controllable Sim of the lot; optionally sim_id or neighbor_id. source "auto" (default) reads the running game\'s memory for the Sims it has loaded (on the lot or visiting) and gives each answer a "live" source and the moment it was read - live records carry no date; for a Sim who is not loaded it falls back to the saved neighborhood (source "saved": as of the last save, with dates). source "live" or "saved" asks for one of them only. Live needs read_wants.exe and a running game.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Optional Sim object ID on the lot (from get_game_state).' },
        neighbor_id: { type: 'integer', description: 'Optional Sim neighbor ID (also works for Sims who are not on the lot).' },
        source: { type: 'string', enum: ['auto', 'live', 'saved'], description: 'Optional. "auto": live from the running game where the Sim is loaded, the last save otherwise (default). "live": only the running game. "saved": only the saved neighborhood.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_objects',
    description: 'List objects on the active lot with condition fields (dirty, broken, repairLevel, foodUnits, leadTile, location) and a "kind" for the things that look alike (puddle, dish, weeds...). The list is a snapshot the game wrote at some moment: ageSeconds tells how old it is, and a snapshot older than 15 seconds is refreshed from the live game before it is read (refreshed: true), so that things bought, born or arrived since are in it. refresh=true asks for a new one in any case; refresh=false reads the snapshot as it is, without asking the game. By default hides internal/off-lot controllers (room=-1) unless include_hidden=true or category/query is provided. Use category=40 for hidden Food Menu object IDs (p0 for Fridge interactions), or broken_only/dirty_only to find items needing repair/cleaning.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'true: ask the live game for a new list before reading. false: read the present snapshot without asking the game. Left out: refresh only when the snapshot is older than 15 seconds.' },
        query: { type: 'string', description: 'Case-insensitive substring filter on object name (e.g. "Fridge", "Toilet", "Chips").' },
        room: { type: 'integer', description: 'Filter by room ID (e.g. 0, 1; -1 = off-lot/hidden controllers).' },
        category: { type: 'integer', description: 'Filter by Sims 2 object category (e.g. 40 = Food Menu items for Fridge submenus, 24 = Fridge, 5 = Toilet).' },
        broken_only: { type: 'boolean', description: 'Only return broken objects (repairLevel > 0).' },
        dirty_only: { type: 'boolean', description: 'Only return dirty objects (dirty >= 100).' },
        lead_only: { type: 'boolean', description: 'Skip non-lead tiles of multi-tile objects.' },
        include_hidden: { type: 'boolean', description: 'Include room=-1 internal controllers and invisible objects (default false).' },
        limit: { type: 'integer', description: 'Maximum objects to return (default 80).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_object_actions',
    description: 'Look up pie-menu interactions (action_id + English name) for an object or Sim from Sims 2 TTAB/TTAs tables (including PersonGlobals for Sims; an object without a table of its own gets the menu of its own group, a group without any the menu of its semi-global). Provide either object_id (from list_objects) or guid (decimal or 0xHEX). The object list is refreshed when it is old, and once more if the object_id is still missing. Custom content counts before the game\'s own packages, as in the game (a default replacement wins; the pie menu may still come from the game\'s package). Every line comes with ages (the stages of life it is flagged for: baby, toddler, child, teen, adult, elder) and, for the animals, pets: the game refuses a push for a Sim outside them. Lines with hidden: true are not pie-menu entries (a choice of a menu, an internal state, the target Sim\'s part): push their parent instead, usually with p0 = the chosen Sim. Comes with "hint"/"hints" for the things a model tends to misread: a puddle (Mop Up; the rest is for pets), a dish (Clean Up), a phone (Call opens a menu on the player\'s screen), a crib and a fridge (how to put a baby or toddler to bed and to feed it), a bed (no babies or toddlers), a pet\'s dish (who fills it, who eats from it). In safe mode (SIMS2_SAFE_MODE) the debug lines are left out even with include_debug=true. With include_debug = true come, on a Sim, the lines "Spawn.../<object>" that create the game\'s test objects next to the Sim (spawnHint lists them) when a mod makes that menu available.',
    inputSchema: {
      type: 'object',
      properties: {
        object_id: { type: 'integer', description: 'Object or Sim ID on the current lot (from list_objects / get_game_state).' },
        guid: { type: 'string', description: 'Object GUID in hex (e.g. "0x10F0FEE3") or decimal.' },
        query: { type: 'string', description: 'Optional case-insensitive substring or regex filter on action name (recommended for Sims, which have 150+ social actions).' },
        include_debug: { type: 'boolean', description: 'Include debug/cheat interactions starting with "*" (default false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'push_interaction',
    description: 'Queue a pie-menu interaction for a Sim on a target object (runs safely inside the game script thread via Controller - LLM Bridge). Only works while the game is unpaused (a paused game can only be unpaused by the player). Check the line\'s ages in get_object_actions first: the game refuses it for a Sim of another stage of life, and the error then says so. For Fridge food actions (Have a Snack / Have Meal / Serve Meal), pass p0 = object_id of a category-40 Food Menu item (from list_objects(category=40)). For a baby or toddler the older Sim is the one who acts: crib 0 "Put To Bed" with p0 = the child\'s Sim id, fridge 10 "Baby Bottle" (a toddler) or 4 "Feed Baby" (a baby) with p0 = the child\'s Sim id; a toddler cannot use a bed. Lines marked hidden in get_object_actions are not pie-menu entries. With free will on, the game sometimes drops a queued interaction a few seconds later: check the Sim\'s queue afterwards, or switch free will off with set_global ("Free Will", 0). After a push call wait and look at the Sim\'s idle, currentInteraction and queue: reading the state at once shows the same 3 seconds as before. In safe mode a debug line (starred in get_object_actions, shown only with include_debug) is refused.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID (from get_game_state).' },
        object_id: { type: 'integer', description: 'Target object ID (from list_objects).' },
        action_id: { type: 'integer', description: 'Interaction stringIndex from get_object_actions (e.g. 0 for Toilet "Use" or Fridge "Have a Snack").' },
        p0: { type: 'integer', description: 'Optional BHAV Param 0: a Food Menu object ID for Fridge meals, the child\'s Sim ID for crib "Put To Bed" and fridge "Baby Bottle"/"Feed Baby". Default 0.' },
        p1: { type: 'integer', description: 'Optional BHAV Param 1. Default 0.' },
        p2: { type: 'integer', description: 'Optional BHAV Param 2. Default 0.' },
        p3: { type: 'integer', description: 'Optional BHAV Param 3. Default 0.' },
      },
      required: ['sim_id', 'object_id', 'action_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_interaction',
    description: 'Cancel a queued interaction on a Sim by queue index (0 = first queued waiting interaction).',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID.' },
        queue_index: { type: 'integer', description: 'Queued interaction index (0-based).' },
      },
      required: ['sim_id', 'queue_index'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_current_interaction',
    description: 'Interrupt/stop a Sim\'s currently running interaction (e.g. reading a skill book or sleeping) by lowering active Priority and pushing the game\'s Cancel Interaction (33) onto the Sim. Runs in game thread (unpaused).',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID.' },
      },
      required: ['sim_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_motive',
    description: 'Directly set a Sim motive value (-100 to 100). Motive can be a name (Energy, Comfort, Hunger, Hygiene, Bladder, Environment, Social, Fun, Mood) or numeric motive ID. Not offered while safe mode is on (SIMS2_SAFE_MODE).',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID.' },
        motive: { type: 'string', description: 'Motive name (Hunger, Energy, Bladder, Hygiene, Comfort, Social, Fun, Environment, Mood) or numeric ID.' },
        value: { type: 'number', description: 'Target value from -100 to 100. 0 is the middle of the bar; the game counts a Sim at ease above -60.' },
      },
      required: ['sim_id', 'motive', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_global',
    description: 'Write a Sims 2 SimulatorGlobal (runs in game thread, unpaused). Useful for toggling "Free Will" (0/1), "Speed" (1/2/3), etc. In safe mode only "Free Will" and "Speed", by name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'SimulatorGlobal name (e.g. "Free Will", "Speed") or numeric index (0..59).' },
        value: { type: 'integer', description: 'Integer value to set.' },
      },
      required: ['name', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_global',
    description: 'Read a Sims 2 SimulatorGlobal by name or index (runs in game thread, unpaused).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'SimulatorGlobal name (e.g. "Free Will", "Hour", "Speed") or numeric index (0..59).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'show_notification',
    description: 'Display a text notification banner in the corner of the Sims 2 screen.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message text to display.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_cheat',
    description: 'Execute a Sims 2 cheat console command (e.g. "kaching", "maxmotives", "boolProp testingCheatsEnabled true"). Not offered while safe mode is on (SIMS2_SAFE_MODE). The cheats this game knows, with its own help: ' + cheatSheet() + ' Also: kaching (+1000), motherlode (+50000), familyFunds <family> <+/-value>, freeWill <on|off>. The server does not judge the command - the model and its prompt do; cheat runs the same cheats by name with their values checked.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Cheat command string.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'cheat',
    description: 'Run one of the console cheats this game knows, by name, with its value checked: ' + cheatSheet() + ' A cheat marked "selected" acts on the Sim the player has selected (family.selectedSimId in get_game_state) - the bridge cannot select a Sim, so tell the player whom to select. For money the family funds are read again and given as before/after. An "ok" means the console took the command; whether it had the effect you meant, the next look at the state tells. Not offered while safe mode is on.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', enum: Object.keys(CONSOLE_CHEATS), description: 'The cheat.' },
        value: { description: 'What the cheat takes: a whole number (money: positive adds, negative subtracts), or true/false (on/off) for the cheats that switch.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_sim_data',
    description: 'Write a skill, a personality trait, the zodiac sign or another field of a Sim straight into the Sim - what the "manipulators" of the mods do, without the object. value is a whole number: skills and personality 0..1000 (10 points = 1000), zodiac 1..12 (1 Aries ... 12 Pisces), aspiration score -100..100 (platinum from 75), job performance -100..100, career level 0..10, predestined hobby 204..213. Fields: ' + SIM_DATA_FIELDS.map(f => `${f.field} (${f.kind})`).join('; ') + '. Other fields are refused (the stage of life, the family, the NPC flags, the queue would break the Sim). The game shows the new value at once in its panels; the next get_game_state carries it (the report is rewritten every 3 seconds). Not offered while safe mode is on.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID (from get_game_state).' },
        field: { type: 'string', description: 'One of the fields listed above, as the game names it (case does not matter).' },
        value: { type: 'integer', description: 'The new value as a whole number.' },
      },
      required: ['sim_id', 'field', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_relationship',
    description: 'Set the relationship Sim A holds towards Sim B - the Relationships section of the Sim Manipulator / InSIMenator, without the object. ltr = lifetime relationship and str = daily relationship are set to a value from -100 (enemy) to +100 (best friend), not shifted; set / clear are relationship marks: "crush", "love", "going_steady", "engaged", "marry" (Married), "enemy". The game keeps "friend", "best friend" and "enemy" in step with the numbers by itself (best friend from ltr 50), and a wedding made by "marry" comes without the party, the memories and the family name: for those let the Sims get engaged and marry in play. Relationships are one-way: what B thinks of A is a second call. Written while the game runs unpaused (the controller does not tick while the game is paused). Not offered while safe mode is on.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_a: { type: 'integer', description: 'Object ID of the Sim whose relationship changes (from get_game_state).' },
        sim_b: { type: 'integer', description: 'Object ID of the other Sim, when on the lot.' },
        neighbor_b: { type: 'integer', description: 'Neighbor ID of the other Sim, when not on the lot (a townie, a friend away).' },
        ltr: { type: 'integer', description: 'New lifetime relationship -100..100.' },
        str: { type: 'integer', description: 'New daily relationship -100..100.' },
        set: { type: 'array', items: { type: 'string', enum: ['crush', 'love', 'going_steady', 'engaged', 'marry', 'enemy'] }, description: 'Marks to set.' },
        clear: { type: 'array', items: { type: 'string', enum: ['crush', 'love', 'going_steady', 'engaged', 'marry', 'enemy'] }, description: 'Marks to clear.' },
      },
      required: ['sim_a'],
      additionalProperties: false,
    },
  },
  {
    name: 'cheat_sim',
    description: 'The lines of the Sim Manipulator / InSIMenator that change a Sim itself, without the object - each action is the game\'s own doing (its trees, its potions), run in the Sim\'s own script context. Actions: become_vampire / cure_vampire (teens and older: skin and clothes change, the cure is the game\'s potion and writes the memory), become_witch / cure_witch (adults), become_plantsim / cure_plantsim (adults and elders only: a younger Sim gets a broken panel), become_zombie / cure_zombie (adults and elders only; the walk of a zombie), become_werewolf / cure_werewolf (the Sim turns into a wolf with the night); make_selectable / make_unselectable (a portrait in the panel: for a visitor that is all it is until move_in, for the Sim still belongs to another family), move_in (a visitor joins the household and brings their funds); all three refused for a technical NPC - the maid, a delivery, a ghost - which would break. set_aspiration (pleasure, romance, fortune, family, popularity, knowledge - the game\'s own change, with new wants). value = the aspiration for set_aspiration. Vampires burn in the sun. Needs the controller package of 2026-12-22 or later (the answer says so). Not offered while safe mode is on.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['become_vampire', 'cure_vampire', 'become_witch', 'cure_witch', 'become_plantsim', 'cure_plantsim', 'become_zombie', 'cure_zombie', 'become_werewolf', 'cure_werewolf', 'make_selectable', 'make_unselectable', 'move_in', 'set_aspiration'] },
        sim_id: { type: 'integer', description: 'Object ID of the Sim (from get_game_state).' },
        value: { type: 'string', description: 'For set_aspiration: the aspiration (pleasure, romance, fortune, family, popularity, knowledge).' },
      },
      required: ['action', 'sim_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'age_up',
    description: 'Make a Sim grow to the next stage of life now (baby → toddler → child → teen → adult → elder): sets the days the Sim has left in this stage to 0 and pushes the Sim\'s own "Grow Up" interaction; the transition comes about half a minute later with its cinematic. It cannot be taken back. Not for elders: their "Grow Up" is death by old age, and the server refuses it. Not offered while safe mode is on.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID (from get_game_state).' },
      },
      required: ['sim_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_game_function',
    description: 'Run a global function of the game by name - the calls the cheat objects of the mods are made of (list_game_functions lists the functions and the recipes). Two ways. From the controller (as_sim off): object_id is the object the function works on, its "Stack Object"; right for the functions that take their Sims from the parameters or the Stack Object ("Age - Sims Age >= Param 1?", "Long Term Aspiration - Modify Points", "Wants - Refresh All - Recalc"). With as_sim = true: object_id must be a Sim, and the tree runs in that Sim\'s own script context - "My" is the Sim - which is what the functions that change a Sim itself need ("Vampire - Become Vampire", "Plantsim - Become Plantsim", "Marriage - Get Engaged/Married", "Family - Set Relation"): from the controller such functions answer false and do nothing. as_sim needs the controller package rebuilt with tools\\build-controller.js since 2026-12-22; the answer says so when the game still has the older one. Only while the server is started with SIMS2_ALLOW_GAME_FUNCTIONS=1 (or --allow-functions). Functions that kill, break or delete are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name of a global function, as list_game_functions gives it.' },
        object_id: { type: 'integer', description: 'The object the function runs on: for the functions about a Sim, the Sim\'s object id (with as_sim it must be a Sim).' },
        as_sim: { type: 'boolean', description: 'true: run the tree in the script context of the Sim of object_id (My = the Sim). Default false.' },
        guid: { type: 'string', description: 'With as_sim: the GUID (decimal or 0xHEX) of the object type whose code holds the tree, for a private tree of an object instead of a global function - the game\'s own cures are such: "Cure Vampirism" of Potion - Vampire Cure (0x8F9CACF7), "Cure Plantmanism" of Potion - Plantman Cure (0x121405F9), "Cure - Witchiness" of Potion - Witch Cure (0x94B34EEF), "Cure Lycanthropy" of Potion - Lycanthropy Cure (0xB192DB54).' },
        p0: { type: 'integer', description: 'Parameter 0. Default 0.' },
        p1: { type: 'integer', description: 'Parameter 1. Default 0.' },
        p2: { type: 'integer', description: 'Parameter 2. Default 0.' },
        p3: { type: 'integer', description: 'Parameter 3. Default 0.' },
      },
      required: ['name', 'object_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_game_functions',
    description: 'List the global functions of the game (about 1,400, by name) - what a cheater can run with run_game_function - with the recipes that were read from the scripts of the game and of the mods: which function, on which object, with which parameters, does what. A query filters the names.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring of the name (e.g. "Relationship", "Pregnancy", "Vampire", "Aspiration").' },
        limit: { type: 'integer', description: 'Maximum names to return (default 60).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'teleport_object',
    description: 'Move a Sim or object to a specific tile coordinate on the lot. Not offered while safe mode is on (SIMS2_SAFE_MODE).',
    inputSchema: {
      type: 'object',
      properties: {
        object_id: { type: 'integer', description: 'Object or Sim ID.' },
        x: { type: 'number', description: 'X coordinate.' },
        y: { type: 'number', description: 'Y coordinate.' },
        level: { type: 'integer', description: 'Floor level (0 = ground floor).' },
        rotation: { type: 'integer', description: 'Rotation value (default 0).' },
      },
      required: ['object_id', 'x', 'y', 'level'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_status',
    description: 'Check bridge health, controller object loop counters (attributes 0..2), the stale-command protection of both sides (commandClock: the clock the bridge scripts in the game have; staleCommandsDiscarded: leftovers thrown away here), the state of the action catalog, and optionally hot-reload Lua bridge scripts. threadError is an error of the controller\'s thread that is not over - nothing of the game thread has answered since it was written, and the Ping this look sends was not answered either; an error the thread has run past since is lastThreadError with recovered: true.',
    inputSchema: {
      type: 'object',
      properties: {
        reload_scripts: { type: 'boolean', description: 'Trigger hot-reload of llm_bridge/scripts via reload.txt.' },
      },
      additionalProperties: false,
    },
  },
];

function okJson(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function errText(msg, extra) {
  return {
    isError: true,
    content: [{ type: 'text', text: extra ? JSON.stringify({ error: msg, ...extra }, null, 2) : String(msg) }],
  };
}

function sanitizeArg(s) {
  return String(s).replace(/[\r\n|]/g, ' ').trim();
}

// What a thing on the lot is, for the things that look alike in a list: a puddle and a dirty dish are both "dirty"
function kindOf(name) {
  const n = String(name || '');
  if (/^Puddle/i.test(n)) return 'puddle';
  if ((/^Food Dish|^Food - |Leftover/i.test(n)) && !/Menu$/.test(n)) return 'dish';
  if (/^Weeds?/i.test(n)) return 'weeds';
  if (/^Roaches/i.test(n)) return 'roaches';
  if (/^Newspaper/i.test(n)) return 'newspaper';
  if (/^Phone/i.test(n)) return 'phone';
  if (/^Fridge/i.test(n)) return 'fridge';
  if (/^Pet Food Dish/i.test(n)) return 'pet dish';
  // Maxis names them "Bed - ...", custom content often "... - Bed - ..." (a controller may be "... - Bed Socials")
  if (/^Bed - | - Bed - /i.test(n)) return 'bed';
  if (/^Trash/i.test(n)) return 'trash';
  if (/^Bookcase/i.test(n)) return 'bookcase';
  return undefined;
}

// Short sentences about the objects whose menu a model misreads (seen in play on 2026-12-21)
function hintsFor(name, actions, info) {
  const hints = [];
  const n = String(name || '');
  if (/^Puddle/i.test(n)) hints.push('A puddle: a Sim removes it with Mop Up; the other entries (splash, lick, roll) are for pets and witches.');
  if (kindOf(n) === 'dish') hints.push('Food or a dish: Clean Up makes a Sim take it away or wash it; Put Away Leftovers puts it into the fridge; Eat and Lick Clean are also there for pets.');
  if (/^Phone/i.test(n)) hints.push('Call opens the menu of calls on the player\'s screen, and the player picks whom to call: a particular Sim cannot be called or invited through the bridge.');
  if (kindOf(n) === 'pet dish') hints.push('A pet\'s dish: a Sim who is a child or older acts on it (1 Fill Bowl, 2 Clean, 3 Call To Eat) - a pet cannot fill its own dish. The pet eats by itself once the bowl is full, or by 0 Eat with the pet itself as the Sim (sim_id = the pet\'s id; the line is flagged for cats and dogs).');
  if (kindOf(n) === 'bed') {
    if (actions.some(a => /sleep/i.test(a.name))) hints.push('A double bed has several parts with different ids; any part with Sleep in its menu will do.');
    hints.push('Beds are for children and older: a baby or toddler cannot sleep here. A toddler is put to bed by an older Sim: crib, 0 "Put To Bed", p0 = the toddler\'s Sim id.');
  }
  return hints;
}

// What the flags of the line's pie-menu table say about this Sim: the stages of life and the animals the line is
// flagged for (SimPE's reading of the flags, catalog.js). The game decides in the end; this only explains.
// null when the object, its table or the line is not known, or the flags say nothing.
async function flagNote(sim, objectId, actionId) {
  if (!sim || (!sim.lifeStage && !sim.species)) return null;
  // the snapshot as it is: a note must never add a command to the game (one in flight could outlive the server)
  const now = await objectsNow('never');
  const lotObj = now.data ? (now.data.objects || []).find(o => o.id === objectId) : null;
  if (!lotObj) return null;
  let info;
  if (lotObj.isPerson) info = await catalog.lookupPersonActions();
  else if (catalog.index && lotObj.guid !== undefined && lotObj.guid !== null) info = await catalog.lookup(lotObj.guid, true); // never waits for the index to be built
  if (!info || !info.found) return null;
  const action = (info.actions || []).find(a => a.action_id === actionId);
  if (!action || !Array.isArray(action.ages)) return null;
  const flaggedFor = action.ages.length
    ? action.ages.join(', ') + (action.pets ? ' and ' + action.pets.join(', ') : '')
    : (action.pets ? action.pets.join(', ') + ' only' : null);
  if (!flaggedFor) return null;
  const who = sim.species ? `a pet (species ${sim.species})` : `${/^[aeiou]/i.test(sim.lifeStage) ? 'an' : 'a'} ${sim.lifeStage}`;
  const offered = sim.species ? Boolean(action.pets && action.pets.length) : action.ages.includes(sim.lifeStage);
  return { offered, text: `${sim.name} is ${who}, and ${actionId} "${String(action.name).trim()}" is flagged for ${flaggedFor}` };
}

// Whether a pie-menu line is a debug one - starred by Maxis, or flagged for the debug menu -: what safe mode
// refuses to queue. Read from the same catalog get_object_actions reads; null when the line is not a debug
// one or is not known at all (the game decides then).
async function debugLine(objectId, actionId) {
  // the snapshot as it is: a refusal must never add a command to the game (one in flight could outlive the server)
  const now = await objectsNow('never');
  const lotObj = now.data ? (now.data.objects || []).find(o => o.id === objectId) : null;
  if (!lotObj) return null;
  let info;
  if (lotObj.isPerson) info = await catalog.lookupPersonActions();
  else if (lotObj.guid !== undefined && lotObj.guid !== null) info = await catalog.lookup(lotObj.guid, true);
  if (!info || !info.found) return null;
  const action = (info.actions || []).find(a => a.action_id === actionId);
  return action && action.debug_only ? action : null;
}

function safeModeRefusal(tool) {
  return `Refused, nothing was sent to the game: safe mode is on (SIMS2_SAFE_MODE), and ${tool} is one of the tools it does not allow (${SAFE_MODE_TOOLS.join(', ')}). Take the flag out of the server's configuration to use them.`;
}

function assertControllableSim(simId) {
  const st = bridge.getState();
  if (!st || !Array.isArray(st.sims)) return null;
  if (!st.gameRunning) {
    return errText(`Refused, nothing was sent to the game: the game is not reporting (state.txt is ${st.stateAgeSeconds}s old). Start Sims 2 and load a lot first.`);
  }
  const sim = st.sims.find(s => s.id === Number(simId));
  if (!sim) {
    return errText(`Refused: Sim ID ${simId} is not on the lot (cannot control unknown or off-lot Sim).`);
  }
  if (!sim.controllable) {
    return errText(
      `Refused: Sim ${sim.id} (${sim.name || 'unnamed'}) is a ${sim.role} (familyId=${sim.familyId}, personType=${sim.personType}, unselectable=${sim.unselectable}, npcType=${sim.npcType}) and NOT a controllable member of active family ${st.family ? st.family.id : '?'}.`,
      { sim }
    );
  }
  return null;
}

// The objects of the lot as the game lists them. mode 'auto': a snapshot older than OBJECTS_MAX_AGE_MS is asked
// for again; 'force': always; 'never': the snapshot as it is. When the game is not reporting, the old snapshot is
// given as it is (ageSeconds tells how old it is) unless the refresh was asked for explicitly.
async function objectsNow(mode = 'auto') {
  if (mode === 'never') return { data: bridge.getObjects(), refreshed: false, refreshError: null };
  const r = await bridge.refreshObjects(mode === 'force' ? Infinity : OBJECTS_MAX_AGE_MS, 10);
  if (mode === 'force' && !r.ok) return { error: r.error };
  return { data: bridge.getObjects(), refreshed: r.ok && !r.skipped, refreshError: r.ok ? null : r.error };
}

// bridge_status asks the controller's thread with a Ping whether it still fails (threadErrorNow): how long to
// wait for that answer. The controller polls about once a second of unpaused game time; 25 s is for a command
// that is to run, this is only a look.
const THREAD_PING_SECONDS = 10;
// The lowest of a Sim's needs, for the summary of wait
function lowestMotive(sim) {
  let lowest = null;
  for (const name of WAIT_MOTIVES) {
    const value = sim.motives ? sim.motives[name] : null;
    if (typeof value === 'number' && (lowest === null || value < lowest.value)) lowest = { name, value };
  }
  return lowest;
}

// What wait answers: little, on purpose. The whole state is big, and reading it again and again is what
// fills a context; this is what tells whether it is time to look.
function waitSummary(state, reason, started, trigger) {
  const sims = (state.sims || []).filter(s => s.controllable).map(s => ({
    id: s.id,
    name: s.name,
    lifeStage: s.lifeStage,
    idle: s.idle,
    currentInteraction: s.currentInteraction,
    queue: s.queue,
    mood: s.motives ? s.motives.Mood : null,
    lowestMotive: lowestMotive(s),
  }));
  const c = state.clock;
  const clock = c ? { time: c.time, speed: c.speed, paused: c.paused, freeWill: c.freeWill } : null;
  return { ok: true, reason, waitedSeconds: Math.round((Date.now() - started) / 100) / 10, gameRunning: Boolean(state.gameRunning), clock, ...(trigger ? { trigger } : {}), sims };
}

// Let game time pass: sleep and read state.txt (the game rewrites it every 3 seconds) until the time is up or
// one of the early ends is reached. Nothing is sent to the game.
async function waitGame(args = {}) {
  const seconds = args.seconds === undefined ? 20 : Number(args.seconds);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > WAIT_MAX_SECONDS) return errText(`Refused: "seconds" must be a number from 1 to ${WAIT_MAX_SECONDS}, got ${JSON.stringify(args.seconds)}.`);
  const stopOnLow = args.stop_on_low === undefined ? undefined : Number(args.stop_on_low);
  if (stopOnLow !== undefined && (!Number.isFinite(stopOnLow) || stopOnLow < -100 || stopOnLow > 100)) return errText(`Refused: "stop_on_low" must be a number from -100 to 100, got ${JSON.stringify(args.stop_on_low)}.`);
  const simId = args.sim_id;
  if (simId !== undefined && !Number.isInteger(simId)) return errText(`Refused: "sim_id" must be a whole number, got ${JSON.stringify(args.sim_id) ?? 'nothing'}.`);

  const started = Date.now();
  let state = bridge.getState();
  if (!state.gameRunning) return okJson(waitSummary(state, 'not_running', started));
  if (simId !== undefined && !(state.sims || []).some(s => s.id === simId)) return errText(`Sim ID ${simId} is not on the lot (read get_game_state again: ids change when another lot is loaded).`);

  // one look at the state: the summary that ends the wait, or null when it is to go on
  const look = () => {
    state = bridge.getState();
    if (!state.gameRunning) return waitSummary(state, 'not_running', started);
    if (state.clock && state.clock.paused) return waitSummary(state, 'paused', started);
    if (simId !== undefined && Date.now() - started >= WAIT_SIM_MIN_SECONDS * 1000) {
      const sim = (state.sims || []).find(s => s.id === simId);
      if (!sim) return waitSummary(state, 'sim_gone', started);
      if (sim.idle === true) return waitSummary(state, 'idle', started);
    }
    if (stopOnLow !== undefined) {
      for (const sim of state.sims || []) {
        if (!sim.controllable) continue;
        const low = lowestMotive(sim);
        if (low && low.value <= stopOnLow) return waitSummary(state, 'low', started, { sim_id: sim.id, name: sim.name, motive: low.name, value: low.value });
      }
    }
    return null;
  };
  const limit = started + seconds * 1000;
  let done = look();
  while (done === null) {
    const left = limit - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(WAIT_POLL_MS, left));
    done = look();
  }
  return okJson(done || waitSummary(state, 'timeout', started));
}

// Runs a tree in the script context of a Sim (My = the Sim) through the controller (zz_game_thread.lua, zz_in_sim.lua):
// the answer comes from in_sim_result.txt. params: up to four; the controller takes exactly four, so the rest is 0
// (a command with fewer was "unknown command" to it: until 2026-12-22 move_in sent one parameter and cure_plantsim
// two steps with one and with two - found without the game, by the hazard test's stand-in for the controller).
// guid > 0: the tree is a private one of the object type with that GUID.
async function runTreeInSim(name, simId, params, guid, simName) {
  const resultFile = path.join(bridge.dir, 'in_sim_result.txt');
  const readResult = () => (fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8').replace(/\s*END\s*$/, '') : '');
  const four = [0, 0, 0, 0].map((zero, i) => (params && params[i]) || zero);
  const cmd = `RunTreeInSim|${name}|${simId}|${four.join('|')}${guid ? `|${guid}` : ''}`;
  const parse = text => /^(\d+)\|([^|]*)\|(.*)$/.exec(String(text || '').trim());
  let last = null, attempts = 0, why = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    attempts = attempt;
    const before = readResult();
    const res = await bridge.sendGameThreadCmd(cmd, 25);
    if (!res.ok) return { ok: false, command: cmd, attempts, error: res.reason || res.error || 'no answer from the controller', raw: res.raw };
    last = res;
    // refused by the controller before anything ran in the Sim's context (a technical NPC, an object that is not
    // on the lot any more): that is not a busy Sim, so it is not tried again
    const refused = /-> refused: ([^\n]*)/.exec(String(res.raw || ''));
    if (refused) return { ok: false, command: cmd, attempts, refused: refused[1], raw: res.raw, note: `Refused by the controller in the game: ${refused[1]}. Nothing ran in ${simName}'s context.` };
    const inSim = (/; in sim: ([^\n]*)/.exec(String(res.raw || '')) || [])[1] || '';
    let m = parse(inSim);
    if (!m) {
      // a Sim that is busy may run the tree as its next step: the answer comes a moment later
      for (let i = 0; i < 10 && readResult() === before; i++) await sleep(300);
      const later = readResult();
      if (later !== before) m = parse(later.split(/\r?\n/)[0]);
    }
    if (m) return { ok: true, command: cmd, attempts, runningObjectId: /^\d+$/.test(m[2]) ? Number(m[2]) : m[2], returned: m[3], raw: res.raw };
    why = inSim;
    if (!why || /rebuild/.test(inSim) || /not an object of the lot/.test(String(res.raw))) break;   // nothing to retry
    await sleep(1500);                                                                             // the Sim was busy: again
  }
  const old = /rebuild/.test(why);
  return { ok: false, command: cmd, attempts, raw: last && last.raw, note: old ? 'The controller package of this game cannot run a tree in a Sim\'s context: rebuild it with tools\\build-controller.js (2026-12-22 or later) and restart the game.' : `${simName} did not run "${name}" (${attempts} ${attempts === 1 ? 'try' : 'tries'}): ${why || 'no answer from the Sim\'s context'}. A Sim in the middle of something can refuse: wait until it is idle and try again.` };
}

// The latest error of the controller's thread, for bridge_status. The package of the controller writes
// thread_error.txt when its Lua throws (the command of that tick is never answered), and the file stays until
// the next error - so by itself it says nothing about now: the thread may have run a hundred commands since.
// What proves that it runs is an answer of the game thread read after the file was written: a command this
// server sent, or the Ping this look sends when there was none. An error that is over is given as
// lastThreadError; threadError is what is not over, or could not be verified.
async function threadErrorNow() {
  const text = (bridge.readRaw('thread_error.txt') || '').trim();
  if (!text) return { threadError: null, lastThreadError: null };
  const writtenAt = bridge.writtenAt('thread_error.txt');
  if (!writtenAt) return { threadError: null, lastThreadError: null };
  const base = { text, at: new Date(writtenAt).toISOString(), ageSeconds: Math.max(0, Math.round((Date.now() - writtenAt) / 100) / 10) };
  if (bridge.lastThreadAnswerAt > writtenAt) {
    return { threadError: null, lastThreadError: { ...base, recovered: true, note: 'A command of the game thread was answered after this error was written: the thread of the controller runs again.' } };
  }
  const ping = await bridge.sendGameThreadCmd('Ping', THREAD_PING_SECONDS);
  if (ping.ok) return { threadError: null, lastThreadError: { ...base, recovered: true, note: 'A Ping was answered just now: the thread of the controller runs again.' } };
  // nothing proved: say why (the game is paused or away, the controller is missing, or nobody answered the Ping)
  const why = ping.notSent ? String(ping.error || 'nothing was sent').replace(/^Refused, nothing was sent to the game: /, '').replace(/\.?\s*$/, '') : `a Ping was not answered within ${THREAD_PING_SECONDS} s`;
  return { threadError: { ...base, ageSeconds: Math.max(0, Math.round((Date.now() - writtenAt) / 100) / 10), note: `Not known to be over: ${why}.` }, lastThreadError: base };
}

// What a Sim can be turned into, as the Sim Manipulator / InSIMenator do it: the game's own trees, run in the Sim's
// context. Tried in play on 2026-12-22. min = the youngest stage of life the game allows (a younger Sim gets the flag
// and a broken panel: seen with a plantsim and a zombie teen).
const STAGES = ['baby', 'toddler', 'child', 'teen', 'adult', 'elder'];
const CREATURES = {
  vampire: { flag: 'Vampire', min: 'teen', become: { name: 'Vampire - Become Vampire' }, cure: { name: 'Cure Vampirism', guid: '0x8F9CACF7' }, check: { name: 'Vampire - Is Sim a Vampire?' } },
  witch: { flag: 'Is Witch', min: 'adult', become: { name: 'Witch - Become Witch' }, cure: { name: 'Witch - DeWitch' }, check: null },
  plantsim: { flag: 'Is Plantman', min: 'adult', become: { name: 'Plantsim - Become Plantsim' }, cure: 'manual', check: { name: 'Plantsim - Is Sim Plantsim?' } },
  zombie: { flag: 'Is Zombie', min: 'adult', flagOnly: true, check: { name: 'Zombie - Is Sim a Zombie?' } },
  werewolf: { flag: 'Lycanthropy - Carrier', min: 'child', flagOnly: true, cure: { name: 'Cure Lycanthropy', guid: '0xB192DB54' }, check: { name: 'Lycanthropy - Is Sim A Werewolf Carrier?' } },
};
// the aspiration as the game keeps it: a flag number of person data 0x2E (the flag n is the bit 2^(n-1))
const ASPIRATIONS = { pleasure: 1, romance: 2, fortune: 3, family: 4, popularity: 5, knowledge: 6 };

async function handleTool(name, args = {}) {
  // safe mode: the tools that write straight into the game are refused before anything else is looked at
  if (SAFE_MODE && SAFE_MODE_TOOLS.includes(name)) return errText(safeModeRefusal(name));
  switch (name) {
    case 'get_game_state': {
      const state = bridge.getState();
      // the biographies come from a worker; each answer carries those that are read by now
      readBiographies(state);
      if (biographies.size) {
        const guidOf = new Map((bridge.getObjects().objects || []).map(o => [o.id, o.guid >>> 0]));
        for (const s of state.sims || []) if (guidOf.has(s.id) && biographies.has(guidOf.get(s.id))) s.biography = biographies.get(guidOf.get(s.id));
      }
      return okJson(state);
    }

    case 'wait': {
      return waitGame(args);
    }

    case 'get_sim_wants': {
      const st = bridge.getState();
      if (!st.gameRunning) return errText(`The game is not reporting (state.txt is ${st.stateAgeSeconds}s old): Sims2EP9.exe has to run on a lot to read wants from it.`);
      const simNames = {};
      const allSims = (st && Array.isArray(st.sims)) ? st.sims : [];
      for (const s of allSims) {
        if (s.neighborId) simNames[s.neighborId] = s.name;
      }
      let nids = [];
      if (typeof args.neighbor_id === 'number') {
        nids = [args.neighbor_id];
      } else if (typeof args.sim_id === 'number') {
        const s = allSims.find(x => x.id === args.sim_id);
        if (!s || !s.neighborId) return errText(`Sim ID ${args.sim_id} not found on the lot.`);
        nids = [s.neighborId];
      } else {
        nids = allSims.filter(s => s.controllable && s.neighborId).map(s => s.neighborId);
      }
      const res = readLiveWants(nids, wantsCatalog, simNames);
      if (!res.ok) return errText(res.error || 'Failed to read live wants', res);
      return okJson(res);
    }

    case 'get_sim_memories': {
      if (!memories) return errText('The Sims 2 Legacy Collection was not found on this computer: set SIMS2_GAME_ROOT to its folder (the one that holds Base, EP1..EP9) in the MCP server configuration.');
      const sims = bridge.getState().sims || [];
      let targets;
      if (typeof args.neighbor_id === 'number') {
        targets = [{ neighborId: args.neighbor_id, name: (sims.find(s => s.neighborId === args.neighbor_id) || {}).name || '' }];
      } else if (typeof args.sim_id === 'number') {
        const s = sims.find(x => x.id === args.sim_id);
        if (!s || !s.neighborId) return errText(`Sim ID ${args.sim_id} not found on the lot.`);
        targets = [{ neighborId: s.neighborId, name: s.name }];
      } else {
        targets = sims.filter(s => s.controllable && s.neighborId).map(s => ({ neighborId: s.neighborId, name: s.name }));
        if (!targets.length) return errText('No controllable Sim is on the lot right now; give a neighbor_id to read the memories of a Sim who is elsewhere.');
      }
      // the language the lot shows them in: Russian when the lot shows Russian names
      const lang = targets.some(t => /[^\u0000-\u007F]/.test(t.name || '')) ? 'ru' : 'en';
      const objects = (await objectsNow()).data.objects || [];
      const source = args.source === undefined ? 'auto' : args.source;
      if (!['auto', 'live', 'saved'].includes(source)) return errText('source must be "auto", "live" or "saved".');
      // the Sims of the lot with their GUID: it tells the neighborhoods apart (neighbor ids alone do not)
      // and names Sims who are not in any saved neighborhood yet
      const lotGuid = s => (objects.find(o => o.id === s.id && o.isPerson) || {}).guid;
      const lotPairs = sims.filter(s => s.neighborId && lotGuid(s)).map(s => ({ neighborId: s.neighborId, guid: lotGuid(s), name: s.name }));
      if (source !== 'live') { try { memories.openCurrent(lotPairs, lang); } catch (err) { /* no Sim of the lot is in a saved neighborhood */ } }
      // one look into the running game's memory for every wanted Sim at once
      const liveLists = {};
      let live = { available: false, reason: 'not asked for' };
      if (source !== 'saved') {
        const r = readLiveMemories(targets.map(t => t.neighborId));
        if (r.ok) {
          live = { available: true, pid: r.pid, at: new Date() };
          for (const s of r.sims || []) liveLists[s.neighborId] = s.lists || [];
        } else live = { available: false, reason: r.error };
      }
      const out = [];
      let read = null, failure = null, savedAt = null, neighborhood = null;
      for (const t of targets) {
        const lotSim = sims.find(s => s.neighborId === t.neighborId);
        const guid = lotSim ? lotGuid(lotSim) : undefined;
        try {
          let r = null, from;
          if (source !== 'saved') r = memories.ofSimLive(t.neighborId, guid, lang, Boolean(lotSim && lotSim.gender === 'female'), liveLists[t.neighborId], lotPairs);
          if (r) from = 'live';
          else {
            if (source === 'live') throw new Error(live.available ? 'The game holds no memory list with records for this Sim now (only a Sim who is on the lot or visiting is loaded).' : live.reason);
            try {
              r = memories.ofSim(t.neighborId, guid, lang, Boolean(lotSim && lotSim.gender === 'female'));
            } catch (err) {
              if (source === 'saved') throw err;
              throw new Error(live.available
                ? `The game holds no memory list with records for this Sim now (a Sim without memories yet looks the same as a Sim who is not on the lot or visiting), and no saved neighborhood knows the Sim either: ${err.message}`
                : `Not live (${live.reason}) and not in a saved neighborhood either: ${err.message}`);
            }
            from = 'saved';
          }
          read = r;
          if (r.savedAt) savedAt = r.savedAt;
          if (r.neighborhood) neighborhood = r.neighborhood;
          out.push({
            neighborId: r.sim.neighborId,
            name: `${r.sim.first} ${r.sim.last}`.trim() || t.name || '',
            source: from,
            asOf: from === 'live' ? live.at : r.savedAt,
            count: r.count,
            ...(from === 'live' ? { internal: r.internal, note: 'Read from the running game a moment ago. Live records carry no date.' } : (source === 'auto' ? { note: 'Not in the game\'s memory now (only a Sim who is on the lot or visiting is loaded): this is the last save.' } : {})),
            memories: r.memories.map(m => ({ type: m.type, name: m.name, nameEn: m.nameEn, negative: m.negative, ...(m.date ? { date: m.date } : {}), ...(m.subject ? { subject: m.subject } : {}), text: m.text })),
          });
        } catch (err) {
          failure = failure || err.message;
          out.push({ neighborId: t.neighborId, name: t.name || '', error: err.message });
        }
      }
      if (!read) return errText(failure || 'The memories could not be read.');
      const sources = [...new Set(out.filter(s => !s.error).map(s => s.source))];
      const anyLive = sources.includes('live');
      const sourceText = sources.length === 2 ? 'mixed: live from the running game for the Sims it has loaded, the saved neighborhood for the others'
        : (anyLive ? 'live: read from the running game a moment ago' : 'the saved neighborhood file: as of the last save, not live');
      return okJson({ source: sourceText, asOf: anyLive ? live.at : savedAt, savedAt, neighborhood, language: lang === 'ru' ? 'Russian texts where the game has them, English otherwise' : 'English', live, sims: out });
    }

    case 'list_objects': {
      const now = await objectsNow(args.refresh === true ? 'force' : (args.refresh === false ? 'never' : 'auto'));
      if (now.error) return errText(now.error);
      const data = now.data;
      if (data.error) return errText(data.error);

      const query = args.query ? String(args.query).toLowerCase() : null;
      const hasRoom = typeof args.room === 'number';
      const hasCat = typeof args.category === 'number';
      const includeHidden = Boolean(args.include_hidden) || hasRoom || hasCat || Boolean(query);
      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 80;

      const filtered = data.objects.filter(o => {
        if (!includeHidden && o.room === -1) return false;
        if (hasRoom && o.room !== args.room) return false;
        if (hasCat && o.category !== args.category) return false;
        if (args.broken_only && !o.broken) return false;
        if (args.dirty_only && !(o.dirty >= 100)) return false;
        if (args.lead_only && o.leadTile && o.leadTile !== o.id) return false;
        if (query && !o.name.toLowerCase().includes(query)) return false;
        return true;
      });

      return okJson({
        ageSeconds: data.ageSeconds,
        refreshed: Boolean(now.refreshed),
        ...(now.refreshError ? { refreshError: now.refreshError } : {}),
        totalOnLot: data.totalCount,
        matched: filtered.length,
        shown: Math.min(filtered.length, limit),
        objects: filtered.slice(0, limit).map(o => ({ ...o, ...(kindOf(o.name) ? { kind: kindOf(o.name) } : {}) })),
      });
    }

    case 'get_object_actions': {
      if (!GAME_ROOT) return errText('The Sims 2 Legacy Collection was not found on this computer: set SIMS2_GAME_ROOT to its folder (the one that holds Base, EP1..EP9) in the MCP server configuration.');
      let guidInput = args.guid;
      let lotObj = null, refreshed = false;
      if (typeof args.object_id === 'number') {
        // the list is a snapshot: something bought, created or arrived since it was written is not in it yet
        let now = await objectsNow();
        lotObj = (now.data.objects || []).find(o => o.id === args.object_id);
        if (!lotObj && !now.refreshed) {
          now = await objectsNow('force');
          refreshed = Boolean(now.refreshed);
          lotObj = now.data ? (now.data.objects || []).find(o => o.id === args.object_id) : null;
        }
        if (!lotObj) {
          return errText(`Object ID ${args.object_id} is not on the lot (the list was ${now.error ? `not refreshed: ${now.error}` : now.refreshed ? 'refreshed from the game to be sure' : `not refreshed: ${now.refreshError || 'the game does not report'}`}). Read list_objects again: ids change when things are bought, created or removed.`);
        }
        guidInput = lotObj.guid;
      }

      let info;
      if (lotObj && lotObj.isPerson) {
        info = await catalog.lookupPersonActions();
      } else {
        if (guidInput === undefined || guidInput === null) {
          return errText('Provide either object_id or guid.');
        }
        info = await catalog.lookup(guidInput, true);
        // the game reports ids for a few objects that no definition carries: look the object up by its name
        if (!info.found && lotObj && lotObj.name && !/^\?+$/.test(lotObj.name)) {
          const byName = await catalog.lookupByName(lotObj.name);
          if (byName) info = { ...byName, note: `Found by its name: the game reports GUID ${lotObj.guidHex} for this object, but no definition has that id (the definition's is ${byName.guidHex}).` };
        }
      }
      if (!info.found) return errText(info.error, info);

      let actions = (args.include_debug && !SAFE_MODE) ? info.actions : info.actions.filter(a => !a.debug_only);
      if (args.query) {
        let re = null;
        try { re = new RegExp(args.query, 'i'); } catch { re = null; }
        const qLower = String(args.query).toLowerCase();
        actions = actions.filter(a => (re ? re.test(a.name) : a.name.toLowerCase().includes(qLower)));
      }
      const hints = hintsFor(lotObj ? lotObj.name : info.name, info.actions, info);
      return okJson({
        ...(refreshed ? { note: 'The object was not in the list; the list was refreshed from the game to find it.' } : {}),
        ...(SAFE_MODE && args.include_debug ? { safeMode: 'safe mode is on: the debug lines are left out although include_debug was asked' } : {}),
        ...(lotObj ? {
          object_id: lotObj.id,
          lot_name: lotObj.name,
          room: lotObj.room,
          category: lotObj.category,
          isPerson: lotObj.isPerson,
          ...(kindOf(lotObj.name) ? { kind: kindOf(lotObj.name) } : {}),
          ...(lotObj.broken ? { broken: true, repairLevel: lotObj.repairLevel } : {}),
          ...(lotObj.dirty ? { dirty: lotObj.dirty } : {}),
          ...(lotObj.foodUnits !== undefined ? { foodUnits: lotObj.foodUnits } : {}),
        } : {}),
        name: info.name,
        ...(info.guidHex ? { guidHex: info.guidHex } : {}),
        semiGlobal: info.semiGlobal,
        ttabInstance: info.ttabInstance,
        source: info.source,
        // where the pie menu comes from when not from the object's own package or table: the game's package for a
        // default replacement, the object's own group for an object without a table of its own
        ...(info.menuSource ? { menuSource: info.menuSource } : {}),
        ...(info.menuGroup ? { menuGroup: info.menuGroup, menuInstance: info.menuInstance } : {}),
        ...(info.hint ? { hint: info.hint } : {}),
        ...(info.spawnHint ? { spawnHint: info.spawnHint } : {}),
        ...(info.note ? { note: info.note } : {}),
        ...(hints.length ? { hints } : {}),
        totalMatched: actions.length,
        actions,
      });
    }

    case 'push_interaction': {
      const { sim_id, object_id, action_id } = args;
      for (const [field, value] of [['sim_id', sim_id], ['object_id', object_id], ['action_id', action_id]]) {
        if (!Number.isInteger(value)) return errText(`Refused, nothing was sent to the game: "${field}" must be a whole number, got ${JSON.stringify(value) ?? 'nothing'}.`);
      }
      if (action_id < 0) return errText('Refused, nothing was sent to the game: "action_id" cannot be negative.');
      const guardErr = assertControllableSim(sim_id);
      if (guardErr) return guardErr;
      if (SAFE_MODE) {
        const debug = await debugLine(object_id, action_id);
        if (debug) {
          return errText(`Refused, nothing was sent to the game: safe mode is on, and ${action_id} "${String(debug.name).trim()}" is a debug line (Maxis stars it, or it is flagged for the debug menu). Maxis stars some ordinary lines too, the care for toddlers among them (*Teach To Walk, *Teach To Talk, *Toss In Air): to queue those, switch safe mode off.`);
        }
      }
      const p0 = Number.isInteger(args.p0) ? args.p0 : 0;
      const p1 = Number.isInteger(args.p1) ? args.p1 : 0;
      const p2 = Number.isInteger(args.p2) ? args.p2 : 0;
      const p3 = Number.isInteger(args.p3) ? args.p3 : 0;
      const hasParams = p0 !== 0 || p1 !== 0 || p2 !== 0 || p3 !== 0;
      const cmd = hasParams
        ? `Push|${sim_id}|${object_id}|${action_id}|${p0}|${p1}|${p2}|${p3}`
        : `Push|${sim_id}|${object_id}|${action_id}`;
      const res = await bridge.sendGameThreadCmd(cmd, 25);
      // what the flags of the line say about this Sim: they explain a refusal (and label a surprising success)
      const flags = (res.ok || (res.refused && res.primitiveResult === 2))
        ? await flagNote((bridge.getState().sims || []).find(s => s.id === sim_id), object_id, action_id)
        : null;
      if (!res.ok) {
        return errText(flags && !flags.offered ? `${res.reason || 'Push failed'}. Here: ${flags.text} - the pie menu does not offer this line to that Sim.` : (res.reason || res.error || 'Push failed'), res);
      }
      return okJson({ ok: true, command: cmd, result: res.raw, ...(flags && !flags.offered ? { note: `Queued, although ${flags.text}: the pie menu does not offer this line to that Sim.` } : {}) });
    }

    case 'cancel_interaction': {
      const guardErr = assertControllableSim(args.sim_id);
      if (guardErr) return guardErr;
      const res = await bridge.sendCmd(`Cancel|${args.sim_id}|${args.queue_index}`, 10);
      if (!res.ok) return errText(res.error);
      return okJson({ ok: true, result: res.raw });
    }

    case 'cancel_current_interaction': {
      const guardErr = assertControllableSim(args.sim_id);
      if (guardErr) return guardErr;
      const r1 = await bridge.sendGameThreadCmd(`SetPData|${args.sim_id}|Priority|1`, 25);
      const r2 = await bridge.sendGameThreadCmd(`Push|${args.sim_id}|${args.sim_id}|33`, 25);
      if (!r2.ok) return errText(r2.reason || r2.error || 'Cancel push failed', { setPriority: r1, pushCancel: r2 });
      return okJson({ ok: true, setPriority: r1.raw, pushCancel: r2.raw });
    }

    case 'set_motive': {
      const guardErr = assertControllableSim(args.sim_id);
      if (guardErr) return guardErr;
      let mid = Number(args.motive);
      if (!Number.isInteger(mid)) {
        mid = MOTIVE_MAP[String(args.motive).toLowerCase().trim()];
      }
      if (!Number.isInteger(mid)) {
        return errText(`Unknown motive "${args.motive}". Valid names: ${Object.keys(MOTIVE_MAP).join(', ')}`);
      }
      const val = Math.max(-100, Math.min(100, Number(args.value)));
      const res = await bridge.sendCmd(`Motive|${args.sim_id}|${mid}|${val}`, 10);
      if (!res.ok) return errText(res.error);
      return okJson({ ok: true, result: res.raw });
    }

    case 'set_global': {
      if (SAFE_MODE && !SAFE_MODE_GLOBALS.includes(String(args.name))) {
        return errText(`Refused, nothing was sent to the game: safe mode is on, and a simulator global can be set by name only, and only ${SAFE_MODE_GLOBALS.slice(0, -1).join(', ')} or ${SAFE_MODE_GLOBALS.slice(-1)}: got ${JSON.stringify(args.name)}.`);
      }
      const gname = sanitizeArg(args.name);
      const res = await bridge.sendGameThreadCmd(`SetGlob|${gname}|${Math.trunc(args.value)}`, 25);
      if (!res.ok) return errText(res.error || 'SetGlob failed', res);
      return okJson({ ok: true, result: res.raw });
    }

    case 'get_global': {
      const gname = sanitizeArg(args.name);
      const res = await bridge.sendGameThreadCmd(`GetGlob|${gname}`, 25);
      if (!res.ok) return errText(res.error || 'GetGlob failed', res);
      return okJson({ ok: true, result: res.raw });
    }

    case 'show_notification': {
      const text = sanitizeArg(args.text);
      const res = await bridge.sendCmd(`Note|${text}`, 10);
      if (!res.ok) return errText(res.error);
      return okJson({ ok: true, result: res.raw });
    }

    case 'run_cheat': {
      const cmd = sanitizeArg(args.command);
      const res = await bridge.sendCmd(`Cheat|${cmd}`, 10);
      if (!res.ok) return errText(res.error);
      return okJson({ ok: true, result: res.raw });
    }

    case 'teleport_object': {
      const rot = Number.isInteger(args.rotation) ? args.rotation : 0;
      if (!Number.isInteger(args.object_id) || !Number.isFinite(args.x) || !Number.isFinite(args.y) || !Number.isInteger(args.level)) {
        return errText('Refused, nothing was sent to the game: object_id and level must be whole numbers, x and y numbers.');
      }
      const res = await bridge.sendCmd(`Teleport|${args.object_id}|${args.x}|${args.y}|${args.level}|${rot}`, 10);
      if (!res.ok) return errText(res.error);
      return okJson({ ok: true, result: res.raw });
    }

    // one of the console cheats the game knows, by name, with its value checked
    case 'cheat': {
      const name = String(args.name || '').trim().toLowerCase();
      const def = CONSOLE_CHEATS[name];
      if (!def) return errText(`Unknown cheat "${args.name}". The cheats of this server: ${Object.keys(CONSOLE_CHEATS).join(', ')}.`);
      let command;
      if (def.on) {
        const on = onOff(args.value);
        if (on === null) return errText(`Refused, nothing was sent to the game: the cheat "${name}" takes true or false (on/off), got ${JSON.stringify(args.value) ?? 'nothing'}.`);
        command = def.command(on);
      } else if (def.value) {
        const v = wholeNumber(args.value);
        if (v === null) return errText(`Refused, nothing was sent to the game: the cheat "${name}" takes ${def.value}, got ${JSON.stringify(args.value) ?? 'nothing'}.`);
        const [lo, hi] = CHEAT_LIMITS[name] || [-Infinity, Infinity];
        if (v < lo || v > hi) return errText(`Refused, nothing was sent to the game: the cheat "${name}" takes a value from ${lo} to ${hi}, got ${v}.`);
        const before0 = bridge.getState();
        command = def.command(v, before0.family ? String(before0.family.name || '').trim() : '');
        if (name === 'money' && !/(familyFunds\s\S+)/.test(command)) return errText('Refused, nothing was sent to the game: the family of the lot is not known, so its funds cannot be changed.');
      } else command = def.command();
      const before = bridge.getState();
      const res = await bridge.sendCmd(`Cheat|${command}`, 10);
      if (!res.ok) return errText(res.error || 'Cheat failed', res);
      const out = { ok: true, cheat: name, command, result: res.raw, text: def.text };
      if (def.selected) {
        const selected = before.family ? before.family.selectedSimId : null;
        const sim = (before.sims || []).find(s => s.id === selected);
        out.actsOn = sim ? { sim_id: sim.id, name: sim.name } : { sim_id: selected, note: 'no Sim of the lot has this id: the cheat may have done nothing' };
      }
      if (name === 'money') {
        // the report of the game is rewritten every 3 seconds: give it time, then read the funds again
        const funds0 = before.family ? before.family.funds : null;
        let funds1 = funds0;
        for (let i = 0; i < 24 && funds1 === funds0; i++) { await sleep(300); const st = bridge.getState(); funds1 = st.family ? st.family.funds : null; }
        out.funds = { before: funds0, after: funds1 };
        if (funds1 === funds0) out.note = 'The funds in the game\'s report did not change within 7 seconds: the cheat may not have run.';
      }
      return okJson(out);
    }

    // a field of a Sim written straight into the Sim, as the manipulators of the mods do
    case 'set_sim_data': {
      const simId = args.sim_id;
      if (!Number.isInteger(simId)) return errText(`Refused, nothing was sent to the game: "sim_id" must be a whole number, got ${JSON.stringify(args.sim_id) ?? 'nothing'}.`);
      const f = simDataField(args.field);
      if (!f) return errText(`Refused, nothing was sent to the game: "${args.field}" is not one of the fields a cheater may write (the stage of life, the family and the NPC flags would break the Sim). The fields: ${SIM_DATA_FIELDS.map(x => x.field).join('; ')}.`);
      const v = wholeNumber(args.value);
      if (v === null) return errText(`Refused, nothing was sent to the game: "value" must be a whole number, got ${JSON.stringify(args.value) ?? 'nothing'}.`);
      if (f.min !== undefined && (v < f.min || v > f.max)) return errText(`Refused, nothing was sent to the game: "${f.field}" takes a value from ${f.min} to ${f.max}, got ${v}.`);
      const guardErr = assertControllableSim(simId);
      if (guardErr) return guardErr;
      const cmd = `SetPData|${simId}|${f.field}|${v}`;
      const res = await bridge.sendGameThreadCmd(cmd, 25);
      if (!res.ok) return errText(res.reason || res.error || 'SetPData failed', res);
      return okJson({ ok: true, command: cmd, field: f.field, kind: f.kind, result: res.raw });
    }

    // the relationship A holds towards B, written with the game's own SetNeighborRelationship
    case 'set_relationship': {
      const a = args.sim_a, b = args.sim_b, nb = args.neighbor_b;
      if (!Number.isInteger(a)) return errText(`Refused, nothing was sent to the game: "sim_a" must be a whole number, got ${JSON.stringify(args.sim_a) ?? 'nothing'}.`);
      if ((b === undefined) === (nb === undefined)) return errText('Refused, nothing was sent to the game: give either sim_b (the other Sim is on the lot) or neighbor_b (not on the lot), not both.');
      if (b !== undefined && !Number.isInteger(b)) return errText('Refused, nothing was sent to the game: "sim_b" must be a whole number.');
      if (nb !== undefined && !Number.isInteger(nb)) return errText('Refused, nothing was sent to the game: "neighbor_b" must be a whole number.');
      const st = bridge.getState();
      const simA = (st.sims || []).find(s => s.id === a);
      if (!simA) return errText(`Refused, nothing was sent to the game: ${a} is not a Sim on the lot (read get_game_state again).`);
      let nidB = nb, nameB = nb !== undefined ? `neighbor ${nb}` : '';
      if (b !== undefined) {
        const simB = (st.sims || []).find(s => s.id === b);
        if (!simB) return errText(`Refused, nothing was sent to the game: ${b} is not a Sim on the lot; for a Sim elsewhere give neighbor_b.`);
        nidB = simB.neighborId; nameB = simB.name;
      }
      if (nidB === simA.neighborId) return errText('Refused, nothing was sent to the game: a relationship goes from one Sim to another.');
      const range = (v, what) => { const n = wholeNumber(v); if (n === null || n < -100 || n > 100) return null; return n; };
      const ltr = args.ltr === undefined ? null : range(args.ltr, 'ltr');
      if (args.ltr !== undefined && ltr === null) return errText('Refused, nothing was sent to the game: "ltr" must be a whole number from -100 to 100.');
      const str = args.str === undefined ? null : range(args.str, 'str');
      if (args.str !== undefined && str === null) return errText('Refused, nothing was sent to the game: "str" must be a whole number from -100 to 100.');
      const REL_MARKS = { crush: 'Crush', love: 'Love', going_steady: 'GoingSteady', engaged: 'Engaged', marry: 'Married', enemy: 'Enemy' };
      const marks = (list, what) => {
        if (list === undefined) return [];
        if (!Array.isArray(list) || list.some(x => !REL_MARKS[String(x).toLowerCase()])) return null;
        return list.map(x => REL_MARKS[String(x).toLowerCase()]);
      };
      const set = marks(args.set, 'set'), clear = marks(args.clear, 'clear');
      if (set === null || clear === null) return errText('Refused, nothing was sent to the game: set and clear are lists of "crush", "love", "going_steady", "engaged", "marry", "enemy".');
      if (ltr === null && str === null && !set.length && !clear.length) return errText('Refused, nothing was sent to the game: nothing to do - give ltr, str, set or clear.');
      const cmds = [];
      if (ltr !== null) cmds.push(`SetRel|${simA.neighborId}|${nidB}|LTR|${ltr}`);
      if (str !== null) cmds.push(`SetRel|${simA.neighborId}|${nidB}|STR|${str}`);
      for (const m of set) cmds.push(`RelFlag|${simA.neighborId}|${nidB}|${m}|1`);
      for (const m of clear) cmds.push(`RelFlag|${simA.neighborId}|${nidB}|${m}|0`);
      const results = [];
      for (const cmd of cmds) {
        const res = await bridge.sendGameThreadCmd(cmd, 25);
        const tail = String(res.raw || res.reason || res.error || '').split('\n').pop().replace(/^result: /, '');
        results.push({ command: cmd, ok: Boolean(res.ok), result: tail });
        if (!res.ok) break;
      }
      const done = results.filter(r => r.ok).map(r => r.result);
      return okJson({ ok: results.every(r => r.ok), from: { id: simA.id, name: simA.name }, to: { name: nameB, neighborId: nidB }, results, note: done.length ? `${simA.name} → ${nameB}: ${done.join('; ')}. The next get_game_state (3 seconds) carries it.` : 'Nothing reached the game.' });
    }

    // the lines of the cheat objects that change a Sim itself (the game's own trees, run in the Sim's context)
    case 'cheat_sim': {
      const action = String(args.action || '').trim().toLowerCase();
      const simId = args.sim_id;
      if (!Number.isInteger(simId)) return errText(`Refused, nothing was sent to the game: "sim_id" must be a whole number, got ${JSON.stringify(args.sim_id) ?? 'nothing'}.`);
      const st = bridge.getState();
      const sim = (st.sims || []).find(s => s.id === simId);
      if (!sim) return errText(`Refused, nothing was sent to the game: ${simId} is not a Sim on the lot (read get_game_state again).`);
      // one command of the game thread, answered with the last line of its result
      const gt0 = async command => { const res = await bridge.sendGameThreadCmd(command, 25); return res.ok ? String(res.raw || '').split('\n').pop().replace(/^result: /, '') : `ERROR ${res.reason || res.error}`; };
      const runSteps = async steps => {
        const results = [];
        for (const step of steps) {
          if (typeof step === 'string') results.push({ command: step, result: await gt0(step) });
          else {
            const r = await runTreeInSim(step.tree, simId, step.p || [0, 0, 0, 0], step.guid ? parseGuid(step.guid) : 0, sim.name);
            results.push(r.ok ? { tree: step.tree, ran: true, returned: r.returned } : { tree: step.tree, ran: false, note: r.note || r.error });
            if (!r.ok) break;
          }
        }
        return results;
      };
      const m = /^([a-z]+)_(vampire|witch|plantsim|zombie|werewolf)$/.exec(action);
      if (m) {
        const verb = m[1], creature = m[2], c = CREATURES[creature];
        if (STAGES.indexOf(sim.lifeStage) < STAGES.indexOf(c.min)) return errText(`Refused, nothing was sent to the game: the game makes ${creature}s from ${c.min}s and older, and ${sim.name} is a ${sim.lifeStage} (a younger Sim would get the state and a broken panel - seen in play on 2026-12-22).`);
        const guardErr = assertControllableSim(simId);
        if (guardErr) return guardErr;
        let steps;
        if (verb === 'become') steps = [c.flagOnly ? `SetPFlag|${simId}|${c.flag}|1` : { tree: c.become.name }];
        else if (c.cure === 'manual') steps = [{ tree: 'Plantsim - Disable Unused Motives for Plantsim', p: [1] }, `SetPFlag|${simId}|${c.flag}|0`, { tree: 'Witch - Refresh Clothing and Skins' }, { tree: 'Memory - Cure Plantmanism', p: [sim.neighborId, sim.neighborId], guid: '0x121405F9' }];
        else steps = [...(c.cure ? [{ tree: c.cure.name, guid: c.cure.guid }] : []), `SetPFlag|${simId}|${c.flag}|0`, ...(creature === 'werewolf' ? [`SetPFlag|${simId}|Lycanthropy - Active|0`] : [])];
        const results = await runSteps(steps);
        const flag = await gt0(`GetPFlag|${simId}|${c.flag}`);
        const isNow = /-> true/.test(flag);
        return okJson({ ok: isNow === (verb === 'become'), action, sim: sim.name, isNow, results, note: isNow === (verb === 'become') ? `${sim.name} is ${verb === 'become' ? 'now' : 'no longer'} a ${creature}.${creature === 'vampire' && verb === 'become' ? ' Vampires burn in the sun: keep the Sim indoors by day.' : ''}` : `${sim.name}: the steps were sent, but the game says ${flag}.` });
      }
      // A technical NPC - the maid, a delivery, *NPC - Penguin, and the ghost of a dead Sim at its urn (seen on
      // 2026-12-22 with Person Type 1) - is never made selectable or moved in: one that gets a portrait breaks.
      // The controller's script refuses it a second time (RunTreeInSim for a technical NPC).
      if (action === 'make_selectable' || action === 'make_unselectable' || action === 'move_in') {
        if (sim.role === 'npc') return errText(`Refused, nothing was sent to the game: ${sim.name} is a technical NPC (Person Type=${sim.personType}, NPC Type=${sim.npcType}), not a Sim of a family. Making a technical NPC selectable, or moving it in, breaks it.`);
      }
      if (action === 'make_selectable' || action === 'make_unselectable') {
        const r = await runTreeInSim(action === 'make_selectable' ? 'Selectable: Set' : 'Selectable: Unselect Sim', simId, [simId, 0, 0, 0], 0, sim.name);
        let note;
        if (!r.ok) note = r.note || r.error;
        else if (action === 'make_unselectable') note = `${sim.name} is not selectable any more.${sim.role === 'household' ? ' A member of the household without a portrait stays in the family.' : ''}`;
        // the portrait alone changes nothing for a visitor: the Sim still belongs to another family, and the controller gives orders to the active family only
        else note = sim.role === 'household_unselectable'
          ? `${sim.name} has the portrait back: a member of the household, and the bridge gives it orders (get_game_state shows it controllable within 3 seconds).`
          : `${sim.name} has a portrait in the panel now, but still belongs to another family (number ${sim.familyId}): the bridge gives the Sim no orders until move_in makes it a member of the household.`;
        return okJson({ ok: r.ok, action, sim: sim.name, ...(r.ok ? { ran: true, returned: r.returned } : {}), note });
      }
      if (action === 'move_in') {
        if (st.family && sim.familyId === st.family.id) return errText(`Refused, nothing was sent to the game: ${sim.name} is a member of the household already.${sim.role === 'household_unselectable' ? ' For the portrait back: make_selectable.' : ''}`);
        const results = await runSteps([{ tree: 'Selectable: Set', p: [simId, 0, 0, 0] }, { tree: 'Move In - Normal' }]);
        const failed = results.find(x => x.ran === false);
        return okJson({ ok: !failed, action, sim: sim.name, results, note: failed ? `Not moved in: "${failed.tree}" did not run - ${failed.note}` : `"Move In - Normal" ran for ${sim.name}: the game moves the Sim into the household with the funds of the Sim's family. The next get_game_state (3 seconds) shows the Sim as controllable.` });
      }
      if (action === 'set_aspiration') {
        const flagNo = ASPIRATIONS[String(args.value || '').trim().toLowerCase()];
        if (!flagNo) return errText(`Refused, nothing was sent to the game: "value" must be an aspiration - ${Object.keys(ASPIRATIONS).join(', ')} - got ${JSON.stringify(args.value) ?? 'nothing'}.`);
        if (sim.lifeStage === 'baby' || sim.lifeStage === 'toddler' || sim.lifeStage === 'child') return errText(`Refused, nothing was sent to the game: children have the "grow up" aspiration until they are teens; ${sim.name} is a ${sim.lifeStage}.`);
        const guardErr = assertControllableSim(simId);
        if (guardErr) return guardErr;
        const score = Math.max(-100, Math.min(100, Math.round(Number(sim.aspiration && sim.aspiration.score) || 0)));
        const r = await runTreeInSim('Aspiration - Cheat', simId, [flagNo, score, 0, 0], 0, sim.name);
        return okJson({ ok: r.ok, action, sim: sim.name, aspiration: String(args.value).trim().toLowerCase(), ...(r.ok ? { ran: true, returned: r.returned, note: `The aspiration of ${sim.name} is set the way the game's own debug menu does it (the score stays at ${score}); the wants are rolled anew - get_sim_wants shows them.` } : { note: r.note || r.error }) });
      }
      return errText(`Refused, nothing was sent to the game: unknown action "${action}".`);
    }

    // the next stage of life now: the Sim's own "Grow Up"
    case 'age_up': {
      const simId = args.sim_id;
      if (!Number.isInteger(simId)) return errText(`Refused, nothing was sent to the game: "sim_id" must be a whole number, got ${JSON.stringify(args.sim_id) ?? 'nothing'}.`);
      const guardErr = assertControllableSim(simId);
      if (guardErr) return guardErr;
      const sim = bridge.getState().sims.find(s => s.id === simId);
      if (sim.lifeStage === 'elder') return errText('Refused, nothing was sent to the game: for an elder "Grow Up" is death by old age. The server does not do that; the player can.');
      const menu = await catalog.lookupPersonActions();
      const line = (menu.actions || []).find(a => /^Grow Up$/i.test(String(a.name).trim()) && !a.hidden && !a.debug_only && !a.unnamed);
      if (!line) return errText('Refused, nothing was sent to the game: the Sim\'s menu has no "Grow Up" line in this game.');
      if (Array.isArray(line.ages) && line.ages.length && !line.ages.includes(sim.lifeStage)) return errText(`Refused, nothing was sent to the game: "Grow Up" is flagged for ${line.ages.join(', ')}, and ${sim.name} is a ${sim.lifeStage}.`);
      const cmd = `Push|${simId}|${simId}|${line.action_id}`;
      // "Grow Up" is no forced transition: the game drops it while the Sim still has days of this stage (seen in play
      // on 2026-12-22: pushed three times, each time taken off the queue), so the days are spent first, as a birthday does
      const days = await bridge.sendGameThreadCmd(`SetPData|${simId}|Age Days Left|0`, 25);
      if (!days.ok) return errText(days.reason || days.error || 'SetPData failed', days);
      const res = await bridge.sendGameThreadCmd(cmd, 25);
      if (!res.ok) return errText(res.reason || res.error || 'Push failed', res);
      const next = { baby: 'toddler', toddler: 'child', child: 'teen', teen: 'adult', adult: 'elder' }[sim.lifeStage];
      return okJson({ ok: true, command: cmd, daysLeft: days.raw, result: res.raw, note: `"Grow Up" queued on ${sim.name} after the days left in this stage were set to 0: the game makes the transition to ${next || 'the next stage'} as it does when the time comes (about half a minute with its cinematic; wait and look). It cannot be taken back; the state shows the new lifeStage then.` });
    }

    // a global function of the game, by name, in the game's script thread - only when the server was started for it
    case 'run_game_function': {
      if (!ALLOW_GAME_FUNCTIONS) return errText('Refused, nothing was sent to the game: running game functions by name is switched off. Start the server with SIMS2_ALLOW_GAME_FUNCTIONS=1 (or --allow-functions) to allow it. From the controller\'s script thread, where this runs, it was tried in play on 2026-12-22 without a crash; the per-frame callback of the bridge is never used for it (it crashed the game twice).');
      const name = sanitizeArg(args.name);
      if (!name) return errText('Refused, nothing was sent to the game: "name" is needed - the name of a global function of the game (list_game_functions lists them).');
      if (GAME_FUNCTION_NEVER.test(name)) return errText(`Refused, nothing was sent to the game: "${name}" is one of the functions that kill, break or delete - judged by its name, as a whole word. The server does not run those.`);
      const asSim = args.as_sim === true;
      // with a GUID the tree is a private one of that object type (the game's own cures are such): the game answers false when it has none
      let guid = 0;
      if (args.guid !== undefined && args.guid !== null && args.guid !== '') {
        if (!asSim) return errText('Refused, nothing was sent to the game: "guid" goes with as_sim = true - a tree of another object type is run in the context of the Sim.');
        guid = parseGuid(args.guid);
        if (!(guid > 0)) return errText(`Refused, nothing was sent to the game: "guid" must be the GUID of an object type (a decimal or 0xHEX number), got ${JSON.stringify(args.guid)}.`);
      }
      const fn = guid ? null : (await catalog.gameFunctions()).byName.get(name.toLowerCase());
      if (!guid && !fn) return errText(`Refused, nothing was sent to the game: "${name}" is not the name of a global function of this game. list_game_functions finds them by part of the name.`);
      const objectId = wholeNumber(args.object_id);
      if (objectId === null) return errText(`Refused, nothing was sent to the game: "object_id" must be a whole number, got ${JSON.stringify(args.object_id) ?? 'nothing'}.`);
      const params = [args.p0, args.p1, args.p2, args.p3].map(p => p === undefined ? 0 : wholeNumber(p));
      if (params.some(p => p === null)) return errText('Refused, nothing was sent to the game: p0 to p3 must be whole numbers.');
      const st = bridge.getState();
      const sim = (st.sims || []).find(s => s.id === objectId);
      if (sim) {
        const guardErr = assertControllableSim(objectId);
        if (guardErr) return guardErr;
      } else if (asSim || !(bridge.getObjects().objects || []).some(o => o.id === objectId)) {
        return errText(`Refused, nothing was sent to the game: object ID ${objectId} is ${asSim ? 'not a Sim on the lot, and as_sim needs a Sim (read get_game_state again)' : 'neither a Sim nor an object of the lot (read list_objects again)'}.`);
      }
      const fnInfo = { name: fn ? fn.name : name, ...(fn ? { id: `0x${fn.inst.toString(16).toUpperCase()}` } : {}), ...(guid ? { guid: `0x${guid.toString(16).toUpperCase()}` } : {}) };
      if (!asSim) {
        const cmd = `RunTree|${name}|${objectId}|${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
        const res = await bridge.sendGameThreadCmd(cmd, 25);
        if (!res.ok) return errText(res.reason || res.error || 'RunTree failed', res);
        const returned = /\-> ok (true|false|error .*)$/.exec(String(res.raw || ''));
        return okJson({ ok: true, command: cmd, function: fnInfo, mode: 'from the controller', ...(returned ? { returned: returned[1] } : {}), result: res.raw, note: 'Run from the controller: the tree sees the object of object_id as its Stack Object and the four parameters; "My" in it is the controller, not the object. A function that reads My (My person data, "Am I ...?") answers false or does nothing - run those with as_sim = true. Whether it did what you meant, the next look at the state tells.' });
      }
      // as the Sim: the private tree "Sub - In Sim Stack" of the controller starts "LLM Bridge - In Sim" in the stack of the Sim
      const r = await runTreeInSim(name, objectId, params, guid, sim.name);
      if (!r.ok) return okJson({ ok: false, ...r, function: fnInfo, mode: 'as the Sim' });
      return okJson({ ...r, function: fnInfo, mode: 'as the Sim', sim: sim.name, returned: r.returned, note: `Run in the script context of ${sim.name} ("My" is the Sim), the way the cheat objects let a Sim become a vampire, get pregnant, marry. The next look at the state tells what changed.` });
    }

    case 'list_game_functions': {
      const fns = await catalog.gameFunctions();
      const q = args.query ? String(args.query).trim().toLowerCase() : '';
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 400) : 60;
      const matched = fns.list.filter(f => !q || f.name.toLowerCase().includes(q));
      return okJson({
        total: fns.list.length,
        matched: matched.length,
        shown: Math.min(matched.length, limit),
        ...(ALLOW_GAME_FUNCTIONS ? {} : { note: 'run_game_function is switched off in this server (SIMS2_ALLOW_GAME_FUNCTIONS=1 or --allow-functions switches it on).' }),
        recipes: GAME_FUNCTION_RECIPES,
        functions: matched.slice(0, limit).map(f => ({ id: `0x${f.inst.toString(16).toUpperCase()}`, name: f.name, ...(GAME_FUNCTION_NEVER.test(f.name) ? { refused: GAME_FUNCTION_REFUSED } : {}) })),
      });
    }

    case 'bridge_status': {
      const out = {
        bridgeDir: BRIDGE_DIR,
        gameRoot: GAME_ROOT,
        gameRootFound: Boolean(GAME_ROOT),
        safeMode: SAFE_MODE ? { on: true, notOffered: SAFE_MODE_TOOLS, globals: SAFE_MODE_GLOBALS, debugLines: 'refused' } : { on: false },
        gameFunctions: ALLOW_GAME_FUNCTIONS,
        cheats: SAFE_MODE ? [] : Object.keys(CONSOLE_CHEATS),
      };
      if (args.reload_scripts) {
        out.reload = await bridge.reloadScripts(10);
      }
      const st = bridge.getState();
      out.gameRunning = Boolean(st.gameRunning);
      out.stateAgeSeconds = st.stateAgeSeconds;
      out.paused = st.clock ? st.clock.paused : null;
      out.freeWill = st.clock ? st.clock.freeWill : null;
      out.loader = (bridge.readRaw('loader.txt') || '').trim();
      // threadError: an error of the controller's thread that is not over (nothing of the game thread answered
      // since it was written, and a Ping is not answered now); one that is over is lastThreadError
      Object.assign(out, await threadErrorNow());
      // both sides of the protection against a command left behind: the clock the scripts in the game have
      // (with one they refuse a command older than their limit themselves) and what was thrown away here
      out.commandClock = bridge.commandClock();
      out.staleCommandsDiscarded = bridge.discarded;
      out.actionCatalog = catalog.stats();

      const objs = (await objectsNow('never')).data;
      const ctrl = (objs.objects || []).find(o => o.name === 'Controller - LLM Bridge');
      if (ctrl && out.gameRunning) {
        out.controllerObjectId = ctrl.id;
        const dumpRes = await bridge.sendCmd(`DumpObj|${ctrl.id}`, 8);
        if (dumpRes.ok) {
          const dumpTxt = bridge.readRaw('dump.txt') || '';
          const am = /^attributes:\s*(.*)$/m.exec(dumpTxt);
          if (am) out.controllerAttributes = am[1].trim();
        }
      } else {
        out.controllerObjectId = ctrl ? ctrl.id : null;
      }
      return okJson(out);
    }

    default:
      return errText(`Unknown tool: ${name}`);
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = params && params.protocolVersion ? params.protocolVersion : '2024-11-05';
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      // in safe mode the tools it does not allow are not even listed; nor is run_game_function while it is switched off
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS.filter(t => !(SAFE_MODE && SAFE_MODE_TOOLS.includes(t.name)) && !(!ALLOW_GAME_FUNCTIONS && t.name === 'run_game_function')) } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      const result = await handleTool(toolName, toolArgs);
      send({ jsonrpc: '2.0', id, result });
      return;
    }

    if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'prompts/list') {
      send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err && err.message ? err.message : String(err) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: ' + err.message } });
    return;
  }
  handleRequest(parsed);
});

// When the server goes away, commands still waiting for the game are taken back (see bridge_client.js).
rl.on('close', () => { bridge.discardPending(); });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { bridge.discardPending(); process.exit(0); });
}
