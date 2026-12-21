// Pretend game for checks without the game: answers whatever appears in command.txt / queue.txt of a folder
// the way the Lua bridge scripts do, including their rule for stamped commands ("@<seconds>|<command>":
// older than 15 s in command.txt, 30 s in queue.txt -> refused, nothing is run).
// As a module:  const fake = fakeGame(folder, { clockOffset, noClock }); fake.start(); fake.stop();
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
function bridgeAnswer(cmdFile, content, options = {}) {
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
  return { command: line, result };
}

function fakeGame(dir, options = {}) {
  const f = n => path.join(dir, n);
  let timer = null;
  const ran = [];
  const tick = () => {
    for (const [cmdFile, resFile] of CHANNELS) {
      if (!fs.existsSync(f(cmdFile))) continue;
      const c = fs.readFileSync(f(cmdFile), 'utf8');
      if (c.trim() === '') continue;
      fs.writeFileSync(f(cmdFile), '');
      const a = bridgeAnswer(cmdFile, c, options);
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

module.exports = { fakeGame, bridgeAnswer, MAX_AGE };

if (require.main === module) {
  const args = process.argv.slice(2);
  const dir = args[0], seconds = Number(args[1] || 7);
  const flag = name => args.includes(name) ? Number(args[args.indexOf(name) + 1]) : undefined;
  if (!dir || !fs.existsSync(dir)) { console.log('usage: node fakegame.js <bridgeFolder> [seconds] [--clock-offset <seconds>] [--no-clock]'); process.exit(1); }
  const game = fakeGame(dir, { clockOffset: flag('--clock-offset') || 0, noClock: args.includes('--no-clock') });
  game.start();
  setTimeout(() => { game.stop(); process.exit(0); }, seconds * 1000);
}
