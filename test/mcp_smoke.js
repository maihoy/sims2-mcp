// Smoke test of the Sims 2 MCP server over real stdio JSON-RPC, against a COPY of the bridge reports folder
// (nothing is sent to the real game folder). Read-only towards the game and the workspace.
// usage: node mcp_smoke.js <mcpDir> <liveBridgeDir> <workDir>
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const [mcpDir, liveBridge, work] = process.argv.slice(2);
if (!mcpDir || !liveBridge || !work) { console.log('usage: node mcp_smoke.js <mcpDir> <liveBridgeDir> <workDir>'); process.exit(1); }

const tmp = path.join(work, 'mcpbridge');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
for (const f of ['state.txt', 'objects.txt']) if (fs.existsSync(path.join(liveBridge, f))) fs.copyFileSync(path.join(liveBridge, f), path.join(tmp, f));

const child = spawn(process.execPath, [path.join(mcpDir, 'server.js')], { env: { ...process.env, SIMS2_BRIDGE_DIR: tmp }, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', nextId = 1, bad = 0;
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
    try { msg = JSON.parse(line); } catch (err) { bad++; console.log('  !! NON-JSON LINE ON STDOUT: ' + line.slice(0, 120)); continue; }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
function rpc(method, params) {
  const id = nextId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
function tool(name, args) { return rpc('tools/call', { name, arguments: args || {} }); }
function textOf(res) { return res && res.result && res.result.content && res.result.content[0] ? res.result.content[0].text : JSON.stringify(res); }
function dataOf(res) { const t = textOf(res); try { return JSON.parse(t); } catch (err) { return { _text: t }; } }
function brief(o, n) { const s = JSON.stringify(o); return s.length > n ? s.slice(0, n) + ' …' : s; }
const check = (label, cond, detail) => { if (!cond) bad++; console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`); };

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  check('initialize -> serverInfo', init.result && init.result.serverInfo && init.result.serverInfo.name === 'sims2-mcp', brief(init.result && init.result.serverInfo));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const ping = await rpc('ping', {});
  check('ping', ping.result && Object.keys(ping.result).length === 0);
  const list = await rpc('tools/list', {});
  const names = list.result.tools.map(t => t.name);
  check('tools/list -> 14 tools', names.length === 14, names.join(', '));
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
  const hk = Object.keys(st.lotHealth || {});
  console.log('       lotHealth buckets: ' + hk.map(k => `${k}=${st.lotHealth[k].length}`).join(' ') + (st.relationships.length ? `; relationships ${st.relationships.length}` : ''));

  const objs = dataOf(await tool('list_objects', { query: 'Fridge' }));
  check('list_objects query', Array.isArray(objs.objects) && objs.objects.length > 0 && objs.objects.every(o => o.name.toLowerCase().includes('fridge')), brief(objs.objects && objs.objects.map(o => `${o.id} ${o.name} food=${o.foodUnits}`).slice(0, 6)));
  const menu = dataOf(await tool('list_objects', { category: 40 }));
  console.log(`       category 40 (food menu): matched ${menu.matched}: ` + brief(menu.objects.map(o => `${o.id} ${o.name}`), 300));
  const def = dataOf(await tool('list_objects'));
  check('list_objects default hides room=-1', def.objects.every(o => o.room !== -1), `shown ${def.shown} of ${def.matched} (lot ${def.totalOnLot})`);
  const broken = dataOf(await tool('list_objects', { broken_only: true }));
  console.log(`       broken_only: ${broken.matched}  ` + brief(broken.objects.map(o => `${o.id} ${o.name} repair=${o.repairLevel}`), 200));

  let t = Date.now();
  const fr = dataOf(await tool('get_object_actions', { guid: '0x6E97B880' }));
  check('get_object_actions by GUID (fridge)', fr.found !== false && fr.actions.length > 0 && fr.name === 'Fridge - Worn', `${fr.actions.length} actions from ${fr.source} in ${((Date.now() - t) / 1000).toFixed(1)}s; ` + brief(fr.actions.filter(a => [0, 1, 2, 3, 5].includes(a.action_id)).map(a => `${a.action_id}=${a.name}`)));
  const byId = dataOf(await tool('get_object_actions', { object_id: objs.objects[0].id, query: 'Meal' }));
  check('get_object_actions by object_id + query', byId.object_id === objs.objects[0].id && byId.actions.every(a => /meal/i.test(a.name)), brief(byId.actions.map(a => `${a.action_id}=${a.name}`)));
  const simId = st.sims.find(s => s.controllable);
  const person = dataOf(await tool('get_object_actions', { object_id: simId.id, query: '^Talk|^Hug|^Greet|^Entertain|^Play' }));
  check('get_object_actions on a Sim (PersonGlobals)', person.isPerson === true && person.actions.length > 0, `${person.totalMatched} matched; ` + brief(person.actions.map(a => `${a.action_id}=${a.name}`), 330));
  const dbg = dataOf(await tool('get_object_actions', { guid: '0x6E97B880', include_debug: true }));
  const dbgHidden = dataOf(await tool('get_object_actions', { guid: '0x6E97B880' }));
  check('include_debug only adds debug lines', dbg.actions.length >= dbgHidden.actions.length && dbgHidden.actions.every(a => !a.debug_only), `${dbgHidden.actions.length} normal, ${dbg.actions.length} with debug`);
  const nf = dataOf(await tool('get_object_actions', { guid: '0x12345678' }));
  check('unknown GUID -> clean error', nf.error && /No OBJD/.test(nf.error), brief(nf));
  const badg = dataOf(await tool('get_object_actions', { guid: 'zzz' }));
  check('invalid GUID -> clean error', badg.error && /Invalid GUID/.test(badg.error), brief(badg));

  const wants = await tool('get_sim_wants');
  check('get_sim_wants with the game closed -> clean error', wants.result && wants.result.isError === true, brief(dataOf(wants), 160));

  const guard = await tool('push_interaction', { sim_id: 99999, object_id: 173, action_id: 0 });
  check('push_interaction for a Sim not on the lot is refused BEFORE anything is written', guard.result && guard.result.isError === true && /Refused/.test(textOf(guard)) && !fs.existsSync(path.join(tmp, 'queue.txt')), brief(textOf(guard), 140));
  const unknown = await tool('no_such_tool', {});
  check('unknown tool -> clean error', unknown.result && unknown.result.isError === true);
  const unk2 = await rpc('no/such/method', {});
  check('unknown method -> JSON-RPC error -32601', unk2.error && unk2.error.code === -32601);

  console.log(`  (${elapsed()}) non-JSON stdout lines: ${bad === 0 ? 0 : bad}; stderr: ${stderr.join('').trim() ? '\n' + stderr.join('').slice(0, 400) : '(empty)'}`);
  child.stdin.end();
  setTimeout(() => { try { child.kill(); } catch (err) { /* already gone */ } }, 1500).unref();
  process.exitCode = bad ? 1 : 0;
})().catch(err => { console.log('SMOKE TEST CRASHED: ' + (err && err.stack || err)); try { child.kill(); } catch (e) { /* ignore */ } process.exitCode = 2; });
