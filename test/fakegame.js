// Pretend game for command-line checks of tools\bridge.js: for N seconds answers whatever appears in
// command.txt / queue.txt of the given folder the way the Lua bridge scripts do. Never touches the game.
// usage: node fakegame.js <bridgeFolder> [seconds]
'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.argv[2], seconds = Number(process.argv[3] || 7);
const f = n => path.join(dir, n);
const end = Date.now() + seconds * 1000;
const timer = setInterval(() => {
  for (const [cmdFile, resFile, answer] of [['queue.txt', 'queue_result.txt', 'pong (game thread)'], ['command.txt', 'result.txt', 'pong']]) {
    if (!fs.existsSync(f(cmdFile))) continue;
    const c = fs.readFileSync(f(cmdFile), 'utf8');
    if (c.trim() === '') continue;
    fs.writeFileSync(f(cmdFile), '');
    fs.writeFileSync(f(resFile), `command: ${c.trim()}\nresult: ${answer}\nEND\n`);
  }
  if (Date.now() > end) { clearInterval(timer); process.exit(0); }
}, 120);
