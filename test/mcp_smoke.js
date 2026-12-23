// Smoke test of the Sims 2 MCP server over real stdio JSON-RPC, against a COPY of the bridge reports folder
// (nothing is sent to the real game folder). Read-only towards the game and the workspace.
// Needs state.txt and objects.txt written once by a running game (any family: ids are taken from the files).
// usage: node mcp_smoke.js <mcpDir> <liveBridgeDir> <workDir>
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// as on the command line they may be relative ("mcp"): every require and spawn below needs absolute paths
const [mcpDir, liveBridge, work] = process.argv.slice(2).map(p => p && path.resolve(p));
if (!mcpDir || !liveBridge || !work) { console.log('usage: node mcp_smoke.js <mcpDir> <liveBridgeDir> <workDir>'); process.exit(1); }
for (const f of ['state.txt', 'objects.txt']) if (!fs.existsSync(path.join(liveBridge, f))) { console.log(`${f} is missing in ${liveBridge}: start the game on a lot once.`); process.exit(2); }

const tmp = path.join(work, 'mcpbridge');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
for (const f of ['state.txt', 'objects.txt']) fs.copyFileSync(path.join(liveBridge, f), path.join(tmp, f));
const age = (file, secondsAgo) => { const t = new Date(Date.now() - secondsAgo * 1000); fs.utimesSync(file, t, t); };

