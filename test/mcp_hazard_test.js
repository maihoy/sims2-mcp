// Checks that no command is ever left for the game without anybody waiting for it. Runs the real MCP server
// (stdio) against a temporary bridge folder with a pretend game. Never touches the real bridge folder.
// usage: node mcp_hazard_test.js <mcpDir> <liveBridgeDir> <workDir>
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const [mcpDir, liveBridge, work] = process.argv.slice(2);
if (!mcpDir || !liveBridge || !work) { console.log('usage: node mcp_hazard_test.js <mcpDir> <liveBridgeDir> <workDir>'); process.exit(1); }
const { BridgeClient } = require(path.join(mcpDir, 'bridge_client'));

const tmp = path.join(work, 'mcphazard');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
const f = n => path.join(tmp, n);
const age = (file, secondsAgo) => { const t = new Date(Date.now() - secondsAgo * 1000); fs.utimesSync(file, t, t); };
const content = n => fs.existsSync(f(n)) ? fs.readFileSync(f(n), 'utf8') : '(absent)';
const empty = n => !fs.existsSync(f(n)) || fs.readFileSync(f(n), 'utf8').trim() === '';

const liveState = fs.readFileSync(path.join(liveBridge, 'state.txt'), 'utf8');
fs.copyFileSync(path.join(liveBridge, 'objects.txt'), f('objects.txt'));
const writeState = (paused, secondsAgo) => { fs.writeFileSync(f('state.txt'), liveState.replace(/paused \S+/, paused ? 'paused 1' : 'paused 0')); age(f('state.txt'), secondsAgo || 0); };

