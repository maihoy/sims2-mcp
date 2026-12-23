// Checks that no command is ever left for the game without anybody waiting for it, on both sides: what the
// server does (take-back, sweep), and what the bridge scripts in the game do with a stamped command that grew
// old (the same rule, put into the pretend game). Runs the real MCP server (stdio) against a temporary bridge
// folder. Never touches the real bridge folder.
// Along the way: wait (lets time pass and sends nothing) and safe mode (refuses before anything is written), the
// cheat tools that run a tree as the Sim (cheat_sim for a visitor, an unselectable member, a technical NPC), and
// what bridge_status makes of an old error of the controller's thread.
// usage: node mcp_hazard_test.js <mcpDir> <liveBridgeDir> <workDir>
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { fakeGame, gameThreadAnswer } = require('./fakegame');

// as on the command line they may be relative ("mcp"): every require and spawn below needs absolute paths
const [mcpDir, liveBridge, work] = process.argv.slice(2).map(p => p && path.resolve(p));
if (!mcpDir || !liveBridge || !work) { console.log('usage: node mcp_hazard_test.js <mcpDir> <liveBridgeDir> <workDir>'); process.exit(1); }
const { BridgeClient } = require(path.join(mcpDir, 'bridge_client'));
const { parseGuid } = require(path.join(mcpDir, 'catalog'));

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
// child.errText: what this server wrote to stderr; child.stopping: its going away is the test's doing
let child, buf = '', nextId = 1;
const pending = new Map();
function start(extraEnv) {
  const me = child = spawn(process.execPath, [path.join(mcpDir, 'server.js')], { env: { ...process.env, SIMS2_BRIDGE_DIR: tmp, ...(extraEnv || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  buf = ''; me.errText = ''; me.stopping = false;
  me.stderr.on('data', d => { me.errText += String(d); });
  // bound to this server: a process the kill timer of stop() reaches may report after the next one was started
  me.on('exit', (code, sig) => { console.log(`  (server pid ${me.pid} went away: code ${code}, signal ${sig}${me.stopping ? ', expected' : ', UNEXPECTED'})` + (me.errText.trim() ? '\n  stderr: ' + brief(me.errText.trim(), 400) : '')); });
  me.stdout.on('data', d => {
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
function rpc(method, params, ms = 15000) {
  const id = nextId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ timeout: true }); } }, ms).unref();
  });
}
function tool(name, args) { return rpc('tools/call', { name, arguments: args || {} }); }
const text = res => res && res.result && res.result.content && res.result.content[0] ? res.result.content[0].text : JSON.stringify(res);
const isErr = res => Boolean(res && res.result && res.result.isError);
const stop = () => {
  const gone = child;	// captured here: the kill timer below must never reach a server started later
  gone.stopping = true;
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
  // 3 seconds, as below: a server that has just started answers its first request after about a second, and a
  // busy machine adds to that; what must not happen is waiting for the 25 seconds of a timeout
  check('both at once', Date.now() - t < 3000, `${Date.now() - t} ms`);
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

  console.log('=== D3. wait lets time pass without polling, and sends nothing to the game ===');
  writeState(false, 0);
  game.ran.length = 0;
  t = Date.now();
  const w1 = st(await tool('wait', { seconds: 2 }));
  check('wait 2 s -> "timeout" after about 2 s, with a summary of the controllable Sims only', w1.ok === true && w1.reason === 'timeout' && w1.waitedSeconds >= 2 && Date.now() - t < 5000 && w1.sims.some(s => s.id === SIM) && !w1.sims.some(s => s.id === NPC) && 'lowestMotive' in w1.sims[0] && 'idle' in w1.sims[0] && w1.clock && typeof w1.clock.paused === 'boolean', brief({ reason: w1.reason, waitedSeconds: w1.waitedSeconds, sims: w1.sims.map(s => `${s.id} idle=${s.idle} low=${JSON.stringify(s.lowestMotive)}`) }, 220));
  // a controllable Sim made idle in the report: queue 0 and nothing running (the line of the first controllable
  // Sim of the sample has its queue and current fields rewritten, current being the last field of the line)
  const idleState = liveState.split(/\r?\n/).map(l => l.startsWith(`SIM ${SIM} |`) ? l.replace(/queue=[^|]*\| current=[^|]*$/, 'queue=0 [?@?:?] | current=?@?:?') : l).join('\n');
  if (idleState !== liveState) {
    fs.writeFileSync(f('state.txt'), idleState.replace(/paused \S+/, 'paused 0')); age(f('state.txt'), 0);	// unpaused, as the game runs
    const simI = new BridgeClient(tmp).getState().sims.find(s => s.id === SIM);
    t = Date.now();
    const wI = st(await tool('wait', { seconds: 20, sim_id: SIM }));
    check('a Sim made idle in the report reads idle, and waiting for them -> "idle", but never during the first 4 seconds (the state may be 3 s old)', simI && simI.idle === true && wI.ok === true && wI.reason === 'idle' && Date.now() - t >= 4000 && Date.now() - t < 7000, `${((Date.now() - t) / 1000).toFixed(1)} s`);
  } else check('wait for a Sim who is idle -> "idle" (skipped: the report has no line of the controllable Sim)', true, 'skipped');
  const simBusy = (st0.sims || []).find(s => s.controllable && s.idle === false);
  if (simBusy) {
    writeState(false, 0);
    t = Date.now();
    const wB = st(await tool('wait', { seconds: 2, sim_id: simBusy.id }));
    check('wait for a Sim who is busy -> the whole time ("timeout")', wB.ok === true && wB.reason === 'timeout' && Date.now() - t >= 2000 && Date.now() - t < 5000, `${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
  let lowest = null;
  for (const s of st0.sims || []) if (s.controllable) for (const m of ['Hunger', 'Energy', 'Bladder', 'Hygiene', 'Comfort', 'Social', 'Fun', 'Environment']) { const v = s.motives[m]; if (typeof v === 'number' && (!lowest || v < lowest.value)) lowest = { id: s.id, motive: m, value: v }; }
  if (lowest && lowest.value <= 99) {
    writeState(false, 0);
    t = Date.now();
    const wL = st(await tool('wait', { seconds: 30, stop_on_low: lowest.value + 1 }));
    check('wait with stop_on_low -> "low" at once, naming the Sim and the need', wL.ok === true && wL.reason === 'low' && wL.trigger && wL.trigger.sim_id === lowest.id && wL.trigger.motive === lowest.motive && wL.trigger.value === lowest.value && Date.now() - t < 1500, brief(wL.trigger, 120) + `  (${Date.now() - t} ms)`);
  } else check('wait with stop_on_low -> "low" (skipped: every need of every controllable Sim is 100)', true, 'skipped');
  writeState(true, 0);
  t = Date.now();
  const wP = st(await tool('wait', { seconds: 30 }));
  check('wait while the game is paused -> "paused" at once (nothing will change)', wP.ok === true && wP.reason === 'paused' && Date.now() - t < 1500, `${Date.now() - t} ms`);
  writeState(false, 0);
  const wX = await tool('wait', { seconds: 30, sim_id: 999999 });
  check('wait for a Sim who is not on the lot -> clean error', isErr(wX) && /not on the lot/.test(text(wX)), brief(text(wX), 120));
  const wAway = await (async () => { writeState(false, 60); const r = st(await tool('wait', { seconds: 30 })); writeState(false, 0); return r; })();
  check('wait with the game away (state.txt a minute old) -> "not_running" at once', wAway.ok === true && wAway.reason === 'not_running' && wAway.gameRunning === false, brief(wAway.reason, 60));
  check('all of it sent nothing to the game', game.ran.length === 0 && empty('command.txt') && empty('queue.txt'), `${game.ran.length} commands run`);

  console.log('=== D4. cheats without cheat objects: console cheats by name, fields of a Sim, Grow Up ===');
  game.ran.length = 0;
  const cm = await tool('cheat', { name: 'money', value: 500 });
  check('cheat money 500 -> Cheat|familyFunds <family> +500 to the console, the funds read again', !isErr(cm) && /Cheat\|familyFunds \S+ \+500/.test(text(cm)) && /"funds"/.test(text(cm)), brief(text(cm), 170));
  writeState(false, 0);   // the tool waits up to 7 s for the funds to change (the pretend game does not change them)
  const cm2 = await tool('cheat', { name: 'money', value: -200 });
  check('cheat money -200 -> familyFunds <family> -200', !isErr(cm2) && /Cheat\|familyFunds \S+ -200/.test(text(cm2)), brief(text(cm2), 120));
  const cmm = await tool('cheat', { name: 'max_motives' });
  check('cheat max_motives -> Cheat|maxMotives', !isErr(cmm) && /Cheat\|maxMotives/.test(text(cmm)), brief(text(cmm), 120));
  const cag = await tool('cheat', { name: 'aging', value: false });
  check('cheat aging false -> Cheat|aging off', !isErr(cag) && /Cheat\|aging off/.test(text(cag)), brief(text(cag), 120));
  const cap = await tool('cheat', { name: 'aspiration_points', value: 500 });
  check('a cheat for the selected Sim names the Sim it acts on', !isErr(cap) && /Cheat\|aspirationPoints 500/.test(text(cap)) && /"actsOn"/.test(text(cap)), brief(text(cap), 170));
  game.ran.length = 0;
  const cbad = await tool('cheat', { name: 'slow_motion', value: 9 });
  const cbad2 = await tool('cheat', { name: 'motive_decay', value: 'perhaps' });
  check('a wrong value is refused before anything reaches the game', isErr(cbad) && isErr(cbad2) && game.ran.length === 0, brief(text(cbad), 90) + ' | ' + brief(text(cbad2), 90));
  const sd = await tool('set_sim_data', { sim_id: SIM, field: 'Cooking Skill', value: 800 });
  check('set_sim_data -> SetPData|sim|Cooking Skill|800 in the game thread', !isErr(sd) && new RegExp('SetPData\\|' + SIM + '\\|Cooking Skill\\|800').test(text(sd)), brief(text(sd), 140));
  const sd2 = await tool('set_sim_data', { sim_id: SIM, field: 'personality nice', value: 1000 });
  check('... the field in any case, with the name the game gives it', !isErr(sd2) && new RegExp('SetPData\\|' + SIM + '\\|Personality Nice\\|1000').test(text(sd2)), brief(text(sd2), 140));
  const sdBad = await tool('set_sim_data', { sim_id: SIM, field: 'Person Age', value: 3 });
  const sdRange = await tool('set_sim_data', { sim_id: SIM, field: 'Body Skill', value: 1001 });
  const sdOther = await tool('set_sim_data', { sim_id: NPC || 999999, field: 'Body Skill', value: 100 });
  check('... refused for a field that would break the Sim, for a value out of range, and for a Sim who is not controllable', isErr(sdBad) && isErr(sdRange) && isErr(sdOther), brief(text(sdBad), 80) + ' | ' + brief(text(sdRange), 80));
  if (simC.lifeStage === 'elder') check('age_up -> refused for an elder (their "Grow Up" is death)', true, `skipped: the controllable Sim of the sample is an elder`);
  else {
    game.ran.length = 0;
    const au = await tool('age_up', { sim_id: SIM });
    check('age_up -> the Sim\'s own "Grow Up" (229) pushed on the Sim', !isErr(au) && new RegExp('Push\\|' + SIM + '\\|' + SIM + '\\|229\\b').test(text(au)) && game.ran.some(a => a.command.indexOf(`Push|${SIM}|${SIM}|229`) === 0), brief(text(au), 170));
    const auElder = await tool('age_up', { sim_id: (st0.sims || []).find(s => s.controllable && s.lifeStage === 'elder' && s.id !== SIM) ? ((st0.sims || []).find(s => s.controllable && s.lifeStage === 'elder' && s.id !== SIM)).id : 999999 });
    check('age_up for an elder, or for a Sim who is not on the lot -> refused', isErr(auElder), brief(text(auElder), 120));
  }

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
  // The line is taken from the table in force, for a package in Downloads may change the flags (the teen-romance
  // package of this game offers engagement and marriage to teens)
  const simMenu = st(await tool('get_object_actions', { object_id: SIM }));
  const notForLine = (simMenu.actions || []).find(a => Array.isArray(a.ages) && a.ages.length > 0 && !a.ages.includes(simC.lifeStage) && !a.hidden && !a.debug_only && !a.unnamed);
  if (notForLine) {
    const odd = await tool('push_interaction', { sim_id: SIM, object_id: SIM, action_id: notForLine.action_id });
    check('a push the pie menu does not offer to this Sim (by the flags of the line) is answered with a note that says so', !isErr(odd) && /"note": "Queued, although/.test(text(odd)) && /flagged for/.test(text(odd)) && new RegExp('Push\\|' + SIM + '\\|' + SIM + '\\|' + notForLine.action_id + '\\b').test(text(odd)), `${notForLine.action_id} "${notForLine.name.trim()}" [${notForLine.ages.join(',')}] for a ${simC.lifeStage}; ` + brief(text(odd), 200));
  } else check('a push the pie menu does not offer to this Sim -> a note (skipped: every line of this menu is flagged for this Sim)', true, `skipped (lifeStage ${simC.lifeStage}, ${(simMenu.actions || []).length} lines)`);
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
  check('stdout stayed pure JSON', child.errText.trim() === '' || !/Error|throw/.test(child.errText), child.errText.trim() ? 'stderr: ' + brief(child.errText.trim(), 200) : 'stderr empty');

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
  child.stopping = true;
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

  console.log('=== S. safe mode (SIMS2_SAFE_MODE=1): cheats, needs and teleporting are not offered; the rest works as before ===');
  const EXPECTED_SAFE = ['get_game_state', 'wait', 'get_sim_wants', 'get_sim_memories', 'list_objects', 'get_object_actions', 'push_interaction', 'cancel_interaction', 'cancel_current_interaction', 'set_global', 'get_global', 'show_notification', 'bridge_status', 'list_game_functions'];
  writeState(false, 0);
  gameOn();
  start({ SIMS2_SAFE_MODE: '1' });
  await tool('get_game_state');
  const listSafe = await rpc('tools/list', {});
  const namesSafe = (listSafe.result && listSafe.result.tools || []).map(x => x.name);
  const HIDDEN_SAFE = ['run_cheat', 'cheat', 'set_motive', 'teleport_object', 'set_sim_data', 'set_relationship', 'cheat_sim', 'age_up'];
  check(`tools/list names ${EXPECTED_SAFE.length} tools: without ${HIDDEN_SAFE.join(', ')}, with push_interaction, wait and show_notification`, namesSafe.length === EXPECTED_SAFE.length && HIDDEN_SAFE.every(n => !namesSafe.includes(n)) && ['push_interaction', 'wait', 'show_notification', 'set_global', 'get_object_actions', 'list_game_functions'].every(n => namesSafe.includes(n)), namesSafe.join(','));
  game.ran.length = 0;
  for (const [name, args] of [['run_cheat', { command: 'kaching' }], ['cheat', { name: 'max_motives' }], ['set_motive', { sim_id: SIM, motive: 'Hunger', value: 50 }], ['teleport_object', { object_id: SIM, x: 4, y: 7, level: 0 }], ['set_sim_data', { sim_id: SIM, field: 'Cooking Skill', value: 1000 }], ['age_up', { sim_id: SIM }], ['set_global', { name: 'Hour', value: 12 }], ['set_global', { name: '30', value: 0 }]]) {
    const r = await tool(name, args);
    check(`${name} ${JSON.stringify(args)} -> refused by safe mode, nothing sent`, isErr(r) && /safe mode/.test(text(r)) && game.ran.length === 0, brief(text(r), 110));
  }
  const g1 = await tool('set_global', { name: 'Speed', value: 1 });
  const g2 = await tool('set_global', { name: 'Free Will', value: 1 });
  check('set_global still takes "Free Will" and "Speed"', !isErr(g1) && !isErr(g2) && /pong/.test(text(g1)) && /pong/.test(text(g2)), brief(text(g1), 80));
  const hasGame = Boolean(require(path.join(mcpDir, '..', 'tools', 'paths.js')).findGameRoot());
  if (hasGame) {
    const dbgSafe = st(await tool('get_object_actions', { object_id: SIM, include_debug: true, query: 'Teach To|Toss In Air' }));
    check('get_object_actions leaves the starred lines out even with include_debug, and says so', Array.isArray(dbgSafe.actions) && dbgSafe.actions.length > 0 && dbgSafe.actions.every(a => a.debug_only !== true) && /safe mode/.test(dbgSafe.safeMode), brief(dbgSafe.actions.map(a => `${a.action_id}=${a.name.trim()}`), 160));
    game.ran.length = 0;
    const pDebug = await tool('push_interaction', { sim_id: SIM, object_id: SIM, action_id: 124 });
    check('pushing a starred line (124 *Toss In Air) -> refused by safe mode, nothing sent', isErr(pDebug) && /debug line/.test(text(pDebug)) && game.ran.length === 0, brief(text(pDebug), 170));
  } else console.log('  (the starred lines are not checked: the game was not found on this computer)');
  game.ran.length = 0;
  const pPlain = await tool('push_interaction', { sim_id: SIM, object_id: OBJ, action_id: 0 });
  check('an ordinary pie-menu line is still queued', !isErr(pPlain) && new RegExp('Push\\|' + SIM + '\\|' + OBJ + '\\|0').test(text(pPlain)), brief(text(pPlain), 120));
  const statusS = st(await tool('bridge_status'));
  check('bridge_status says that safe mode is on, and what it does not allow', statusS.safeMode && statusS.safeMode.on === true && statusS.safeMode.notOffered.join(',') === HIDDEN_SAFE.concat('run_game_function').join(',') && statusS.safeMode.globals.join(',') === 'Free Will,Speed', brief(statusS.safeMode, 190));
  check('... that no cheat is offered, and that game functions are switched off', Array.isArray(statusS.cheats) && statusS.cheats.length === 0 && statusS.gameFunctions === false, brief({ cheats: statusS.cheats, gameFunctions: statusS.gameFunctions }));
  await stop();

  console.log('=== T. the server started for game functions: run_game_function is offered, checked and sent ===');
  writeState(false, 0);
  gameOn();
  start({ SIMS2_ALLOW_GAME_FUNCTIONS: '1' });
  await tool('get_game_state');
  const listT = await rpc('tools/list', {});
  check('tools/list offers run_game_function', listT.result.tools.some(t => t.name === 'run_game_function') && listT.result.tools.length === EXPECTED_SAFE.length + HIDDEN_SAFE.length + 1, `${listT.result.tools.length} tools`);
  const otherSim = (st0.sims || []).find(s => s.id !== SIM) || { id: OBJ };
  game.ran.length = 0;
  const rf = await tool('run_game_function', { name: 'Soc&Rel: Adjust LTR to Other Sim', object_id: SIM, p0: 10, p1: 1, p2: otherSim.id });
  check('a recipe: adjust LTR -> RunTree|Soc&Rel: Adjust LTR to Other Sim|sim|10|1|other|0, in the game thread', !isErr(rf) && new RegExp('RunTree\\|Soc&Rel: Adjust LTR to Other Sim\\|' + SIM + '\\|10\\|1\\|' + otherSim.id + '\\|0').test(text(rf)) && game.ran.some(a => a.command === `RunTree|Soc&Rel: Adjust LTR to Other Sim|${SIM}|10|1|${otherSim.id}|0`), brief(text(rf), 170));
  const rf4 = await tool('run_game_function', { name: 'Soc&Rel: Adjust LTR From A->B w/ nIDs', object_id: SIM, p0: 10, p1: 1, p2: SIM, p3: otherSim.id });
  check('the fourth parameter reaches the game (RunTree|...|p0|p1|p2|p3)', !isErr(rf4) && game.ran.some(a => a.command === `RunTree|Soc&Rel: Adjust LTR From A->B w/ nIDs|${SIM}|10|1|${SIM}|${otherSim.id}`), brief(text(rf4), 170));
  const rf2 = await tool('run_game_function', { name: 'Long Term Aspiration - Modify Points', object_id: SIM, p0: 12345, p1: 30000 });
  check('... a parameter left out is 0', !isErr(rf2) && new RegExp('\\|' + SIM + '\\|12345\\|30000\\|0').test(text(rf2)), brief(text(rf2), 150));
  game.ran.length = 0;
  const rfKill = await tool('run_game_function', { name: 'Kill Sim', object_id: SIM });
  const rfNo = await tool('run_game_function', { name: 'No Such Function', object_id: SIM });
  const rfVisitor = await tool('run_game_function', { name: 'Soc&Rel: Adjust LTR to Other Sim', object_id: (st0.sims || []).find(s => !s.controllable) ? (st0.sims || []).find(s => !s.controllable).id : 999999, p0: 1, p1: 1, p2: SIM });
  check('refused, nothing sent: a function that kills, a name the game does not have, a Sim who is not controllable', isErr(rfKill) && isErr(rfNo) && isErr(rfVisitor) && game.ran.length === 0, brief(text(rfKill), 80) + ' | ' + brief(text(rfNo), 80));
  game.ran.length = 0;
  const rfSim = await tool('run_game_function', { name: 'Age - Am I an Elder?', object_id: SIM, as_sim: true });
  const rfSimD = st(rfSim);
  check('as_sim -> RunTreeInSim|name|sim|p0..p3 (four parameters), answered from the Sim\'s context', !isErr(rfSim) && game.ran.some(a => a.command === `RunTreeInSim|Age - Am I an Elder?|${SIM}|0|0|0|0`) && /"mode": "as the Sim"/.test(text(rfSim)) && rfSimD.ok === true && rfSimD.returned === 'true', brief(text(rfSim), 170));
  const rfObj = await tool('run_game_function', { name: 'Age - Am I an Elder?', object_id: OBJ, as_sim: true });
  check('as_sim needs a Sim of the lot', isErr(rfObj), brief(text(rfObj), 120));
  const simMe = (st0.sims || []).find(s => s.id === SIM), simOther = (st0.sims || []).find(s => s.id === otherSim.id);
  game.ran.length = 0;
  const rel = await tool('set_relationship', { sim_a: SIM, sim_b: otherSim.id, ltr: 80, str: 70, set: ['love'], clear: ['enemy'] });
  check('set_relationship -> SetRel LTR, SetRel STR, RelFlag ...|1, RelFlag ...|0 by neighbor ids, in the game thread', !isErr(rel) && simOther && game.ran.some(a => a.command === `SetRel|${simMe.neighborId}|${simOther.neighborId}|LTR|80`) && game.ran.some(a => a.command === `SetRel|${simMe.neighborId}|${simOther.neighborId}|STR|70`) && game.ran.some(a => a.command === `RelFlag|${simMe.neighborId}|${simOther.neighborId}|Love|1`) && game.ran.some(a => a.command === `RelFlag|${simMe.neighborId}|${simOther.neighborId}|Enemy|0`), brief(text(rel), 170));
  const relAway = await tool('set_relationship', { sim_a: SIM, neighbor_b: 4242, ltr: -50 });
  const relBoth = await tool('set_relationship', { sim_a: SIM, sim_b: otherSim.id, neighbor_b: 4242, ltr: 10 });
  const relNone = await tool('set_relationship', { sim_a: SIM, sim_b: otherSim.id });
  const relRange = await tool('set_relationship', { sim_a: SIM, sim_b: otherSim.id, ltr: 101 });
  const relMark = await tool('set_relationship', { sim_a: SIM, sim_b: otherSim.id, set: ['best_friend_forever'] });
  check('set_relationship: a Sim elsewhere by neighbor id; refused: both or neither Sim B, nothing to do, out of range, an unknown mark', !isErr(relAway) && game.ran.some(a => a.command === `SetRel|${simMe.neighborId}|4242|LTR|-50`) && isErr(relBoth) && isErr(relNone) && isErr(relRange) && isErr(relMark), brief(text(relAway), 100) + ' | ' + brief(text(relMark), 100));
  // cheat_sim: the lines of the cheat objects that change a Sim itself
  const csTeen = (st0.sims || []).find(s => s.controllable && ['baby', 'toddler', 'child', 'teen'].includes(s.lifeStage));
  const csAdult = (st0.sims || []).find(s => s.controllable && ['adult', 'elder'].includes(s.lifeStage));
  const csZombieYoung = await tool('cheat_sim', { action: 'become_zombie', sim_id: csTeen ? csTeen.id : 999999 });
  const csAspBad = await tool('cheat_sim', { action: 'set_aspiration', sim_id: SIM, value: 'fame' });
  const csUnknown = await tool('cheat_sim', { action: 'fly', sim_id: SIM });
  check('cheat_sim refuses: a zombie younger than an adult (seen in play: a broken panel), an unknown aspiration, an unknown action - nothing sent', isErr(csZombieYoung) && isErr(csAspBad) && isErr(csUnknown) && /adults and older/.test(text(csZombieYoung)) && /pleasure, romance/.test(text(csAspBad)), brief(text(csZombieYoung), 110));
  game.ran.length = 0;
  const csAsp = await tool('cheat_sim', { action: 'set_aspiration', sim_id: SIM, value: 'Knowledge' });
  check('cheat_sim set_aspiration knowledge -> RunTreeInSim|Aspiration - Cheat|sim|6|<score>|0|0 in the Sim\'s context', !isErr(csAsp) && game.ran.some(a => a.command.startsWith(`RunTreeInSim|Aspiration - Cheat|${SIM}|6|`)), brief(text(csAsp), 150));
  game.ran.length = 0;
  const csVamp = await tool('cheat_sim', { action: csAdult ? 'become_vampire' : 'cure_vampire', sim_id: csAdult ? csAdult.id : SIM });
  check('cheat_sim become_vampire -> RunTreeInSim|Vampire - Become Vampire|sim|0|0|0|0, then GetPFlag', !isErr(csVamp) && game.ran.some(a => a.command === `RunTreeInSim|Vampire - Become Vampire|${csAdult ? csAdult.id : SIM}|0|0|0|0`) && game.ran.some(a => a.command === `GetPFlag|${csAdult ? csAdult.id : SIM}|Vampire`), brief(text(csVamp), 150));
  game.ran.length = 0;
  const csCure = await tool('cheat_sim', { action: 'cure_zombie', sim_id: csAdult ? csAdult.id : SIM });
  check('cheat_sim cure_zombie -> SetPFlag|sim|Is Zombie|0, then GetPFlag', !isErr(csCure) && game.ran.some(a => a.command === `SetPFlag|${csAdult ? csAdult.id : SIM}|Is Zombie|0`) && game.ran.some(a => a.command.startsWith(`GetPFlag|${csAdult ? csAdult.id : SIM}|Is Zombie`)), brief(text(csCure), 150));
  const statusT = st(await tool('bridge_status'));
  check('bridge_status says that game functions are allowed here', statusT.gameFunctions === true && statusT.cheats.includes('money'), brief({ gameFunctions: statusT.gameFunctions, cheats: statusT.cheats.length }));
  await stop();

  console.log('=== U. cheat_sim for a visitor, a member without a portrait and a technical NPC; a tree as the Sim always with four parameters ===');
  // three Sims made from the line of the controllable one: a visitor of another family, a technical NPC (Person Type 1:
  // the ghost of a dead Sim at its urn had it on 2026-12-22), and a member of the household without a portrait
  const baseLine = liveState.split(/\r?\n/).find(l => l.startsWith(`SIM ${SIM} |`));
  const simMade = (id, changes) => `SIM ${id} | ` + baseLine.replace(/^SIM \d+ \| /, '').split(' | ')
    .filter(p => !Object.keys(changes).some(k => p.startsWith(k + '=')))
    .concat(Object.entries(changes).map(([k, v]) => `${k}=${v}`)).join(' | ');
  const VIS = SIM + 100000, GHOST = SIM + 200000, UNS = SIM + 300000;
  const madeState = liveState.replace(/^sims: /m, [simMade(VIS, { 'family number': 77, 'neighbor id': 777001 }), simMade(GHOST, { 'family number': 0, 'Person Type': 1, 'neighbor id': 777002 }), simMade(UNS, { 'Unselectable Sim': 1 })].join('\n') + '\nsims: ');
  // the pretend game does not rewrite state.txt: it is written young before every call
  const writeMade = paused => { fs.writeFileSync(f('state.txt'), madeState.replace(/paused \S+/, paused ? 'paused 1' : 'paused 0')); age(f('state.txt'), 0); };
  const T = async (name, args) => { writeMade(false); return tool(name, args); };
  // the pretend game itself first: it must know the grammar of zz_game_thread.lua, or the checks below prove nothing
  const fakeMem = { flags: new Map(), file: n => f(n) };
  const g = c => gameThreadAnswer(c, {}, fakeMem);
  check('the pretend game answers like the controller\'s script: other commands as before; RunTree from the controller; a tree as the Sim with exactly four parameters, with or without a GUID, otherwise unknown; the flags of a Sim kept',
    g('Push|4|1|0|97') === 'pong (game thread)' && g('SetGlob|Speed|2') === 'pong (game thread)'
    && g('RunTree|Wants - Refresh All - Recalc|4|0|0|0|0') === 'RunTree Wants - Refresh All - Recalc on 4 -> ok true'
    && g('RunTreeInSim|Selectable: Set|4|4|0|0|0') === 'RunTreeInSim Selectable: Set as 4 -> ok; in sim: 1|4|true'
    && g('RunTreeInSim|Cure Vampirism|4|0|0|0|0|2411682807') === 'RunTreeInSim Cure Vampirism as 4 -> ok; in sim: 1|4|true'
    && g('RunTreeInSim|Selectable: Set|4|4') === 'unknown command' && g('RunTreeInSim|Cure Vampirism|4|0|0|0|0|2411682807|9') === 'unknown command'
    && g('GetPFlag|4|Vampire') === 'GetPFlag Vampire (1) of 4 -> false' && g('SetPFlag|4|Vampire|1') === 'SetPFlag Vampire (1) of 4 := 1 -> ok, now 1' && g('GetPFlag|4|Vampire') === 'GetPFlag Vampire (1) of 4 -> true',
    [g('Push|4|1|0|97'), g('RunTreeInSim|Selectable: Set|4|4|0|0|0'), g('RunTreeInSim|Selectable: Set|4|4'), g('GetPFlag|4|Vampire')].join(' ; '));
  writeMade(false);
  gameOn();
  start({ SIMS2_ALLOW_GAME_FUNCTIONS: '1' });
  await tool('get_game_state');
  game.ran.length = 0;
  const uGhost = [];
  for (const action of ['make_selectable', 'move_in', 'make_unselectable']) uGhost.push(await T('cheat_sim', { action, sim_id: GHOST }));
  check('make_selectable, move_in, make_unselectable for a technical NPC (Person Type 1) -> refused by the server before anything is sent', uGhost.every(isErr) && uGhost.every(r => /technical NPC/.test(text(r))) && game.ran.length === 0, brief(text(uGhost[0]), 170));
  game.ran.length = 0;
  const uVis = st(await T('cheat_sim', { action: 'make_selectable', sim_id: VIS }));
  check('make_selectable for a visitor -> RunTreeInSim|Selectable: Set|visitor|visitor|0|0|0, answered from the Sim\'s context', !isErr(uVis) && uVis.ok === true && uVis.returned === 'true' && game.ran.map(a => a.command).join(' ; ') === `RunTreeInSim|Selectable: Set|${VIS}|${VIS}|0|0|0`, brief(text(uVis), 200) + '  commands: ' + brief(game.ran.map(a => a.command).join(' ; '), 160));
  check('... the note says the Sim still belongs to another family until move_in', /another family/.test(uVis.note), brief(uVis.note, 170));
  game.ran.length = 0;
  const uMove = st(await T('cheat_sim', { action: 'move_in', sim_id: VIS }));
  check('move_in for a visitor -> Selectable: Set, then Move In - Normal, each with four parameters (one was sent with one parameter: "unknown command" to the controller)', !isErr(uMove) && uMove.ok === true && game.ran.map(a => a.command).join(' ; ') === `RunTreeInSim|Selectable: Set|${VIS}|${VIS}|0|0|0 ; RunTreeInSim|Move In - Normal|${VIS}|0|0|0|0`, brief(game.ran.map(a => a.command).join(' ; '), 220));
  game.ran.length = 0;
  const uMember = await T('cheat_sim', { action: 'move_in', sim_id: SIM });
  const uUnsel = await T('cheat_sim', { action: 'move_in', sim_id: UNS });
  check('move_in for a member of the household, with or without a portrait -> refused, nothing sent (for the portrait: make_selectable)', isErr(uMember) && isErr(uUnsel) && /member of the household/.test(text(uMember)) && /make_selectable/.test(text(uUnsel)) && game.ran.length === 0, brief(text(uUnsel), 170));
  game.ran.length = 0;
  const uBack = st(await T('cheat_sim', { action: 'make_selectable', sim_id: UNS }));
  const uAway = st(await T('cheat_sim', { action: 'make_unselectable', sim_id: SIM }));
  check('make_selectable for a member without a portrait, make_unselectable for one with it -> Selectable: Set / Selectable: Unselect Sim on the Sim', !isErr(uBack) && uBack.ok === true && /portrait back/.test(uBack.note) && !isErr(uAway) && uAway.ok === true && game.ran.some(a => a.command === `RunTreeInSim|Selectable: Set|${UNS}|${UNS}|0|0|0`) && game.ran.some(a => a.command === `RunTreeInSim|Selectable: Unselect Sim|${SIM}|${SIM}|0|0|0`), brief(game.ran.map(a => a.command).join(' ; '), 220));
  if (csAdult) {
    game.ran.length = 0;
    const A = csAdult.id;
    const uZom = st(await T('cheat_sim', { action: 'become_zombie', sim_id: A }));
    const uCure = st(await T('cheat_sim', { action: 'cure_zombie', sim_id: A }));
    check('become_zombie -> SetPFlag Is Zombie 1, the flag read back true; cure_zombie -> 0, read back false', uZom.ok === true && uZom.isNow === true && uCure.ok === true && uCure.isNow === false && game.ran.some(a => a.command === `SetPFlag|${A}|Is Zombie|1`) && game.ran.some(a => a.command === `SetPFlag|${A}|Is Zombie|0`), brief(game.ran.map(a => a.command).join(' ; '), 220));
    game.ran.length = 0;
    const uPlant = st(await T('cheat_sim', { action: 'cure_plantsim', sim_id: A }));
    check('cure_plantsim -> four steps with four parameters each (the first was sent with one parameter, the last with two and the GUID)', uPlant.ok === true && game.ran.map(a => a.command).join(' ; ') === [`RunTreeInSim|Plantsim - Disable Unused Motives for Plantsim|${A}|1|0|0|0`, `SetPFlag|${A}|Is Plantman|0`, `RunTreeInSim|Witch - Refresh Clothing and Skins|${A}|0|0|0|0`, `RunTreeInSim|Memory - Cure Plantmanism|${A}|${csAdult.neighborId}|${csAdult.neighborId}|0|0|${parseGuid('0x121405F9')}`, `GetPFlag|${A}|Is Plantman`].join(' ; '), brief(game.ran.map(a => a.command).join(' ; '), 320));
  } else check('become / cure on an adult or elder -> every step with four parameters (skipped: the lot of the sample has no adult or elder)', true, 'skipped');
  gameOn({ refuseInSim: [SIM] });	// the controller refuses a tree in the context of this Sim, as it does for a technical NPC
  game.ran.length = 0;
  const uRef = st(await T('run_game_function', { name: 'Age - Am I an Elder?', object_id: SIM, as_sim: true }));
  check('a refusal by the controller before anything runs in the Sim\'s context is the note of the answer, and is not tried again', uRef.ok === false && /Refused by the controller in the game: technical NPC/.test(text(uRef)) && game.ran.filter(a => a.command.startsWith('RunTreeInSim|')).length === 1, brief(uRef.note, 200));
  gameOn();
  await stop();

  console.log('=== V. threadError: an error of the controller\'s thread that is over is lastThreadError, not threadError ===');
  fs.writeFileSync(f('thread_error.txt'), 'bridge\\game_thread\\zz_game_thread.lua:300: attempt to index a nil value\n'); age(f('thread_error.txt'), 600);
  writeMade(false);
  game.ran.length = 0;
  start();	// a server that has just started: no command of the game thread answered yet
  await tool('get_game_state');
  const e1 = st(await T('bridge_status'));
  check('an error ten minutes old and nothing answered yet: bridge_status asks the thread with a Ping; answered -> threadError null, the error as lastThreadError with recovered', e1.threadError === null && e1.lastThreadError && e1.lastThreadError.recovered === true && /attempt to index/.test(e1.lastThreadError.text) && e1.lastThreadError.ageSeconds >= 599 && game.ran.some(a => a.command === 'Ping'), brief(e1.lastThreadError, 220));
  game.ran.length = 0;
  const e2 = st(await T('bridge_status'));
  check('... and is not asked again while no new error comes', e2.threadError === null && e2.lastThreadError.recovered === true && !game.ran.some(a => a.command === 'Ping'), brief(e2.lastThreadError, 160));
  game.stop(); game = null;	// nobody answers now
  fs.writeFileSync(f('thread_error.txt'), 'another one\n');
  writeMade(false);
  const e3 = await rpc('tools/call', { name: 'bridge_status', arguments: {} }, 30000);	// DumpObj (8 s) and the Ping (10 s) are waited for in full
  const e3d = st(e3);
  // DumpObj goes through the per-frame channel in any case (and is waited for in full when nobody answers): what must not be left is a command of the thread
  check('a new error and nobody answering the Ping -> threadError with its text, its age and why nothing is known; lastThreadError without recovered', !e3.timeout && e3d.threadError && /another one/.test(e3d.threadError.text) && e3d.threadError.ageSeconds >= 10 && /not answered within 10 s/.test(e3d.threadError.note) && e3d.lastThreadError && e3d.lastThreadError.recovered !== true, brief(e3d.threadError || e3, 220));
  check('... and the Ping nobody answered was taken back', empty('queue.txt'), JSON.stringify(content('queue.txt')));
  gameOn();
  fs.writeFileSync(f('thread_error.txt'), 'a third one\n');
  writeMade(true);
  game.ran.length = 0;
  const e4 = st(await tool('bridge_status', {}));
  check('the game paused: nothing is sent to the thread, the error is given as not known to be over', e4.threadError && /a third one/.test(e4.threadError.text) && /paused/.test(e4.threadError.note) && game.ran.every(a => a.command.startsWith('DumpObj')) && empty('queue.txt'), brief(e4.threadError, 220));
  writeMade(false);
  const e5ok = await tool('set_global', { name: 'Speed', value: 2 });
  const e5 = st(await tool('bridge_status', {}));
  game.ran.length = 0;
  const e6 = st(await tool('bridge_status', {}));
  check('a command of the game thread answered after the error -> recovered by that alone, and no Ping', !isErr(e5ok) && e5.threadError === null && e5.lastThreadError.recovered === true && e6.threadError === null && game.ran.every(a => a.command.startsWith('DumpObj')), brief(e5.lastThreadError, 200));
  fs.unlinkSync(f('thread_error.txt'));
  const e7 = st(await tool('bridge_status', {}));
  check('no file -> null for both', e7.threadError === null && e7.lastThreadError === null);
  await stop();

  console.log(bad ? `(${bad} FAILED)` : '(all passed)');
  process.exitCode = bad ? 1 : 0;
  if (game) game.stop();
})().catch(err => { console.log('TEST CRASHED: ' + (err && err.stack || err)); try { child.kill(); } catch (e) { /* ignore */ } if (game) game.stop(); process.exitCode = 2; });
