// Smoke test of the Sims 2 MCP server over real stdio JSON-RPC, against a COPY of the bridge reports folder
// (nothing is sent to the real game folder). Read-only towards the game and the workspace.
// Needs state.txt and objects.txt written once by a running game (any family: ids are taken from the files).
// usage: node mcp_smoke.js <mcpDir> <liveBridgeDir> <workDir>
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const [mcpDir, liveBridge, work] = process.argv.slice(2);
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
  const EXPECTED = ['get_game_state', 'get_sim_wants', 'get_sim_memories', 'list_objects', 'get_object_actions', 'push_interaction', 'cancel_interaction', 'cancel_current_interaction', 'set_motive', 'set_global', 'get_global', 'show_notification', 'run_cheat', 'teleport_object', 'bridge_status'];
  check(`tools/list -> ${EXPECTED.length} tools`, names.length === EXPECTED.length && EXPECTED.every(n => names.includes(n)), names.join(', '));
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
  const puddle = objects.find(o => /^Puddle/.test(o.name));
  if (puddle) { const k = dataOf(await tool('list_objects', { query: 'Puddle' })); check('a puddle is marked kind "puddle"', k.objects.length > 0 && k.objects.every(o => o.kind === 'puddle')); }

  if (fridge) {
    const fr = dataOf(await tool('get_object_actions', { object_id: fridge.id, query: 'Meal|Snack' }));
    check('get_object_actions by object_id + query (fridge)', fr.object_id === fridge.id && fr.actions.length > 0 && fr.actions.every(a => /meal|snack/i.test(a.name)), brief(fr.actions.map(a => `${a.action_id}=${a.name.trim()}`)));
  }
  if (person) {
    const pe = dataOf(await tool('get_object_actions', { object_id: person.id, query: '^Talk|^Hug|^Greet|^Entertain|^Play' }));
    check('get_object_actions on a Sim (PersonGlobals)', pe.isPerson === true && pe.actions.length > 0, `${pe.totalMatched} matched; ` + brief(pe.actions.map(a => `${a.action_id}=${a.name.trim()}`), 220));
  }
  if (phone) {
    const ph = dataOf(await tool('get_object_actions', { object_id: phone.id }));
    check('a phone comes with the hint about the call menu', Array.isArray(ph.hints) && ph.hints.some(h => /menu/i.test(h)) && ph.kind === 'phone', brief(ph.hints));
  }
  const byGuid = dataOf(await tool('get_object_actions', { guid: '0x6E97B880' }));
  check('get_object_actions by GUID (fridge)', byGuid.actions && byGuid.actions.length > 0 && byGuid.name === 'Fridge - Worn', byGuid.error ? brief(byGuid) : `${byGuid.actions.length} actions from ${byGuid.source}`);
  const dbg = dataOf(await tool('get_object_actions', { guid: '0x6E97B880', include_debug: true }));
  check('include_debug only adds debug lines', byGuid.actions && dbg.actions.length >= byGuid.actions.length && byGuid.actions.every(a => !a.debug_only));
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
  const mem = await tool('get_sim_memories', { neighbor_id: (st.sims.find(s => s.neighborId) || {}).neighborId });
  const m = dataOf(mem);
  if (isErr(mem)) check('get_sim_memories -> a clean answer when the Sim is not in a saved neighborhood', /no saved neighborhood|not found/i.test(textOf(mem)), brief(textOf(mem), 170));
  else check('get_sim_memories -> saved memories of the Sim', m.sims && Array.isArray(m.sims) && Array.isArray(m.sims[0].memories) && typeof m.asOf === 'string', brief(m.sims && m.sims[0] && { name: m.sims[0].name, count: m.sims[0].count, first: m.sims[0].memories[0] }, 260));
  const wants = await tool('get_sim_wants', {});
  check('get_sim_wants with the game away -> clean error', isErr(wants), brief(textOf(wants), 160));
  const guard = await tool('push_interaction', { sim_id: 99999, object_id: 1, action_id: 0 });
  check('push_interaction for a Sim not on the lot is refused BEFORE anything is written', guard.result && guard.result.isError === true && /Refused/.test(textOf(guard)) && !fs.existsSync(path.join(tmp, 'queue.txt')), brief(textOf(guard), 140));
  const badPush = await tool('push_interaction', { sim_id: 1, object_id: 1, action_id: '0' });
  check('push_interaction with a wrong type is refused', isErr(badPush) && /whole number/.test(textOf(badPush)));
  const unknown = await tool('no_such_tool', {});
  check('unknown tool -> clean error', unknown.result && unknown.result.isError === true);
  const unk2 = await rpc('no/such/method', {});
  check('unknown method -> JSON-RPC error -32601', unk2.error && unk2.error.code === -32601);

  console.log(`  (${elapsed()}) checks passed ${passed}, failed ${failed}; non-JSON stdout lines: ${nonJson}; stderr: ${stderr.join('').trim() ? '\n' + stderr.join('').slice(0, 400) : '(empty)'}`);
  child.stdin.end();
  setTimeout(() => { try { child.kill(); } catch (err) { /* already gone */ } }, 1500).unref();
  process.exitCode = (failed || nonJson) ? 1 : 0;
})().catch(err => { console.log('SMOKE TEST CRASHED: ' + (err && err.stack || err)); try { child.kill(); } catch (e) { /* ignore */ } process.exitCode = 2; });
