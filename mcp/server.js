#!/usr/bin/env node
// Model Context Protocol (MCP) stdio server for The Sims 2 Legacy Collection.
// Talks to the live game through TS2-Extender + llm_bridge_controller.package (<userDir>/llm_bridge)
// and resolves pie-menu interaction IDs directly from Sims 2 TTAB/TTAs game packages.
// Zero external npm dependencies (Node.js built-ins + ../tools/*).
'use strict';

const readline = require('readline');
const path = require('path');
const { BridgeClient, MOTIVE_MAP } = require('./bridge_client');
const { ActionCatalog } = require('./catalog');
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

// A command left in the folder by an earlier session (the game did not answer it) must not be the first
// thing the game does when it is started: throw such leftovers away before anything else happens.
bridge.sweepStaleCommands('server start');
// Where every object definition of the game and of Downloads was read last is read once, in the background.
catalog.warmUp();

const SERVER_INFO = {
  name: 'sims2-mcp',
  version: '0.3.6',
};

// The list of objects is a snapshot the game wrote when the lot was loaded or when somebody last asked for it.
// Whatever was bought, born or arrived since then is not in it, so a snapshot older than this is asked for again
// (one command to the game, a fraction of a second) before it is used.
const OBJECTS_MAX_AGE_MS = 15000;

const TOOLS = [
  {
    name: 'get_game_state',
    description: 'Read live state of the currently loaded Sims 2 lot: clock, speed, pause/free-will status, active family & funds, lotHealth (fires, broken objects, dirty plumbing/appliances, dirty dishes/spoiled food, puddles, weeds, roaches, bills, clutter, fridge food units, vehicles), every Sim (id, name, lifeStage, location, motives, skills, personality, current interaction, queue), and relationships. lifeStage is the stage of life (baby, toddler, child, teen, adult, elder); age is the game\'s code for it (1, 2, 3, 16, 19, 51), not a number of days. The state is refreshed every 3 seconds of real time whatever the game speed is, so the faster the game runs the more often it has to be read: a lot can happen between two calls.',
    inputSchema: {
      type: 'object',
      properties: {},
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
    description: 'Look up pie-menu interactions (action_id + English name) for an object or Sim from Sims 2 TTAB/TTAs tables (including PersonGlobals for Sims and semiGlobal fallback for CC objects). Provide either object_id (from list_objects) or guid (decimal or 0xHEX). The object list is refreshed when it is old, and once more if the object_id is still missing. Custom content counts before the game\'s own packages, as in the game (a default replacement wins; the pie menu may still come from the game\'s package). Every line comes with ages (the stages of life it is flagged for: baby, toddler, child, teen, adult, elder) and, for the animals, pets: the game refuses a push for a Sim outside them. Lines with hidden: true are not pie-menu entries (a choice of a menu, an internal state, the target Sim\'s part): push their parent instead, usually with p0 = the chosen Sim. Comes with "hint"/"hints" for the things a model tends to misread: a puddle (Mop Up; the rest is for pets), a dish (Clean Up), a phone (Call opens a menu on the player\'s screen), a crib and a fridge (how to put a baby or toddler to bed and to feed it), a bed (no babies or toddlers).',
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
    description: 'Queue a pie-menu interaction for a Sim on a target object (runs safely inside the game script thread via Controller - LLM Bridge). Only works while the game is unpaused (a paused game can only be unpaused by the player). Check the line\'s ages in get_object_actions first: the game refuses it for a Sim of another stage of life, and the error then says so. For Fridge food actions (Have a Snack / Have Meal / Serve Meal), pass p0 = object_id of a category-40 Food Menu item (from list_objects(category=40)). For a baby or toddler the older Sim is the one who acts: crib 0 "Put To Bed" with p0 = the child\'s Sim id, fridge 10 "Baby Bottle" (a toddler) or 4 "Feed Baby" (a baby) with p0 = the child\'s Sim id; a toddler cannot use a bed. Lines marked hidden in get_object_actions are not pie-menu entries. With free will on, the game sometimes drops a queued interaction a few seconds later: check the Sim\'s queue afterwards, or switch free will off with set_global ("Free Will", 0).',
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
    description: 'Directly set a Sim motive value (-100 to 100). Motive can be a name (Energy, Comfort, Hunger, Hygiene, Bladder, Environment, Social, Fun, Mood) or numeric motive ID.',
    inputSchema: {
      type: 'object',
      properties: {
        sim_id: { type: 'integer', description: 'Sim object ID.' },
        motive: { type: 'string', description: 'Motive name (Hunger, Energy, Bladder, Hygiene, Comfort, Social, Fun, Environment, Mood) or numeric ID.' },
        value: { type: 'number', description: 'Target value from -100 to 100.' },
      },
      required: ['sim_id', 'motive', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_global',
    description: 'Write a Sims 2 SimulatorGlobal (runs in game thread, unpaused). Useful for toggling "Free Will" (0/1), "Speed" (1/2/3), etc.',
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
    description: 'Execute a Sims 2 cheat console command (e.g. "kaching", "maxmotives", "boolProp testingCheatsEnabled true").',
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
    name: 'teleport_object',
    description: 'Move a Sim or object to a specific tile coordinate on the lot.',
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
    description: 'Check bridge health, controller object loop counters (attributes 0..2), the stale-command protection of both sides (commandClock: the clock the bridge scripts in the game have; staleCommandsDiscarded: leftovers thrown away here), the state of the action catalog, and optionally hot-reload Lua bridge scripts.',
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
  if (lotObj.isPerson) info = catalog.lookupPersonActions();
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

async function handleTool(name, args = {}) {
  switch (name) {
    case 'get_game_state': {
      return okJson(bridge.getState());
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
        info = catalog.lookupPersonActions();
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

      let actions = args.include_debug ? info.actions : info.actions.filter(a => !a.debug_only);
      if (args.query) {
        let re = null;
        try { re = new RegExp(args.query, 'i'); } catch { re = null; }
        const qLower = String(args.query).toLowerCase();
        actions = actions.filter(a => (re ? re.test(a.name) : a.name.toLowerCase().includes(qLower)));
      }
      const hints = hintsFor(lotObj ? lotObj.name : info.name, info.actions, info);
      return okJson({
        ...(refreshed ? { note: 'The object was not in the list; the list was refreshed from the game to find it.' } : {}),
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
        source: info.source,
        ...(info.hint ? { hint: info.hint } : {}),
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

    case 'bridge_status': {
      const out = { bridgeDir: BRIDGE_DIR, gameRoot: GAME_ROOT, gameRootFound: Boolean(GAME_ROOT) };
      if (args.reload_scripts) {
        out.reload = await bridge.reloadScripts(10);
      }
      const st = bridge.getState();
      out.gameRunning = Boolean(st.gameRunning);
      out.stateAgeSeconds = st.stateAgeSeconds;
      out.paused = st.clock ? st.clock.paused : null;
      out.freeWill = st.clock ? st.clock.freeWill : null;
      out.loader = (bridge.readRaw('loader.txt') || '').trim();
      out.threadError = (bridge.readRaw('thread_error.txt') || '').trim() || null;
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
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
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