const child = spawn(process.execPath, [path.join(mcpDir, 'server.js')], { env: { ...process.env, SIMS2_BRIDGE_DIR: tmp }, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', nextId = 1, failed = 0, nonJson = 0, passed = 0;
const pending = new Map();
const stderr = [];
child.stderr.on('data', d => stderr.push(String(d)));
child.stdout.on('data', d => {
  buf += String(d);
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (err) { nonJson++; console.log('  !! NON-JSON LINE ON STDOUT: ' + line.slice(0, 120)); continue; }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
function rpc(method, params) {
  const id = nextId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ timeout: true }); } }, 30000).unref();
  });
}
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
function tool(name, args) { return rpc('tools/call', { name, arguments: args || {} }); }
function textOf(res) { return res && res.result && res.result.content && res.result.content[0] ? res.result.content[0].text : JSON.stringify(res); }
function dataOf(res) { const t = textOf(res); try { return JSON.parse(t); } catch (err) { return { _text: t }; } }
function brief(o, n) { const s = typeof o === 'string' ? o : JSON.stringify(o) ?? String(o); return s.length > n ? s.slice(0, n) + ' …' : s; }
const isErr = res => Boolean(res && res.result && res.result.isError);
const check = (label, cond, detail) => { if (cond) passed++; else failed++; console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`); };

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  check('initialize -> serverInfo', init.result && init.result.serverInfo && init.result.serverInfo.name === 'sims2-mcp', brief(init.result && init.result.serverInfo));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const ping = await rpc('ping', {});
  check('ping', ping.result && Object.keys(ping.result).length === 0);
  const list = await rpc('tools/list', {});
  const names = list.result.tools.map(t => t.name);
  const EXPECTED = ['get_game_state', 'wait', 'get_sim_wants', 'get_sim_memories', 'list_objects', 'get_object_actions', 'push_interaction', 'cancel_interaction', 'cancel_current_interaction', 'set_motive', 'set_global', 'get_global', 'show_notification', 'run_cheat', 'cheat', 'set_sim_data', 'set_relationship', 'cheat_sim', 'age_up', 'list_game_functions', 'teleport_object', 'bridge_status'];
  check(`tools/list -> ${EXPECTED.length} tools (run_game_function only while the server is started for it)`, names.length === EXPECTED.length && EXPECTED.every(n => names.includes(n)) && !names.includes('run_game_function'), names.join(', '));
  const dup = names.filter((x, i) => names.indexOf(x) !== i);
  check('tool names unique', dup.length === 0, dup.join(','));
  const noSchema = list.result.tools.filter(t => !t.inputSchema || !t.description).map(t => t.name);
  check('every tool has a description and a schema', noSchema.length === 0, noSchema.join(','));
  const reqOk = list.result.tools.every(t => !t.inputSchema.required || t.inputSchema.required.every(r => t.inputSchema.properties && t.inputSchema.properties[r]));
  check('required fields exist in schemas', reqOk);


  const st = dataOf(await tool('get_game_state'));
  check('get_game_state parses the real state.txt', st.clock && Array.isArray(st.sims) && st.family, `clock ${st.clock && st.clock.time} paused=${st.clock && st.clock.paused} freeWill=${st.clock && st.clock.freeWill} family="${st.family && st.family.name}" funds=${st.family && st.family.funds}`);
  console.log('       sims: ' + st.sims.map(s => `${s.id} "${s.name}" ${s.role} controllable=${s.controllable} hunger=${s.motives.Hunger} energy=${s.motives.Energy} cur="${s.currentInteraction}"`).join('\n             '));
  const missing = new Set();
  for (const s of st.sims) for (const grp of ['motives', 'skills', 'personality', 'hobbies', 'interests', 'aspiration']) for (const [k, v] of Object.entries(s[grp] || {})) { if (grp === 'hobbies' && k === 'enthusiasm') { for (const [k2, v2] of Object.entries(v)) if (v2 === null) missing.add(`${s.id}: hobbies.enthusiasm.${k2}`); } else if (v === null || v === undefined) missing.add(`${s.id}: ${grp}.${k}`); }
  console.log(`       fields the game did not give (null): ${missing.size ? [...missing].join('; ') : 'none'}`);
  console.log('       lotHealth buckets: ' + Object.keys(st.lotHealth || {}).map(k => `${k}=${st.lotHealth[k].length}`).join(' ') + (st.relationships.length ? `; relationships ${st.relationships.length}` : ''));

  const all = dataOf(await tool('list_objects', { limit: 2000, include_hidden: true }));
  const objects = all.objects || [];
  const fridge = objects.find(o => /^Fridge/.test(o.name));
  const person = objects.find(o => o.isPerson);
  const phone = objects.find(o => /^Phone - Base|^Phone - Wall|^Phone - Sit/.test(o.name));
  const query = fridge ? dataOf(await tool('list_objects', { query: 'Fridge' })) : { objects: [] };
  check('list_objects query', Boolean(fridge) && query.objects.length > 0 && query.objects.every(o => o.name.toLowerCase().includes('fridge')), brief(query.objects.map(o => `${o.id} ${o.name} food=${o.foodUnits}`), 200) || '(no fridge on this lot)');
  const menu = dataOf(await tool('list_objects', { category: 40 }));
  console.log(`       category 40 (food menu): matched ${menu.matched}: ` + brief(menu.objects.map(o => `${o.id} ${o.name}`), 240));
  const def = dataOf(await tool('list_objects'));
  check('list_objects default hides room=-1', def.objects.every(o => o.room !== -1), `shown ${def.shown} of ${def.matched} (lot ${def.totalOnLot}), snapshot ${def.ageSeconds}s old`);
  check('list_objects tells the age of its snapshot', typeof def.ageSeconds === 'number');
  check('list_objects says whether it refreshed (it cannot while the game is away: the snapshot is given as it is)', def.refreshed === false && typeof def.refreshError === 'string', brief({ refreshed: def.refreshed, refreshError: def.refreshError }, 160));
  const puddle = objects.find(o => /^Puddle/.test(o.name));
  if (puddle) { const k = dataOf(await tool('list_objects', { query: 'Puddle' })); check('a puddle is marked kind "puddle"', k.objects.length > 0 && k.objects.every(o => o.kind === 'puddle')); }

  const toolsDir = path.join(mcpDir, '..', 'tools');
  const { findGameRoot, gamePackages, userDir } = require(path.join(toolsDir, 'paths.js'));
  const gameRoot = findGameRoot();
  // several fridges may stand on the lot and the menu of one of them may be unknown: the first that answers counts
  let fr = null, frFor = null;
  const frErrors = [];
  for (const f of objects.filter(o => /^Fridge/.test(o.name))) {
    const a = dataOf(await tool('get_object_actions', { object_id: f.id, query: 'Meal|Snack' }));
    if (a && a.actions) { fr = a; frFor = f; break; }
    frErrors.push(`${f.id} ${f.name}: ${(a && a.error) || 'no answer'}`);
  }
  check('get_object_actions by object_id + query (fridge)', Boolean(fr) && fr.object_id === frFor.id && fr.actions.length > 0 && fr.actions.every(a => /meal|snack/i.test(a.name)), fr ? brief(fr.actions.map(a => `${a.action_id}=${a.name.trim()}`)) : (frErrors.join('; ') || '(no fridge on this lot)'));
  // object definitions are not only in objects.package: the stuff packs and Overrides hold some of them, and the
  // former Holiday editions live in Catalog\Bins of the Base game
  if (gameRoot) {
    const listed = gamePackages(gameRoot).map(p => p.toLowerCase());
    const beyond = [];
    for (const name of fs.readdirSync(gameRoot)) for (const parts of [['TSData', 'Res', 'StuffPack', 'Objects'], ['TSData', 'Res', 'Overrides'], ['TSData', 'Res', 'Catalog', 'Bins']]) {
      const d = path.join(gameRoot, name, ...parts);
      if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (/\.package$/i.test(f)) beyond.push(path.join(d, f));
    }
    check('object definitions beyond objects.package are listed too (stuff packs, Overrides, Catalog\\Bins)', beyond.length > 0 && beyond.every(p => listed.includes(p.toLowerCase())), `${listed.length} packages listed, ${beyond.length} of them beyond objects.package`);
    const rom = dataOf(await tool('get_object_actions', { guid: '0x74895256' }));
    if (rom && rom.error) check('get_object_actions for a stuff pack object (Fridge - Romantic, SP7) -> unknown only without the pack', !fs.existsSync(path.join(gameRoot, 'SP7', 'TSData', 'Res', 'StuffPack', 'Objects', 'SPObjects.package')), brief(rom));
    else check('get_object_actions for a stuff pack object (Fridge - Romantic, SP7)', Boolean(rom && rom.name) && /Romantic/i.test(rom.name) && (rom.actions || []).length > 0, brief(rom && { name: rom.name, source: rom.source, actions: (rom.actions || []).length }));
    const dish = dataOf(await tool('get_object_actions', { guid: '0xF489546A' }));
    check('get_object_actions for an object defined in a stuff pack and re-grouped in Overrides (Dishwasher - Romantic)', Boolean(dish && dish.name) && /Dishwasher - Romantic/.test(dish.name) && (dish.actions || []).length > 0, brief(dish && { name: dish.name, source: dish.source, actions: (dish.actions || []).map(a => `${a.action_id}=${a.name.trim()}`) }, 200));
    const menu = dataOf(await tool('get_object_actions', { guid: '0xB03F156F' }));
    check('get_object_actions for an object of Catalog\\Bins (Holiday - Food - Roast - Menu)', Boolean(menu && menu.name) && /Holiday - Food - Roast - Menu/.test(menu.name), brief(menu, 200));
    // custom content comes before the game's own packages, as in the game: a definition that both hold is the one of Downloads
    const { ActionCatalog } = require(path.join(mcpDir, 'catalog.js'));
    const { downloadsLoadOrder } = require(path.join(toolsDir, 'paths.js'));
    const downloadsDir = path.join(userDir(), 'Downloads');
    const order = downloadsLoadOrder(downloadsDir);
    const depth = p => path.relative(downloadsDir, p).split(path.sep).length;
    const firstFolderFile = order.findIndex(p => depth(p) > 1);
    check('Downloads is read as the game reads it: the files of the root first, then the folders', firstFolderFile === -1 || order.slice(0, firstFolderFile).every(p => depth(p) === 1), `${order.length} packages, first file in a folder at ${firstFolderFile}`);
    const own = new ActionCatalog(gameRoot, downloadsDir);
    const idx = await own.ensureIndex();
    const inDownloads = p => { const r = path.relative(downloadsDir, p); return Boolean(r) && !r.startsWith('..') && !path.isAbsolute(r); };
    const both = [...idx.byGuid].filter(([, rec]) => inDownloads(rec.file) && idx.byGuidGame.has(rec.guid));
    const picked = both.length ? both[0][0] : null;
    if (picked === null) check('a GUID that the game and Downloads both define -> Downloads wins (skipped: this Downloads folder replaces no Maxis object)', true, 'skipped');
    else {
      const rep = dataOf(await tool('get_object_actions', { guid: '0x' + picked.toString(16).toUpperCase().padStart(8, '0') }));
      check('a GUID that the game and Downloads both define -> Downloads wins', Boolean(rep && rep.name) && String(rep.source).startsWith('Downloads/'), brief(rep && { name: rep.name, guid: rep.guidHex, source: rep.source, menuSource: rep.menuSource, actions: (rep.actions || []).length }, 220) + `  (${both.length} such GUIDs)`);
    }
    check('the index read every package of the game and of Downloads', idx.unreadable === 0 && idx.definitions > 10000, brief(own.stats(), 160));

    // a package that keeps to the group 0xFFFFFFFF has that group to itself (SimPe indexes its resources a second
    // time under a "local group"): two such packages may use the same table numbers, and each object must get the
    // menu of its own package - as each tile of a multi-tile object gets its own
    const tmpDl = path.join(work, 'localgroup');
    fs.rmSync(tmpDl, { recursive: true, force: true });
    fs.mkdirSync(tmpDl, { recursive: true });
    const { writePackage } = require(path.join(toolsDir, 'dbpfw.js'));
    const tHead = name => { const h = Buffer.alloc(64); h.write(name, 0, 'latin1'); return h; };
    const tObjd = (name, guid, ttabInst) => { const b = Buffer.alloc(0x70); b.write(name, 0, 'latin1'); b.writeUInt16LE(ttabInst, 0x4E); b.writeUInt32LE(guid, 0x5C); return b; };
    const tTtab = (name, stringIndex) => {
      const count = Buffer.alloc(5); count.writeUInt16LE(1, 0); count.writeUInt16LE(0x54, 2);
      const line = Buffer.alloc(54); line.writeUInt16LE(0x1000, 0); line.writeUInt32LE(0x00000C44, 4); line.writeUInt32LE(stringIndex, 8); line.writeInt32LE(-1, 24);
      return Buffer.concat([tHead(name), count, line]);
    };
    const tTtas = (name, text) => {
      const head = Buffer.alloc(4); head.writeUInt16LE(0xFFFD, 0); head.writeUInt16LE(6, 2);
      const entries = [];
      for (let i = 0; i < 6; i++) entries.push(Buffer.from([1]), Buffer.from(`${i === 5 ? text : `entry ${i}`}\0`, 'latin1'), Buffer.from('\0', 'latin1'));
      return Buffer.concat([tHead(name), head, ...entries]);
    };
    const LG = 0xFFFFFFFF, GG = 0x7E570001;
    for (const [file, name, guid, text] of [['a', 'Test Local A', 0x7E57A001, 'Alpha Line'], ['b', 'Test Local B', 0x7E57A002, 'Beta Line']]) {
      writePackage(path.join(tmpDl, `${file}.package`), [
        { type: 0x4F424A44, group: LG, inst: 0x41A7, data: tObjd(name, guid, 0x81) },
        { type: 0x54544142, group: LG, inst: 0x81, data: tTtab(name, 5) },
        { type: 0x54544173, group: LG, inst: 0x81, data: tTtas(name, text) },
      ]);
    }
    writePackage(path.join(tmpDl, 'c.package'), [
      { type: 0x4F424A44, group: GG, inst: 0x41A7, data: tObjd('Test Grouped', 0x7E57A003, 0x81) },
      { type: 0x54544142, group: GG, inst: 0x81, data: tTtab('Test Grouped', 5) },
      { type: 0x54544173, group: GG, inst: 0x81, data: tTtas('Test Grouped', 'Grouped Line') },
      { type: 0x4F424A44, group: LG, inst: 0x41B0, data: tObjd('Test Multi', 0x7E57A004, 0xFFFF) },
      { type: 0x4F424A44, group: LG, inst: 0x41B1, data: tObjd('Test Multi - (0,0)', 0x7E57A005, 0x82) },
      { type: 0x54544142, group: LG, inst: 0x82, data: tTtab('Test Multi', 5) },
      { type: 0x54544173, group: LG, inst: 0x82, data: tTtas('Test Multi', 'Tile Line') },
    ]);
    const ownLocal = new ActionCatalog(gameRoot, tmpDl);
    const la = await ownLocal.lookup('0x7E57A001'), lb = await ownLocal.lookup('0x7E57A002'), lc = await ownLocal.lookup('0x7E57A003'), lm = await ownLocal.lookup('0x7E57A004');
    const namesOf = r => (r.actions || []).map(a => a.name.trim()).join(',');
    check('two packages in the group 0xFFFFFFFF with the same table numbers: each object gets the menu of its own package', la.found && lb.found && namesOf(la) === 'Alpha Line' && namesOf(lb) === 'Beta Line', `a="${namesOf(la)}" b="${namesOf(lb)}"`);
    check('an object of an ordinary group still finds its table by group and instance', lc.found && namesOf(lc) === 'Grouped Line', `"${namesOf(lc)}"`);
    check('the lead tile of a multi-tile object without a table of its own gets the lines of its tiles', lm.found && namesOf(lm) === 'Tile Line' && /tiles/.test(lm.note || ''), `"${namesOf(lm)}" ${brief(lm.note, 80)}`);
    const gameOnly = new ActionCatalog(gameRoot, path.join(work, 'no-downloads'));
    await gameOnly.ensureIndex();
    check('the index counts the definitions that keep to the group 0xFFFFFFFF (the four of the test packages and those of the game)', ownLocal.stats().localDefinitions === gameOnly.stats().localDefinitions + 4, `${ownLocal.stats().localDefinitions} with the test packages, ${gameOnly.stats().localDefinitions} in the game's own`);
  }
  if (person) {
    const pe = dataOf(await tool('get_object_actions', { object_id: person.id, query: '^Talk|^Hug|^Greet|^Entertain|^Play' }));
    check('get_object_actions on a Sim (PersonGlobals)', pe.isPerson === true && pe.actions.length > 0, `${pe.totalMatched} matched; ` + brief(pe.actions.map(a => `${a.action_id}=${a.name.trim()}`), 220));
    // the menu of a Sim is the table read last: where a package in Downloads replaces PersonGlobals, its lines
    // are the Sim's (the "Spawn..." menu of the cheat objects is made that way)
    if (person && /^Downloads\//.test(String(pe.source))) {
      const plain = dataOf(await tool('get_object_actions', { object_id: person.id, query: '^Spawn' }));
      const withDebug = dataOf(await tool('get_object_actions', { object_id: person.id, query: '^Spawn', include_debug: true }));
      check('a Sim\'s menu comes from the package that replaces PersonGlobals (custom content first): its "Spawn..." lines are there with include_debug, with a hint how to push them', withDebug.actions.length > 0 && withDebug.actions.every(a => /^Spawn\.\.\.\//.test(a.name.trim()) && a.debug_only === true && a.hidden !== true) && /include_debug = true/.test(withDebug.spawnHint || '') && plain.actions.length === 0, `${withDebug.actions.length} Spawn lines from ${withDebug.source}; ` + brief(withDebug.spawnHint, 160));
    } else check('a Sim\'s menu comes from the game\'s own PersonGlobals here (the "Spawn..." check needs a package in Downloads that replaces it)', true, `source ${pe.source}`);
  }
  if (phone) {
    const ph = dataOf(await tool('get_object_actions', { object_id: phone.id }));
    check('a phone comes with the hint about the call menu', Array.isArray(ph.hints) && ph.hints.some(h => /menu/i.test(h)) && ph.kind === 'phone', brief(ph.hints));
  }
  const byGuid = dataOf(await tool('get_object_actions', { guid: '0x6E97B880' }));
  check('get_object_actions by GUID (fridge)', byGuid.actions && byGuid.actions.length > 0 && byGuid.name === 'Fridge - Worn', byGuid.error ? brief(byGuid) : `${byGuid.actions.length} actions from ${byGuid.source}`);
  const dbg = dataOf(await tool('get_object_actions', { guid: '0x6E97B880', include_debug: true }));
  check('include_debug only adds debug lines', byGuid.actions && dbg.actions.length >= byGuid.actions.length && byGuid.actions.every(a => !a.debug_only));

  // babies and toddlers (a co-player lost a session to this on 2026-12-21): the stage of life of every Sim, and
  // the menus that mislead - a crib has no Sleep, a fridge's "Get Bottle" is not a pie-menu line, a bed is not
  // for toddlers, and "Toss In Air" 460 belongs to the pets
  const { LIFE_STAGES, queueLength: queueLengthOf } = require(path.join(mcpDir, 'bridge_client.js'));
  check('every Sim comes with lifeStage, read from the game\'s Person Age code', st.sims.length > 0 && st.sims.every(s => s.lifeStage === (LIFE_STAGES[s.age] || null)), st.sims.map(s => `${s.name.split(' ')[0]}: age ${s.age} -> ${s.lifeStage}`).join('; '));
  if (gameRoot) {
    const { readPackage, getBody, close } = require(path.join(toolsDir, 'dbpf.js'));
    const T = require(path.join(toolsDir, 'ts2.js'));
    let table = null;
    for (const f of gamePackages(gameRoot).reverse()) {		// the newest pack first, as the game reads them
      let pk; try { pk = readPackage(f); } catch (err) { continue; }
      try { const r = pk.res.find(x => x.type === 0x42434F4E && x.group === 0x7FD46CD0 && x.inst === 0x0110); if (r) { table = T.decBCON(getBody(pk, r).data); break; } } finally { close(pk); }
    }
    check('the lifeStage codes are the game\'s own table "Person Ages"', Boolean(table) && table.values.length === Object.keys(LIFE_STAGES).length && table.values.every(v => LIFE_STAGES[v]), table ? `${table.name}: ${table.values.join(', ')} -> ${table.values.map(v => LIFE_STAGES[v]).join(', ')}` : 'table not found in the game packages');
  }
  const lineOf = (res, id) => (res.actions || []).find(a => a.action_id === id);
  const crib = dataOf(await tool('get_object_actions', { guid: '0x7A03BDEF' }));
  check('a crib (Crib - Cheap): no Sleep, the menu-internal lines marked hidden, the hint tells how to put a child to bed', /Crib/.test(crib.name || '') && lineOf(crib, 0) && /Put To Bed/.test(lineOf(crib, 0).name) && lineOf(crib, 0).hidden !== true && lineOf(crib, 2) && lineOf(crib, 2).hidden !== true && [1, 3, 4, 9].every(id => lineOf(crib, id) && lineOf(crib, id).hidden === true) && !(crib.actions || []).some(a => /^Sleep$/i.test(a.name)) && /Put To Bed/.test(crib.hint || '') && /p0/.test(crib.hint || ''), brief({ name: crib.name, semiGlobal: crib.semiGlobal, lines: (crib.actions || []).map(a => `${a.action_id}=${a.name.trim()}${a.hidden ? ' [hidden]' : ''}`) }, 260));
  const bottle = dataOf(await tool('get_object_actions', { guid: '0x74895256' }));
  check('a fridge: feeding a child is 10 "Baby Bottle" / 4 "Feed Baby", and 15/16 are their hidden parts', /Fridge/.test(bottle.name || '') && lineOf(bottle, 10) && /Baby Bottle/.test(lineOf(bottle, 10).name) && lineOf(bottle, 10).hidden !== true && lineOf(bottle, 4) && lineOf(bottle, 4).hidden !== true && [15, 16].every(id => lineOf(bottle, id) && lineOf(bottle, id).hidden === true) && /Baby Bottle/.test(bottle.hint || '') && /Food Menu/.test(bottle.hint || ''), brief({ name: bottle.name, lines: [4, 10, 15, 16].map(id => { const a = lineOf(bottle, id); return a ? `${id}=${a.name.trim()}${a.hidden ? ' [hidden]' : ''}` : `${id}=?`; }) }, 200));
  const bed = dataOf(await tool('get_object_actions', { guid: '0x9BACC04F' }));
  check('a bed: the hint says that babies and toddlers cannot use it', /Bed/.test(bed.name || '') && /children and older/.test(bed.hint || '') && Array.isArray(bed.hints) && bed.hints.some(h => /crib/.test(h)), brief({ hint: bed.hint, hints: bed.hints }, 260));
  // An object without a table of its own gets the pie menu of its OWN group, not of whichever group elsewhere
  // carries the same semi-global name: in this game every object group carries its family's menu, and one name
  // covers dozens of groups whose tables differ (found in play on 2026-12-23: by name, the lead tile of this
  // two-tile tub got a menu without "Take Shower", while the game ran interaction 20 on it, which exists only in
  // the table of its own group). So both tiles of the tub number alike, and the answer names the group.
  const tubLead = dataOf(await tool('get_object_actions', { guid: '0xCC7614E9' }));   // ShowerTub - Colonial 0,1: index 0xFFFF
  const tubTile = dataOf(await tool('get_object_actions', { guid: '0x4C7614EA' }));   // ShowerTub - Colonial 0,0: its own table
  if (!Array.isArray(tubLead.actions) || !Array.isArray(tubTile.actions)) check('an object without a table of its own -> the pie menu of its own group (skipped: this installation has not the Colonial tub of EP9)', true, brief(tubLead.error || tubTile.error, 120));
  else {
    const named = (res, id, name) => { const a = lineOf(res, id); return Boolean(a) && String(a.name).trim() === name; };
    const alike = [[9, 'Take Shower'], [14, 'Take Bubble Bath'], [20, 'Play With']].every(([id, name]) => named(tubLead, id, name) && named(tubTile, id, name));
    check('an object without a table of its own -> the pie menu of its own group: both tiles of a tub number 9 Take Shower, 14 Take Bubble Bath and 20 Play With alike, and the answer names the group', /ShowerTub - Colonial 0,1/.test(tubLead.name || '') && tubLead.ttabInstance === '0xFFFF' && alike && tubLead.menuGroup === '0x7FAE8CC3' && tubLead.menuInstance === '0x80' && /own group/.test(tubLead.note || '') && !/Inherited TTAB/.test(tubLead.note || ''), brief({ name: tubLead.name, note: tubLead.note, lines: tubLead.actions.map(a => `${a.action_id}=${String(a.name).trim()}`).join(', ') }, 340));
  }
  // a group that holds no readable pie menu at all still gets the menu of the semi-global's group, and says so
  const winObj = (dataOf(await tool('list_objects', { query: 'Window - Double Hung 0,0', refresh: false })).objects || [])[0];
  if (winObj && winObj.guidHex) {
    const win = dataOf(await tool('get_object_actions', { guid: winObj.guidHex }));
    check('a group without any pie menu of its own (a window) -> still the menu of the semi-global\'s group, and the answer says so', Boolean(lineOf(win, 0)) && /Look Out/.test(String(lineOf(win, 0).name).trim()) && /Inherited TTAB/.test(win.note || ''), brief({ name: win.name, note: win.note, lines: (win.actions || []).map(a => `${a.action_id}=${String(a.name).trim()}`).join(', ') }, 220));
  } else check('a group without any pie menu of its own -> the menu of the semi-global\'s group (skipped: no "Window - Double Hung 0,0" on the lot of the sample)', true, 'skipped');
  let care = null;
  if (person) {
    care = dataOf(await tool('get_object_actions', { object_id: person.id, include_debug: true, query: 'Toss In Air|Teach To|Cuddle With|Change Diaper|Peek' }));
    check('a Sim: the care for babies and toddlers, and the hint that tells the pets\' lines from the care', [97, 124, 128, 129, 460, 461].every(id => lineOf(care, id)) && lineOf(care, 124).debug_only === true && lineOf(care, 460).debug_only !== true && /pets/.test(care.hint || '') && /fridge/.test(care.hint || '') && /crib/.test(care.hint || ''), brief(care.actions.map(a => `${a.action_id}=${a.name.trim()}${a.debug_only ? ' [*]' : ''}`), 240));
    const carePlain = dataOf(await tool('get_object_actions', { object_id: person.id, query: 'Toss In Air|Teach To' }));
    check('...the starred care lines (*Teach To Walk, *Toss In Air) only with include_debug', carePlain.actions.length === 1 && carePlain.actions[0].action_id === 460, brief(carePlain.actions.map(a => `${a.action_id}=${a.name.trim()}`)));
  }
  // ...and who may use a line: the flags of its table, read as SimPE's TTAB editor reads them (pjse). The game
  // refuses a push for a Sim outside them - that is what the refusals of 2026-12-21 were
  const { decodeTtabFlags } = require(path.join(mcpDir, 'catalog.js'));
  const agesOf = (res, id) => { const a = lineOf(res, id); return a && Array.isArray(a.ages) ? a.ages.join(',') : null; };
  const shown = (res, ids) => ids.map(id => { const a = lineOf(res, id); return a ? `${id}=${a.name.trim()} [${Array.isArray(a.ages) ? a.ages.join(',') : '?'}${a.pets ? ' + ' + a.pets.join(',') : ''}]` : `${id}=?`; }).join('  ');
  const petsOf = (res, id) => (lineOf(res, id) || {}).pets || [];
  check('every line says which stages of life it is flagged for (ages)', [crib, bottle, bed].concat(care ? [care] : []).every(r => (r.actions || []).length > 0 && r.actions.every(a => Array.isArray(a.ages))), brief(shown(crib, [0, 2]) + '  ' + shown(bottle, [0, 2]) + '  ' + shown(bed, [0, 3]), 300));
  check('a crib: Put To Bed and Get Sleeper Out for teens and older, the child\'s own lines for babies and toddlers, the chew line for the animals', agesOf(crib, 0) === 'teen,adult,elder' && agesOf(crib, 2) === 'teen,adult,elder' && agesOf(crib, 1) === 'baby,toddler' && agesOf(crib, 4) === 'baby,toddler' && agesOf(crib, 11) === '' && petsOf(crib, 11).includes('dogs') && petsOf(crib, 11).includes('cats'), brief(shown(crib, [0, 1, 2, 4, 11]), 260));
  check('a fridge: Have a Meal is not for children, Have a Snack is', agesOf(bottle, 2) === 'teen,adult,elder' && agesOf(bottle, 0) === 'child,teen,adult,elder', brief(shown(bottle, [0, 2, 4, 10]), 220));
  check('a bed: Jump On Bed for children only, Sleep for children and older and for the pets', agesOf(bed, 3) === 'child' && agesOf(bed, 0) === 'child,teen,adult,elder' && petsOf(bed, 0).includes('dogs') && petsOf(bed, 0).includes('cats'), brief(shown(bed, [0, 3]), 220));
  if (care) check('a Sim: flirting and changing a diaper for teens and older, the pets\' lines for the animals', agesOf(care, 97) === 'teen,adult,elder' && agesOf(care, 124) === 'teen,adult,elder' && [460, 461].every(id => petsOf(care, id).length > 0), brief(shown(care, [97, 124, 460, 461]), 260));
  // the same flags before Pets (table format below 0x54): there "children", "demo child" and "adults" are the other way round
  const oldAges = f => decodeTtabFlags(f, 0x4D).ages.join(',');
  check('tables from before Pets: bits 4-6 read the other way round (a "Use" flagged 0x0C04 is for children and older)', oldAges(0x0C04) === 'child,teen,adult,elder' && decodeTtabFlags(0x0C04, 0x54).ages.join(',') === 'teen,elder' && decodeTtabFlags(0x3C003001, 0x54).ages.join(',') === '' && decodeTtabFlags(0x3C003001, 0x54).pets.join(',') === 'dogs,cats,elder big dogs,elder cats,adult small dogs,elder small dogs', brief({ use: oldAges(0x0C04), pets: decodeTtabFlags(0x3C003001, 0x54).pets }, 200));
  const nf = dataOf(await tool('get_object_actions', { guid: '0x12345678' }));
  check('unknown GUID -> clean error', nf.error && /No OBJD/.test(nf.error), brief(nf));
  const badg = dataOf(await tool('get_object_actions', { guid: 'zzz' }));
  check('invalid GUID -> clean error', badg.error && /Invalid GUID/.test(badg.error), brief(badg));

  // an id that is not on the lot: with the game "away" (state.txt a minute old) the answer comes at once
  const unknownId = Math.max(0, ...objects.map(o => o.id)) + 100000;
  age(path.join(tmp, 'state.txt'), 60);
  const tUnknown = Date.now();
  const gone = await tool('get_object_actions', { object_id: unknownId });
  check('an object id that is not on the lot -> clean error at once when the game does not report', isErr(gone) && /not on the lot/.test(textOf(gone)) && Date.now() - tUnknown < 3000, brief(textOf(gone), 170));
  // wait lets time pass without polling; with the game away it answers at once and sends nothing
  const tw = Date.now();
  const wAway = await tool('wait', { seconds: 20, sim_id: (st.sims.find(s => s.controllable) || {}).id });
  const wAwayData = dataOf(wAway);
  check('wait with the game away -> at once "not_running", a summary of the controllable Sims, nothing sent', !isErr(wAway) && wAwayData.ok === true && wAwayData.reason === 'not_running' && Date.now() - tw < 3000 && wAwayData.sims.every(s => st.sims.find(x => x.id === s.id && x.controllable)) && 'waitedSeconds' in wAwayData && 'lowestMotive' in (wAwayData.sims[0] || { lowestMotive: 0 }), brief(wAwayData, 200));
  const wBad = await tool('wait', { seconds: 0 });
  check('wait with seconds outside 1..50 -> refused', isErr(wBad) && /seconds/.test(textOf(wBad)), brief(textOf(wBad), 100));
  check('idle and queueLength of every Sim agree with the queue line of state.txt', st.sims.every(s => s.queueLength === queueLengthOf(s.queue) && s.idle === (queueLengthOf(s.queue) === 0 && /^\?@\?:\?/.test(s.currentInteraction))), st.sims.filter(s => s.controllable).map(s => `${s.name.split(' ')[0]}: idle=${s.idle} len=${s.queueLength}`).join('; '));
  check('nothing was written to the bridge folder by the reads and the wait', !fs.existsSync(path.join(tmp, 'queue.txt')) && (!fs.existsSync(path.join(tmp, 'command.txt')) || fs.readFileSync(path.join(tmp, 'command.txt'), 'utf8').trim() === ''));
  // the zodiac sign of every Sim, from the game's own code (the bridge script writes it since v0.4.0: when the
  // codes are missing, state.txt was written by an older script - node tools\install-bridge.js, then reload)
  const { ZODIAC_SIGNS } = require(path.join(mcpDir, 'bridge_client.js'));
  check('every Sim carries the game\'s zodiac code and the name of its sign (the game\'s table "Zodiac Sign": 1 Aries ... 12 Pisces)', st.sims.length > 0 && st.sims.every(s => typeof s.zodiac === 'number' && s.zodiacSign === (ZODIAC_SIGNS[s.zodiac - 1] || null)), st.sims.map(s => `${s.name.split(' ')[0]}: ${s.zodiac === undefined ? 'no code' : s.zodiac + ' ' + (s.zodiacSign || '(no sign)')}`).join('; '));
  // the biographies are read from the saved neighborhood in the background and appear with the next answers
  if (!gameRoot) check('the biographies of the household are read in the background (skipped: the game was not found)', true, 'skipped');
  else {
    let bioState = null;
    for (let i = 0; i < 15 && !bioState; i++) { await new Promise(resolve => setTimeout(resolve, 1000)); const s2 = dataOf(await tool('get_game_state')); if (s2.sims.some(s => s.controllable && 'biography' in s)) bioState = s2; }
    check('the biographies of the household are read in the background (as of the last save)', Boolean(bioState) && bioState.sims.filter(s => s.controllable && s.neighborId).every(s => s.biography === null || typeof s.biography === 'string'), bioState ? bioState.sims.filter(s => s.controllable && 'biography' in s).map(s => `${s.name.split(' ')[0]}: ${s.biography ? brief(s.biography, 50) : '(none in the last save)'}`).join('; ') : '(no biography within 15 s)');
  }
  // memories. The saved answer always carries dates and says "saved"; the live answer exists only where the
  // real game runs on this machine (it has no dates and says "live"); the formatter itself is checked on
  // records made from saved ones, which needs no running game.
  const nid0 = (st.sims.find(s => s.neighborId) || {}).neighborId;
  const memSaved = await tool('get_sim_memories', { neighbor_id: nid0, source: 'saved' });
  const ms = dataOf(memSaved);
  if (isErr(memSaved)) check('get_sim_memories saved -> a clean answer when the Sim is in no saved neighborhood', /no saved neighborhood|no Sim with|not found|no longer holds/i.test(textOf(memSaved)), brief(textOf(memSaved), 170));
  else check('get_sim_memories saved -> the saved memories, each with its source and date', ms.sims && ms.sims[0].source === 'saved' && Array.isArray(ms.sims[0].memories) && typeof ms.asOf === 'string' && ms.live.available === false && ms.sims[0].memories.every(x => x.date === undefined || /^\d{4}-\d{2}-\d{2}$/.test(x.date)), brief(ms.sims && ms.sims[0] && { name: ms.sims[0].name, count: ms.sims[0].count, first: ms.sims[0].memories[0] }, 260));
  const memLive = await tool('get_sim_memories', { neighbor_id: nid0, source: 'live' });
  const ml = dataOf(memLive);
  if (isErr(memLive)) check('get_sim_memories live -> a clean answer when the game does not run or holds no list', /read_wants|not running|no memory list|Not live/i.test(textOf(memLive)), brief(textOf(memLive), 170));
  else check('get_sim_memories live -> read from the running game, without dates', ml.live.available === true && ml.sims.every(s => s.error || (s.source === 'live' && s.memories.every(x => x.date === undefined))), brief(ml.sims && ml.sims[0] && { name: ml.sims[0].name, source: ml.sims[0].source, count: ml.sims[0].count, first: ml.sims[0].memories && ml.sims[0].memories[0] }, 260));
  const memAuto = await tool('get_sim_memories', {});
  const ma = dataOf(memAuto);
  check('get_sim_memories by default names the source of every Sim', !isErr(memAuto) && Array.isArray(ma.sims) && ma.sims.length > 0 && ma.sims.every(s => s.error || s.source === 'live' || s.source === 'saved') && /live|saved/.test(ma.source) && ma.sims.every(s => s.source !== 'saved' || typeof s.asOf === 'string'), brief(ma.source, 120));
  const memBad = await tool('get_sim_memories', { source: 'nowhere' });
  check('get_sim_memories with a wrong source -> clean error', isErr(memBad) && /source/.test(textOf(memBad)));

  // the formatter of live records, on records made from the saved ones
  const { Memories } = require(path.join(toolsDir, 'memories.js'));
  const { readPackage, close } = require(path.join(toolsDir, 'dbpf.js'));
  if (!gameRoot) check('memories formatter -> the game is installed (skipped: game root not found)', true, 'skipped');
  else {
    const user = userDir();
    const firstIds = [];		// one neighbor id per saved neighborhood, read without opening the memories
    const hoods = path.join(user, 'Neighborhoods');
    if (fs.existsSync(hoods)) for (const name of fs.readdirSync(hoods)) {
      const file = path.join(hoods, name, `${name}_Neighborhood.package`);
      if (!fs.existsSync(file)) continue;
      let pk; try { pk = readPackage(file); } catch (err) { continue; }
      let inst; try { inst = (pk.res.find(r => r.type === 0xAACE2EFB) || {}).inst; } finally { close(pk); }
      if (inst !== undefined) firstIds.push(inst);
    }
    let found = null;
    for (const inst of firstIds) {		// a fresh reader per neighborhood: an open one would rightly refuse another id
      const mo = new Memories(gameRoot, user);
      let hood; try { hood = mo.open(inst, undefined, 'en'); } catch (err) { continue; }
      const byOwner = new Map();
      for (const it of hood.items) {
        const own = it.fields.length >= 13 ? it.fields[12] : hood.byGuid.get(it.ownerGuid);
        if (own === undefined) continue;
        if (!byOwner.has(own)) byOwner.set(own, []);
        byOwner.get(own).push(it);
      }
      const hit = [...byOwner].find(([, its]) => its.length >= 3);
      if (hit) { found = { mo, hood, nid: hit[0], items: hit[1] }; break; }
    }
    if (!found) check('memories formatter -> a saved Sim with memories (skipped: none saved yet)', true, 'skipped');
    else {
      const { mo, hood, nid, items } = found;
      const guid = hood.byNid.get(nid);
      const saved = mo.ofSim(nid, guid, 'en', false);
      const usable = items.filter(it => it.fields[4] === nid || hood.byGuid.has(hood.byNid.get(it.fields[4])));
      const key = (type, sub) => type + '|' + (sub ? sub.neighborId : '');
      const savedKeys = new Set(saved.memories.map(m => key(m.type, m.subject)));
      const recs = usable.map(it => [it.type.guid, hood.byNid.get(it.fields[4]), it.fields[0], 1, 2, 3, 4]);
      recs.push([usable[0].type.guid, 0x6DD33865, 0, 0, 0, 0, 0]);		// an internal record: not shown, counted
      const live = mo.ofSimLive(nid, guid, 'en', false, [{ records: [[0xDEADBEEF, guid, 147, 0, 0, 0, 0]] }, { records: recs }], []);
      check('live records made from saved ones give the same memories, without dates, internal ones hidden',
        Boolean(live) && live.source === 'live' && live.count === usable.length && live.internal === 1 && live.memories.every(m => m.date === null && savedKeys.has(key(m.type, m.subject))) && live.memories.some(m => m.negative) === usable.some(it => it.fields[0] & 4) && live.sim.guid === saved.sim.guid,
        brief(live && { name: live.sim.first + ' ' + live.sim.last, count: live.count, internal: live.internal, first: live.memories[0] }, 260));
      check('a live list is refused when its records are of unknown memory types', mo.ofSimLive(nid, guid, 'en', false, [{ records: [[0xDEADBEEF, guid, 0, 0, 0, 0, 0]] }], []) === null);
      check('no live list -> null (the caller falls back to the save)', mo.ofSimLive(nid, guid, 'en', false, [], []) === null && mo.ofSimLive(nid, guid, 'en', false, undefined, []) === null);
      const unknownSubject = mo.ofSimLive(nid, guid, 'en', false, [{ records: [[usable[0].type.guid, 0x12345678, 0, 0, 0, 0, 0]] }], []);
      check('a subject nobody knows is named "unknown (0x...)" instead of crashing', Boolean(unknownSubject) && unknownSubject.count === 1 && (!unknownSubject.memories[0].subject || /unknown \(0x12345678\)/.test(unknownSubject.memories[0].subject.name)));
      check('a Sim\'s last name is never a sentence of the biography', [...hood.sims.values()].every(s => s.last.length < 40 || !/[.!?] /.test(s.last)), [...hood.sims.values()].filter(s => s.last.length >= 40 && /[.!?] /.test(s.last)).length + ' suspicious');
      // the names of a character package are UTF-8; read as windows-1252 they come out as "Ð¢Ð°Ñ€Ð°Ñ" (2026-12-21)
      const names = [...hood.sims.values()];
      if (st.sims.some(s => /[^\u0000-\u007F]/.test(s.name || ''))) {
        check('the Russian names of the character packages are read as UTF-8, not as windows-1252', names.some(s => /[\u0400-\u04FF]/.test(s.first)) && !names.some(s => /[\u00C0-\u00FF][\u0080-\u00BF\u2018-\u201D\u2026]/.test(s.first + s.last)), `${names.filter(s => /[\u0400-\u04FF]/.test(s.first)).length} Cyrillic first names of ${names.length}`);
      } else check('the Russian names of the character packages are read as UTF-8 (skipped: no Sim of the lot has a non-English name)', true, 'skipped');
    }
  }
  const wants = await tool('get_sim_wants', {});
  check('get_sim_wants with the game away -> clean error', isErr(wants), brief(textOf(wants), 160));
  const guard = await tool('push_interaction', { sim_id: 99999, object_id: 1, action_id: 0 });
  check('push_interaction for a Sim not on the lot is refused BEFORE anything is written', guard.result && guard.result.isError === true && /Refused/.test(textOf(guard)) && !fs.existsSync(path.join(tmp, 'queue.txt')), brief(textOf(guard), 140));
  const bs = dataOf(await tool('bridge_status'));
  check('bridge_status tells the clock of the bridge scripts (null while they do not report one) and the state of the action catalog', bs && ('commandClock' in bs) && (bs.commandClock === null || (bs.commandClock.clock && bs.commandClock.maxAgeSeconds > 0)) && bs.actionCatalog && bs.actionCatalog.ready === true && bs.actionCatalog.definitions > 10000, brief({ commandClock: bs.commandClock, actionCatalog: bs.actionCatalog }, 200));
  check('... and threadError / lastThreadError, null without an error of the controller\'s thread', bs && bs.threadError === null && bs.lastThreadError === null, brief({ threadError: bs && bs.threadError, lastThreadError: bs && bs.lastThreadError }, 200));
  const badPush = await tool('push_interaction', { sim_id: 1, object_id: 1, action_id: '0' });
  check('push_interaction with a wrong type is refused', isErr(badPush) && /whole number/.test(textOf(badPush)));
  // the cheat tools: the console cheats by name, the fields of a Sim, the game functions by name
  const cheatOff = await tool('run_game_function', { name: 'Pregnancy - Make Pregnant', object_id: 1 });
  check('run_game_function is switched off unless the server is started for it', isErr(cheatOff) && /switched off/.test(textOf(cheatOff)), brief(textOf(cheatOff), 120));
  const fns = dataOf(await tool('list_game_functions', { query: 'Pregnancy', limit: 40 }));
  check('list_game_functions names the global functions of the game, with the recipes', fns.total > 1000 && fns.matched > 5 && fns.functions.every(f => /pregnancy/i.test(f.name)) && fns.functions.some(f => f.name === 'Pregnancy - Make Pregnant') && Array.isArray(fns.recipes) && fns.recipes.length >= 4, `${fns.total} functions, ${fns.matched} match: ` + brief(fns.functions.map(f => f.name), 200));
  const fnsKill = dataOf(await tool('list_game_functions', { query: 'Kill', limit: 400 }));
  // the query is a substring, case-insensitive: "Skill" is among these names too, and is not refused (whole words)
  check('... and marks the functions that kill or delete as refused', fnsKill.functions.some(f => f.name === 'Kill Sim' && f.refused) && fnsKill.functions.filter(f => /\bkill/i.test(f.name)).length >= 3 && fnsKill.functions.filter(f => /\bkill/i.test(f.name)).every(f => f.refused), brief(fnsKill.functions.filter(f => f.refused).map(f => f.name), 200));
  // the keywords of that refusal are whole words: as a part of a word "kill" refused every "Skill - ..." function (2026-12-22)
  const notRefused = (res, names) => names.every(n => res.functions.some(f => f.name === n && !f.refused));
  const fnsSkill = dataOf(await tool('list_game_functions', { query: 'Skill', limit: 400 }));
  const fnsBreak = dataOf(await tool('list_game_functions', { query: 'Break', limit: 40 }));
  check('... by whole words: the "Skill - ..." functions are not refused for "kill", "Marriage - Break Up" and "Want Satisfy - Object Breaks" not for "break", "Break - Increment" is', notRefused(fnsSkill, ['Skill - Start', 'Skill - End', 'Skill Check - Linear Ramp', 'Get in Temp 0 - Personality Skill Bonus', 'Toddler - Get Skill Level', 'Witch - Adjust Skill (NID)']) && notRefused(fnsBreak, ['Marriage - Break Up', 'Want Satisfy - Object Breaks']) && fnsBreak.functions.some(f => f.name === 'Break - Increment' && f.refused), `${fnsSkill.functions.length} with "Skill", ${fnsSkill.functions.filter(f => f.refused).length} refused (for another word); with "Break": ` + brief(fnsBreak.functions.map(f => `${f.name}${f.refused ? ' [refused]' : ''}`), 220));
  const cheatVal = await tool('cheat', { name: 'set_hour', value: 30 });
  check('cheat with a value out of range is refused before anything is sent', isErr(cheatVal) && /from 0 to 23/.test(textOf(cheatVal)), brief(textOf(cheatVal), 110));
  const cheatName = await tool('cheat', { name: 'no_such_cheat' });
  check('cheat with an unknown name is refused', isErr(cheatName) && /Unknown cheat/.test(textOf(cheatName)));
  const fieldBad = await tool('set_sim_data', { sim_id: 99999, object_id: 1, field: 'Person Age', value: 3 });
  check('set_sim_data refuses the fields that would break a Sim (the stage of life)', isErr(fieldBad) && /not one of the fields/.test(textOf(fieldBad)) && !fs.existsSync(path.join(tmp, 'queue.txt')), brief(textOf(fieldBad), 150));
  const fieldOk = await tool('set_sim_data', { sim_id: 99999, field: 'cooking skill', value: 800 });
  check('set_sim_data takes a field of the list in any case, with the value checked, and is stopped only by the guard (game away)', isErr(fieldOk) && !/not one of the fields/.test(textOf(fieldOk)), brief(textOf(fieldOk), 140));
  const fieldRange = await tool('set_sim_data', { sim_id: 99999, field: 'zodiac', value: 13 });
  check('set_sim_data checks the range of the field (zodiac 1..12)', isErr(fieldRange) && /from 1 to 12/.test(textOf(fieldRange)), brief(textOf(fieldRange), 120));
  const unknown = await tool('no_such_tool', {});
  check('unknown tool -> clean error', unknown.result && unknown.result.isError === true);
  const unk2 = await rpc('no/such/method', {});
  check('unknown method -> JSON-RPC error -32601', unk2.error && unk2.error.code === -32601);

  // the blocks that register this server with the clients (tools\mcp-config.js), with the paths of this computer
  const { build } = require(path.join(toolsDir, 'mcp-config.js'));
  const serverJs = path.join(mcpDir, 'server.js');
  const cfg = [];
  for (const client of ['claude', 'cursor', 'opencode', 'cline']) {
    try {
      const entry = block => (client === 'opencode' ? block.mcp.servers.sims2 : block.mcpServers.sims2);
      const envOf = e => (client === 'opencode' ? e.environment : e.env);
      const plain = entry(JSON.parse(build(client, {}).json)), safe = entry(JSON.parse(build(client, { SIMS2_SAFE_MODE: '1' }).json));
      cfg.push((client === 'opencode' ? plain.type === 'local' && plain.command.join(' ') === `node ${serverJs}` : plain.command === 'node' && plain.args.length === 1 && plain.args[0] === serverJs) && envOf(plain) === undefined);
      cfg.push((client === 'opencode' ? safe.command.join(' ') : safe.args.join(' ')).includes(serverJs) && envOf(safe).SIMS2_SAFE_MODE === '1' && Object.keys(envOf(safe)).length === 1);
      if (client === 'cline') cfg.push(Array.isArray(plain.autoApprove) && plain.autoApprove.length > 0 && plain.autoApprove.every(t => names.includes(t)) && !plain.autoApprove.includes('push_interaction'));
    } catch (err) { cfg.push(false); console.log('  !! mcp-config ' + client + ': ' + err.message); }
  }
  check('tools\\mcp-config.js: a block for Claude Desktop, Cursor, OpenCode and Cline that parses, names this server.js and takes safe mode; Cline auto-approves only what reads', cfg.length === 9 && cfg.every(Boolean), `${cfg.filter(Boolean).length} of ${cfg.length}`);

  console.log(`  (${elapsed()}) checks passed ${passed}, failed ${failed}; non-JSON stdout lines: ${nonJson}; stderr: ${stderr.join('').trim() ? '\n' + stderr.join('').slice(0, 400) : '(empty)'}`);
  child.stdin.end();
  setTimeout(() => { try { child.kill(); } catch (err) { /* already gone */ } }, 1500).unref();
  process.exitCode = (failed || nonJson) ? 1 : 0;
})().catch(err => { console.log('SMOKE TEST CRASHED: ' + (err && err.stack || err)); try { child.kill(); } catch (e) { /* ignore */ } process.exitCode = 2; });
