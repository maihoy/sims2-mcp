// Checks that no command is ever left for the game without anybody waiting for it, on both sides: what the
// server does (take-back, sweep), and what the bridge scripts in the game do with a stamped command that grew
// old (the same rule, put into the pretend game). Runs the real MCP server (stdio) against a temporary bridge
// folder. Never touches the real bridge folder.
// usage: node mcp_hazard_test.js <mcpDir> <liveBridgeDir> <workDir>
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { fakeGame } = require('./fakegame');

// as on the command line they may be relative ("mcp"): every require and spawn below needs absolute paths
const [mcpDir, liveBridge, work] = process.argv.slice(2).map(p => p && path.resolve(p));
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

// a pretend game (test/fakegame.js): answers per-frame and game-thread commands the way the Lua scripts do,
// including their rule for a stamped command that grew old
let game = null;
const gameOn = options => { if (game) game.stop(); game = fakeGame(tmp, options); game.start(); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
  gameOn();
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
  check('the answers name the command without its stamp', !/@\d+\|/.test(text(okNote) + text(okPush) + text(okGlob)), brief(text(okPush), 120));

  console.log('=== D2. the list of objects: a snapshot a minute old is asked for again by itself ===');
  age(f('objects.txt'), 60);
  game.ran.length = 0;
  const lo = await tool('list_objects', { query: 'zzz-no-such-object' });
  const loData = JSON.parse(text(lo));
  check('list_objects -> refreshed from the running game, and young afterwards', !isErr(lo) && loData.refreshed === true && loData.ageSeconds < 5 && game.ran.some(a => a.command === 'Objects'), brief({ refreshed: loData.refreshed, ageSeconds: loData.ageSeconds }, 120));
  game.ran.length = 0;
  const lo2 = await tool('list_objects', { query: 'zzz-no-such-object' });
  const lo2Data = JSON.parse(text(lo2));
  check('a young snapshot is used as it is: nothing sent', lo2Data.refreshed === false && game.ran.length === 0, brief({ refreshed: lo2Data.refreshed, ageSeconds: lo2Data.ageSeconds }, 120));
  age(f('objects.txt'), 60);
  game.ran.length = 0;
  const lo3 = await tool('list_objects', { refresh: false, query: 'zzz-no-such-object' });
  const lo3Data = JSON.parse(text(lo3));
  check('refresh: false -> the old snapshot as it is, nothing sent', !isErr(lo3) && lo3Data.refreshed === false && lo3Data.ageSeconds >= 55 && game.ran.length === 0, brief({ refreshed: lo3Data.refreshed, ageSeconds: lo3Data.ageSeconds }, 120));
  game.ran.length = 0;
  const lo4 = await tool('list_objects', { refresh: true, query: 'zzz-no-such-object' });
  const lo4Data = JSON.parse(text(lo4));
  check('refresh: true -> asked for in any case', !isErr(lo4) && lo4Data.refreshed === true && game.ran.some(a => a.command === 'Objects'), brief({ refreshed: lo4Data.refreshed, ageSeconds: lo4Data.ageSeconds }, 120));
  const ga = await tool('get_object_actions', { object_id: Math.max(0, ...(new BridgeClient(tmp).getObjects().objects || []).map(o => o.id)) + 100000 });
  check('get_object_actions for an id that is not on the lot -> clean error, after one refresh', isErr(ga) && /not on the lot/.test(text(ga)) && /refreshed from the game to be sure/.test(text(ga)), brief(text(ga), 170));
  // what the flags of a line say about the Sim (SimPE's reading of the TTAB flags): a push the pie menu would not
  // offer to that Sim is queued all the same - the pretend game says yes - and the answer says so
  writeState(false, 0);
  const notFor = { baby: 139, toddler: 139, child: 97, teen: 114, adult: 256, elder: 256 }[simC.lifeStage];
  if (notFor) {
    const odd = await tool('push_interaction', { sim_id: SIM, object_id: SIM, action_id: notFor });
    check('a push the pie menu does not offer to this Sim (by the flags of the line) is answered with a note that says so', !isErr(odd) && /"note": "Queued, although/.test(text(odd)) && /flagged for/.test(text(odd)) && new RegExp('Push\\|' + SIM + '\\|' + SIM + '\\|' + notFor + '\\b').test(text(odd)), brief(text(odd), 320));
  } else check('a push the pie menu does not offer to this Sim -> a note (skipped: the stage of life of the Sim is not known)', true, `skipped (lifeStage ${simC.lifeStage})`);
  game.stop(); game = null;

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

  console.log('=== H. the server is killed outright while two commands wait: nobody can take them back, the game must refuse them ===');
  writeState(false, 0);
  start();
  await tool('get_game_state');	// a server answers its first request only once it has started (about a second)
  const slowNote = tool('show_notification', { text: 'left behind' });
  const slowPush = tool('push_interaction', { sim_id: SIM, object_id: OBJ, action_id: 0 });
  for (let i = 0; i < 40 && (content('command.txt').trim() === '' || content('queue.txt').trim() === ''); i++) await sleep(100);
  const c1 = content('command.txt'), c2 = content('queue.txt');
  check('the per-frame command waits in command.txt with its stamp', /^@\d+\|Note\|left behind\s*$/.test(c1), JSON.stringify(c1));
  check('the game-thread command waits in queue.txt with its stamp', new RegExp(`^@\\d+\\|Push\\|${SIM}\\|${OBJ}\\|0\\s*$`).test(c2), JSON.stringify(c2));
  const killed = new Promise(resolve => child.on('exit', resolve));
  stopping = true;
  child.kill('SIGKILL');	// no handler runs: this is the one case the server cannot cover itself
  await killed;
  await sleep(200);
  check('after the kill both commands are still in the files', content('command.txt') === c1 && content('queue.txt') === c2, `command=${JSON.stringify(content('command.txt'))} queue=${JSON.stringify(content('queue.txt'))}`);
  // the game reads them ten minutes later, as far as its clock says (the rule itself is checked on the real
  // scripts by tools\mock\mock-test.cmd; here the same rule stands in for them)
  gameOn({ clockOffset: 600 });
  await sleep(500);
  check('the game takes both out of the files', empty('command.txt') && empty('queue.txt'), `command=${JSON.stringify(content('command.txt'))} queue=${JSON.stringify(content('queue.txt'))}`);
  check('and refuses both because of their age: nothing is run', game.ran.length === 2 && game.ran.every(a => /REFUSED: the command is 6\d\d s old/.test(a.result)), brief(game.ran, 200));
  check('the refusals are written where the answers go', /REFUSED: the command is \d+ s old/.test(content('result.txt')) && /REFUSED: the command is \d+ s old/.test(content('queue_result.txt')), brief(content('queue_result.txt'), 160));
  // a server that meets such a refusal reports it as an error, never as "ok"
  start();
  const staleErr = await tool('show_notification', { text: 'too late' });
  // the stamp is in whole seconds and the pretend game's clock is real time + 600 s: the age it reports is 600 give or take a second
  const staleText = /Refused by the game: the command was (59\d|60\d) s old/;
  check('a refusal because of age is an error for the tool', isErr(staleErr) && staleText.test(text(staleErr)), brief(text(staleErr), 170));
  const stalePush = await tool('push_interaction', { sim_id: SIM, object_id: OBJ, action_id: 0 });
  check('... for the game thread too', isErr(stalePush) && staleText.test(text(stalePush)), brief(text(stalePush), 170));
  gameOn({ clockOffset: 0 });
  const fresh = await tool('show_notification', { text: 'fresh' });
  check('with the clocks together again the same command goes through', !isErr(fresh) && /pong/.test(text(fresh)), brief(text(fresh), 100));
  const status2 = JSON.parse(text(await tool('bridge_status')));
  check('bridge_status has room for the clock of the bridge scripts (null while the game does not report it)', status2.commandClock === null || (status2.commandClock.clock && status2.commandClock.maxAgeSeconds > 0), brief(status2.commandClock, 100));
  check('... and for the state of the action catalog', status2.actionCatalog && typeof status2.actionCatalog.ready === 'boolean', brief(status2.actionCatalog, 120));
  await stop();
  if (game) { game.stop(); game = null; }

  console.log(bad ? `(${bad} FAILED)` : '(all passed)');
  process.exitCode = bad ? 1 : 0;
  if (game) game.stop();
})().catch(err => { console.log('TEST CRASHED: ' + (err && err.stack || err)); try { child.kill(); } catch (e) { /* ignore */ } if (game) game.stop(); process.exitCode = 2; });
