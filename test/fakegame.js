// Pretend game for checks without the game: answers whatever appears in command.txt / queue.txt of a folder
// the way the Lua bridge scripts do, including their rule for stamped commands ("@<seconds>|<command>":
// older than 15 s in command.txt, 30 s in queue.txt -> refused, nothing is run).
// As a module:  const fake = fakeGame(folder, { clockOffset, noClock, refuseInSim }); fake.start(); fake.stop();
//   refuseInSim    object ids the controller refuses a tree in the context of (a technical NPC there)
// As a program: node fakegame.js <bridgeFolder> [seconds] [--clock-offset <seconds>] [--no-clock]
//   --clock-offset  the game's clock stands this many seconds ahead of the writer's (a command read "later")
//   --no-clock      the game's Lua has no os.time: the age is not checked, as in the bridge scripts
// Never touches the real game.
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_AGE = { 'command.txt': 15, 'queue.txt': 30 };
const CHANNELS = [['command.txt', 'result.txt', 'pong'], ['queue.txt', 'queue_result.txt', 'pong (game thread)']];

// What the bridge scripts answer to the text of a command file: { command, result }.
// For the commands the cheat tools send to the game thread the answer has the shape zz_game_thread.lua gives
// it (gameThreadAnswer); state is the pretend game's memory of the flags of Sims (a Map).
function bridgeAnswer(cmdFile, content, options = {}, state = { flags: new Map() }) {
  let line = String(content).trim();
  let result = CHANNELS.find(c => c[0] === cmdFile)[2];
  const m = /^@(\d+)\|([\s\S]+)$/.exec(line);
  if (m) {
    line = m[2];
    if (!options.noClock) {
      const age = Math.floor(Date.now() / 1000) + (options.clockOffset || 0) - Number(m[1]);
      if (age < 0 || age > MAX_AGE[cmdFile]) result = `REFUSED: the command is ${age} s old (more than ${MAX_AGE[cmdFile]} s): it was left behind by a session that is gone, and is not run`;
    }
  }
  if (cmdFile === 'queue.txt' && result === 'pong (game thread)') result = gameThreadAnswer(line, options, state);
  return { command: line, result };
}

// The answers of zz_game_thread.lua to the commands the cheat tools send. RunTreeInSim takes exactly four
// parameters after the Sim, as in the script: a command with fewer is "unknown command" there (move_in sent
// one and cure_plantsim two until 2026-12-22, which this stand-in now shows). The answer of the Sim's context
// is in the result and in in_sim_result.txt. options.refuseInSim: object ids the controller refuses a tree in
// the context of (a technical NPC is refused there before anything runs).
// In a JavaScript regular expression "|" is "or": every separator of a command is written "\|" here.
function gameThreadAnswer(line, options, state) {
  let m;
  if ((m = /^RunTree\|([^|]+)\|(-?\d+)\|(-?\d+)\|(-?\d+)\|(-?\d+)(?:\|(-?\d+))?\s*$/.exec(line))) return `RunTree ${m[1]} on ${m[2]} -> ok true`;
  if ((m = /^SetPFlag\|(-?\d+)\|([\w -]+)\|([01])\s*$/.exec(line))) {
    state.flags.set(`${m[1]}|${m[2]}`, m[3] === '1');
    return `SetPFlag ${m[2]} (1) of ${m[1]} := ${m[3]} -> ok, now ${m[3]}`;
  }
  if ((m = /^GetPFlag\|(-?\d+)\|([\w -]+)\s*$/.exec(line))) return `GetPFlag ${m[2]} (1) of ${m[1]} -> ${state.flags.get(`${m[1]}|${m[2]}`) ? 'true' : 'false'}`;
  if (line.startsWith('RunTree|')) return 'unknown command';	// its one shape is answered above, as in the script
  if (line.startsWith('RunTreeInSim|')) {
    const r = /^RunTreeInSim\|([^|]+)\|(-?\d+)\|(-?\d+)\|(-?\d+)\|(-?\d+)\|(-?\d+)(?:\|(\d+))?\s*$/.exec(line);
    if (!r) return 'unknown command';
    const [, name, sim] = r;
    if (options.refuseInSim && options.refuseInSim.includes(Number(sim))) return `RunTreeInSim ${name} as ${sim} -> refused: technical NPC (PersonType=1, NPCType=0, MotivesStatic=0)`;
    fs.writeFileSync(state.file('in_sim_result.txt'), `1|${sim}|true\nEND\n`);
    return `RunTreeInSim ${name} as ${sim} -> ok; in sim: 1|${sim}|true`;
  }
  return 'pong (game thread)';
}

// options: clockOffset, noClock (the rule for a stamped command), refuseInSim (object ids), intervalMs
function fakeGame(dir, options = {}) {
  const f = n => path.join(dir, n);
  let timer = null;
  const ran = [];
  const state = { flags: new Map(), file: f };
  const tick = () => {
    for (const [cmdFile, resFile] of CHANNELS) {
      if (!fs.existsSync(f(cmdFile))) continue;
      const c = fs.readFileSync(f(cmdFile), 'utf8');
      if (c.trim() === '') continue;
      fs.writeFileSync(f(cmdFile), '');
      const a = bridgeAnswer(cmdFile, c, options, state);
      ran.push(a);
      // as the real script does: "Objects" writes objects.txt again, which makes it young
      if (a.command === 'Objects' && !/REFUSED/.test(a.result) && fs.existsSync(f('objects.txt'))) {
        const now = new Date();
        fs.utimesSync(f('objects.txt'), now, now);
      }
      fs.writeFileSync(f(resFile), `command: ${a.command}\nresult: ${a.result}\nEND\n`);
    }
  };
  return {
    ran,
    start() { if (!timer) timer = setInterval(tick, options.intervalMs || 100); },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
    tick,
  };
}

module.exports = { fakeGame, bridgeAnswer, gameThreadAnswer, MAX_AGE };

if (require.main === module) {
  const args = process.argv.slice(2);
  const dir = args[0], seconds = Number(args[1] || 7);
  const flag = name => args.includes(name) ? Number(args[args.indexOf(name) + 1]) : undefined;
  if (!dir || !fs.existsSync(dir)) { console.log('usage: node fakegame.js <bridgeFolder> [seconds] [--clock-offset <seconds>] [--no-clock]'); process.exit(1); }
  const game = fakeGame(dir, { clockOffset: flag('--clock-offset') || 0, noClock: args.includes('--no-clock') });
  game.start();
  setTimeout(() => { game.stop(); process.exit(0); }, seconds * 1000);
}
