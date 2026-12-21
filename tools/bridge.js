// Talks to the bridge script inside the running game through the report folder. Towards the game it only
// writes command.txt / reload.txt, which the bridge consumes.
// usage:
//   node bridge.js state                 parsed state.txt (JSON)
//   node bridge.js raw [state|tables|objects|loader|result|error|last]   file as written by the game
//   node bridge.js cmd "<command>"       one command, waits for result.txt
//   node bridge.js run <list.txt>        commands one per line ('#' = comment); after each one it waits
//                                        for the next heartbeat, and stops when the game no longer responds
//   node bridge.js reload                asks the game to reload llm_bridge\scripts, waits for loader.txt
//   node bridge.js send <script.lua>     copies a script into llm_bridge\scripts and reloads
// options: --dir <bridgeFolder>  --timeout <seconds>
'use strict';
const fs = require('fs');
const path = require('path');

const { userDir } = require('./paths');

const args = process.argv.slice(2);
let dir = path.join(userDir(), 'llm_bridge'), timeout = 20;
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dir') dir = args[++i];
  else if (args[i] === '--timeout') timeout = Number(args[++i]);
  else pos.push(args[i]);
}
const [what, a1] = pos;
const file = n => path.join(dir, n);
const exists = n => fs.existsSync(file(n));
const read = n => (exists(n) ? fs.readFileSync(file(n), 'utf8') : null);
const write = (n, s) => fs.writeFileSync(file(n), s);
const mtime = n => (exists(n) ? fs.statSync(file(n)).mtimeMs : 0);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const num = s => { if (s === undefined || s === null || s === '?') return NaN; return Number(String(s).replace(',', '.')); };

// state.txt -> object
function parseState() {
  const text = read('state.txt');
  if (text === null) return null;
  const st = { raw: text, sims: [], rels: [] };
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = /^clock: (\S+):\S+:\S+\s+day (\S+)\s+speed (\S+)\s+paused (\S+)\s+free will (\S+)/.exec(line))) { st.hour = num(m[1]); st.day = num(m[2]); st.speed = num(m[3]); st.paused = num(m[4]); st.freeWill = num(m[5]); continue; }
    if ((m = /^family: (\S+) (.*?)\s+funds (\S+)\s+house (\S+)\s+zoning (\S+)\s+selected (\S+)/.exec(line))) { st.family = { id: num(m[1]), name: m[2], funds: num(m[3]), house: num(m[4]), zoning: num(m[5]), selected: num(m[6]) }; continue; }
    if ((m = /^SIM (\d+) \| (.*)$/.exec(line))) {
      const sim = { id: num(m[1]) };
      for (const part of m[2].split(' | ')) { const k = part.lastIndexOf('='); if (k > 0) sim[part.slice(0, k)] = part.slice(k + 1); }
      sim.nid = num(sim['neighbor id']); sim.age = num(sim['Person Age']); sim.gender = num(sim['Gender(0=male/1=female)']);
      sim.motives = {};
      for (const k of ['Energy', 'Comfort', 'Hunger', 'Hygiene', 'Bladder', 'Environment', 'Social', 'Fun', 'Mood']) if (sim[k] !== undefined) { sim.motives[k] = num(sim[k]); delete sim[k]; }
      st.sims.push(sim); continue;
    }
    if ((m = /^REL (\d+)-(\d+) LTR=(\S+) STR=(\S+) flags=(\S+) \[(.*)\]/.exec(line))) { st.rels.push({ a: num(m[1]), b: num(m[2]), ltr: num(m[3]), str: num(m[4]), flags: m[5], marks: m[6].split(',').filter(Boolean) }); continue; }
  }
  return st;
}

// waits until state.txt is rewritten by a heartbeat (the game is alive and on a lot)
function alive(limit) {
  const started = Date.now(), m0 = mtime('state.txt');
  while (Date.now() - started < limit * 1000) { sleep(300); if (mtime('state.txt') > m0 + 50) return true; }
  return false;
}

// state.txt is rewritten every 3 seconds while a lot is loaded, by the same callback that reads commands:
// a fresh file means a command is picked up at once; a stale one means nobody would read it now.
function reporting() { return exists('state.txt') && Date.now() - mtime('state.txt') < 15000; }
// leftovers nobody waits for any more (older than any timeout) must not be run by the game at its next start
function sweep() { for (const n of ['command.txt', 'queue.txt']) { if (exists(n) && Date.now() - mtime(n) >= 30000 && (read(n) || '').trim() !== '') write(n, ''); } }
// after a timeout the command is taken back, so that the game cannot run it later (only if the file still holds it)
function takeBack(name, text) { try { if ((read(name) || '').trim() === String(text).trim()) write(name, ''); } catch (err) { /* leave it */ } }
// every command carries the second it was written ("@<seconds>|<command>"): the bridge scripts in the game throw
// away a command older than their limit (15 s here, 30 s in the game thread), so one left by a session that was
// killed while it waited can never run later, on another lot
const stamp = text => '@' + Math.floor(Date.now() / 1000) + '|' + text;