let bad = 0;
const check = (label, cond, detail) => { if (!cond) bad++; console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`); };
const brief = (o, n) => { const s = typeof o === 'string' ? o : JSON.stringify(o) ?? String(o); return s.length > n ? s.slice(0, n) + ' …' : s; };

// ---------- A, B, C, D, F, G through the real server ----------
let child, buf = '', nextId = 1, stderr = '', stopping = false;
const pending = new Map();
function start() {
  child = spawn(process.execPath, [path.join(mcpDir, 'server.js')], { env: { ...process.env, SIMS2_BRIDGE_DIR: tmp }, stdio: ['pipe', 'pipe', 'pipe'] });
  buf = ''; stderr = ''; stopping = false;
  child.stderr.on('data', d => { stderr += String(d); });
  child.on('exit', (code, sig) => { console.log(`  (server pid ${child.pid} went away: code ${code}, signal ${sig}${stopping ? ', expected' : ', UNEXPECTED'})` + (stderr.trim() ? '\n  stderr: ' + brief(stderr.trim(), 400) : '')); });
  child.stdout.on('data', d => {
    buf += String(d);
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch (err) { bad++; console.log('  !! NON-JSON ON STDOUT: ' + line.slice(0, 100)); continue; }
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hazard', version: '0' } } }) + '\n');
  pending.set(nextId - 1, () => {});
}
function tool(name, args) {
  const id = nextId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args || {} } }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ timeout: true }); } }, 8000);
  });
}
const text = res => res && res.result && res.result.content && res.result.content[0] ? res.result.content[0].text : JSON.stringify(res);
const isErr = res => Boolean(res && res.result && res.result.isError);
const stop = () => {
  const gone = child;	// captured here: the kill timer below must never reach a server started later
  stopping = true;
  return new Promise(resolve => {
    gone.on('exit', resolve);
    gone.stdin.end();
    setTimeout(() => { try { gone.kill(); } catch (err) { /* gone already */ } resolve(); }, 800).unref();
  });
};

// a pretend game: answers per-frame and game-thread commands the way the Lua scripts do
let fakeTimer = null;
function fakeGame(on) {
  if (fakeTimer) { clearInterval(fakeTimer); fakeTimer = null; }
  if (!on) return;
  fakeTimer = setInterval(() => {
    for (const [cmdFile, resFile, answer] of [['command.txt', 'result.txt', 'pong'], ['queue.txt', 'queue_result.txt', 'pong (game thread)']]) {
      if (!fs.existsSync(f(cmdFile))) continue;
      const c = fs.readFileSync(f(cmdFile), 'utf8');
      if (c.trim() === '') continue;
      fs.writeFileSync(f(cmdFile), '');
      fs.writeFileSync(f(resFile), `command: ${c.trim()}\nresult: ${answer}\nEND\n`);
    }
  }, 100);
}

(async () => {
  // ids from the copied reports: a controllable Sim (SIM), an uncontrollable one (NPC, may be absent), an object (OBJ)
for (const n of ['state.txt', 'objects.txt']) fs.copyFileSync(path.join(liveBridge, n), f(n));
const st0 = new BridgeClient(tmp).getState();
const simC = (st0.sims || []).find(s => s.controllable);
const simN = (st0.sims || []).find(s => !s.controllable);
const objO = (new BridgeClient(tmp).getObjects().objects || []).find(o => !o.isPerson && o.room !== -1);
if (!simC || !objO) { console.log('the copied state.txt / objects.txt hold no controllable Sim or no object: cannot test'); process.exit(2); }
const SIM = simC.id, NPC = simN ? simN.id : 0, OBJ = objO.id;
console.log('  (testing with Sim ' + SIM + (NPC ? ', uncontrollable Sim ' + NPC : '') + ', object ' + OBJ + ')');
console.log('=== A. leftovers from an earlier session are thrown away, not sent ===');
  writeState(true, 0);
  fs.writeFileSync(f('command.txt'), `Teleport|${SIM}|4|7|0|0\n`); age(f('command.txt'), 120);
  fs.writeFileSync(f('queue.txt'), `Push|${SIM}|${OBJ}|0|97\n`); age(f('queue.txt'), 95);
  writeState(true, 60);	// the game is not running: the leftovers are exactly what such a session leaves behind
  const sweeper = new BridgeClient(tmp);
  const sw1 = await sweeper.sendCmd('Ping', 1);
  check('with the game closed even a direct command is refused without being sent', sw1.ok === false && sw1.notSent === true, brief(sw1.error, 110));
  check('both leftovers are thrown away', empty('command.txt') && empty('queue.txt'), `command=${JSON.stringify(content('command.txt'))} queue=${JSON.stringify(content('queue.txt'))}`);
  check('and remembered with their real age', sweeper.discarded.length === 2 && sweeper.discarded[0].ageSeconds > 100 && sweeper.discarded[1].ageSeconds > 80, brief(sweeper.discarded.map(d => `${d.file} ${d.ageSeconds}s`), 120));
  for (const n of ['command.txt', 'queue.txt', 'result.txt', 'queue_result.txt', 'reload.txt']) { try { fs.unlinkSync(f(n)); } catch (err) { /* none */ } }

  console.log('=== B. the game is closed (state.txt a minute old): every tool refuses at once, nothing is written ===');
  fs.writeFileSync(f('command.txt'), `Teleport|${SIM}|4|7|0|0\n`); age(f('command.txt'), 600);
  fs.writeFileSync(f('queue.txt'), `Push|${SIM}|${OBJ}|0|97\n`); age(f('queue.txt'), 95);
  start();
  const st = data => { try { return JSON.parse(text(data)); } catch (err) { return { _text: text(data) }; } };
  let t;
  const calls = [
    ['push_interaction', { sim_id: SIM, object_id: OBJ, action_id: 0 }],
    ['cancel_interaction', { sim_id: SIM, queue_index: 0 }],
    ['cancel_current_interaction', { sim_id: SIM }],
    ['set_motive', { sim_id: SIM, motive: 'Hunger', value: 50 }],
    ['set_global', { name: 'Free Will', value: 0 }],
    ['get_global', { name: 'Hour' }],
    ['show_notification', { text: 'hi' }],
    ['run_cheat', { command: 'kaching' }],
    ['teleport_object', { object_id: SIM, x: 4, y: 7, level: 0 }],
    ['list_objects', { refresh: true }],
    ['bridge_status', { reload_scripts: true }],
    ['get_sim_wants', {}],
  ];
  t = Date.now();
  for (const [name, args] of calls) {
    const r = await tool(name, args);
    if (name === 'bridge_status') {
      const s = JSON.parse(text(r));
      check('bridge_status -> the reload is reported as not sent', s.reload && s.reload.ok === false && s.reload.notSent === true, brief(s.reload, 150));
      continue;
    }
    check(`${name} -> clean refusal`, isErr(r) && !/Command failed/.test(text(r)), brief(text(r), 150));
  }
  check('all 12 refusals together took under 3 seconds (no waiting for timeouts)', Date.now() - t < 3000, `${Date.now() - t} ms`);
  check('no command file was left behind', empty('command.txt') && empty('queue.txt') && !fs.existsSync(f('reload.txt')), `command=${JSON.stringify(content('command.txt'))} queue=${JSON.stringify(content('queue.txt'))}`);
  const status = st(await tool('bridge_status'));
  check('bridge_status lists the two leftovers it threw away', Array.isArray(status.staleCommandsDiscarded) && status.staleCommandsDiscarded.length === 2 && status.staleCommandsDiscarded.every(d => d.ageSeconds > 80), brief(status.staleCommandsDiscarded, 220));
  await stop();

  console.log('=== C. the game runs but is paused: game-thread commands refuse, nothing waits in queue.txt ===');
  writeState(true, 0);
  start();
  t = Date.now();
  const pausedPush = await tool('push_interaction', { sim_id: SIM, object_id: OBJ, action_id: 0 });
  const pausedGlob = await tool('set_global', { name: 'Speed', value: 1 });
  check('push_interaction -> "paused"', isErr(pausedPush) && /paused/.test(text(pausedPush)), brief(text(pausedPush), 120));
  check('set_global -> "paused"', isErr(pausedGlob) && /paused/.test(text(pausedGlob)), brief(text(pausedGlob), 120));
  check('both at once', Date.now() - t < 1500, `${Date.now() - t} ms`);
  check('queue.txt empty', empty('queue.txt'));
  const ws = await tool('get_sim_wants', {});
  check('get_sim_wants while the game is "running": either read, or it says why (the reader\'s own reason, or that the reader is not built)', !isErr(ws) || /not running|Sims2EP9|not found/i.test(text(ws)), brief(text(ws), 160));
  await stop();

  console.log('=== D. the game runs unpaused with a pretend game answering: everything still works ===');
  writeState(false, 0);
  fakeGame(true);
  start();
  t = Date.now();
  const okNote = await tool('show_notification', { text: 'hello' });
  const okPush = await tool('push_interaction', { sim_id: SIM, object_id: OBJ, action_id: 0, p0: 97 });
  const okGlob = await tool('set_global', { name: 'Free Will', value: 0 });
  const okRef = await tool('push_interaction', { sim_id: NPC, object_id: OBJ, action_id: 0 });
  check('show_notification -> answered', !isErr(okNote) && /pong/.test(text(okNote)), brief(text(okNote), 100));
  check('push_interaction with p0 -> answered, command carries the parameter', !isErr(okPush) && new RegExp('Push\\|' + SIM + '\\|' + OBJ + '\\|0\\|97').test(text(okPush)), brief(text(okPush), 120));
  check('set_global -> answered', !isErr(okGlob) && /pong/.test(text(okGlob)), brief(text(okGlob), 100));
  check('push for an uncontrollable Sim is still refused by the guard', isErr(okRef) && /Refused/.test(text(okRef)), brief(text(okRef), 110));
  check('fast', Date.now() - t < 4000, `${Date.now() - t} ms`);
  fakeGame(false);

  console.log('=== E. the game stops answering half-way: the command is taken back after the timeout ===');
  writeState(false, 0);
  const b = new BridgeClient(tmp);
  const r1 = await b.sendCmd('Teleport|' + SIM + '|4|7|0|0', 1);
  check('per-frame: timeout -> discarded', r1.ok === false && r1.discarded === true && empty('command.txt'), brief(r1, 150) + `  command.txt=${JSON.stringify(content('command.txt'))}`);
  writeState(false, 0);
  const r2 = await b.sendGameThreadCmd('Push|' + SIM + '|' + OBJ + '|0', 1);
  check('game thread: timeout -> discarded', r2.ok === false && r2.discarded === true && empty('queue.txt'), brief(r2, 150) + `  queue.txt=${JSON.stringify(content('queue.txt'))}`);
  writeState(false, 0);
  const waiting = b.sendGameThreadCmd('Ping', 1);	// nobody answers; meanwhile another program writes its own command
  await new Promise(r => setTimeout(r, 300));
  fs.writeFileSync(f('queue.txt'), 'Push|999|1|0\n');
  const r3 = await waiting;
  check('somebody else\'s newer command in the file is not touched', r3.ok === false && content('queue.txt').trim() === 'Push|999|1|0', `queue.txt=${JSON.stringify(content('queue.txt'))}`);
  fs.writeFileSync(f('queue.txt'), '');

  console.log('=== F. wrong argument types never reach the game ===');
  for (const [name, args] of [['push_interaction', { sim_id: SIM, object_id: OBJ, action_id: '0' }], ['push_interaction', { sim_id: SIM + '|' + OBJ + '|0', object_id: 173, action_id: 0 }], ['teleport_object', { object_id: SIM, x: 'abc', y: 7, level: 0 }]]) {
    const r = await tool(name, args);
    check(`${name} ${JSON.stringify(args)} -> refused`, isErr(r) && /whole number|numbers/.test(text(r)), brief(text(r), 110));
  }
  check('nothing written for them', empty('command.txt') && empty('queue.txt'));

  console.log('=== G. the server is shut down while a command waits: the command is taken back ===');
  writeState(false, 0);
  const slow = tool('show_notification', { text: 'never answered' });
  await new Promise(r => setTimeout(r, 400));
  check('the command is in the file while waiting', !empty('command.txt'), JSON.stringify(content('command.txt')));
  await stop();
  await new Promise(r => setTimeout(r, 200));
  check('and gone once the server left', empty('command.txt'), JSON.stringify(content('command.txt')));
  check('stdout stayed pure JSON', stderr.trim() === '' || !/Error|throw/.test(stderr), stderr.trim() ? 'stderr: ' + brief(stderr.trim(), 200) : 'stderr empty');

  console.log(bad ? `(${bad} FAILED)` : '(all passed)');
  process.exitCode = bad ? 1 : 0;
  if (fakeTimer) clearInterval(fakeTimer);
})().catch(err => { console.log('TEST CRASHED: ' + (err && err.stack || err)); try { child.kill(); } catch (e) { /* ignore */ } process.exitCode = 2; });