function cmd(text) {
  sweep();
  if (!reporting()) return '(refused, nothing sent: the game is not writing state.txt - is it running on a lot?)';
  const started = Date.now(), limit = timeout * 1000, written = stamp(text);
  try { fs.unlinkSync(file('result.txt')); } catch (err) { /* none yet */ }
  write('command.txt', written + '\n');
  while (Date.now() - started < limit) { sleep(250); if (exists('result.txt')) return read('result.txt').trim(); }
  takeBack('command.txt', written);
  return '(no answer within ' + timeout + ' s; the command was taken back so that the game cannot run it later)';
}

// a command for the game's own thread: the controller object (llm_bridge_controller.package) reads queue.txt
// about once a second of unpaused game time. 25 s at most, as in the MCP server: a command nobody has waited
// for that long counts as a leftover and is thrown away by the next command or server start.
function gcmd(text, limit) {
  sweep();
  if (!reporting()) return '(refused, nothing sent: the game is not writing state.txt - is it running on a lot?)';
  if (/paused [1-9]/.test(read('state.txt') || '')) return '(refused, nothing sent: the game is paused, and the controller only runs while the game runs)';
  const started = Date.now(), ms = Math.min(limit || 25, 25) * 1000, written = stamp(text);
  try { fs.unlinkSync(file('queue_result.txt')); } catch (err) { /* none yet */ }
  write('queue.txt', written + '\n');
  while (Date.now() - started < ms) { sleep(400); if (read('queue_result.txt') !== null && mtime('queue_result.txt') >= started - 1000) return read('queue_result.txt').trim(); }
  takeBack('queue.txt', written);
  return '(no answer from the game thread within ' + Math.round(ms / 1000) + ' s; the command was taken back so that the game cannot run it later)';
}

function reload() {
  const started = Date.now();
  write('reload.txt', 'x');
  while (Date.now() - started < timeout * 1000) { sleep(300); if (read('reload.txt') === '') return read('loader.txt'); }
  return '(the game did not react to reload.txt within ' + timeout + ' s)';
}

if (!fs.existsSync(dir)) { console.log('bridge folder not found: ' + dir); process.exit(1); }
// the game answered, but refused the command (too old, actions switched off, RunTree from the per-frame callback)
const refused = r => /^result: REFUSED/m.test(r);
switch (what) {
  case 'state': { const st = parseState(); console.log(st ? JSON.stringify(st, null, 1) : 'state.txt not written yet'); break; }
  case 'raw': console.log(read(a1 || 'state') ?? '(missing: ' + (a1 || 'state') + ')'); break;
  case 'cmd': { const r = cmd(a1); console.log(r); process.exitCode = refused(r) ? 3 : r.startsWith('command:') ? 0 : 2; break; }
  case 'run': {
    const list = fs.readFileSync(a1, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!alive(timeout)) { console.log('the game is not writing state.txt - is it running on a lot?'); process.exitCode = 3; break; }
    for (const line of list) {
      const r = cmd(line);
      console.log(r.replace(/\nEND\s*$/, ''));
      if (!r.startsWith('command:')) { console.log('STOP: no answer to: ' + line); process.exitCode = 3; break; }
      if (refused(r)) { console.log('STOP: the game refused: ' + line); process.exitCode = 3; break; }
      if (!alive(timeout)) { console.log('STOP: the game stopped responding right after: ' + line); process.exitCode = 3; break; }
    }
    break;
  }
  case 'gcmd': { const r = gcmd(a1); console.log(r); process.exitCode = refused(r) ? 3 : /^(command:|result:)/m.test(r) ? 0 : 2; break; }
  case 'grun': {
    const list = fs.readFileSync(a1, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!alive(timeout)) { console.log('the game is not writing state.txt - is it running on a lot?'); process.exitCode = 3; break; }
    for (const line of list) {
      const r = gcmd(line, 25);
      console.log(r.replace(/\nEND\s*$/, ''));
      if (!/^(command:|result:)/m.test(r)) { console.log('STOP: no answer to: ' + line); process.exitCode = 3; break; }
      if (refused(r)) { console.log('STOP: the game refused: ' + line); process.exitCode = 3; break; }
      if (!alive(timeout)) { console.log('STOP: the game stopped responding right after: ' + line); process.exitCode = 3; break; }
    }
    break;
  }
  case 'reload': { const r = reload(); console.log(r ?? ''); break; }
  case 'send': { fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true }); fs.copyFileSync(a1, path.join(dir, 'scripts', path.basename(a1))); const r = reload(); console.log(r ?? ''); break; }
  default: console.log('usage: node bridge.js state | raw <file> | cmd "<command>" | run <list.txt> | gcmd "<command>" | grun <list.txt> | reload | send <script.lua>  [--dir <folder>] [--timeout <s>]\n       cmd/run: per-frame callback (reading state, needs, teleports, cheats); gcmd/grun: game thread (Push|sim|object|number, RunTree)');
}
