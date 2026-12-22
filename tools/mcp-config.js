// Prints the block that registers this server with an MCP client, with the paths of this computer filled in,
// so that nobody has to assemble "node mcp\server.js" and the JSON around it by hand. Nothing is written:
// the block goes to the screen, the rest (where the file of the client is, what to do after) as "#" lines.
//
// node tools\mcp-config.js <claude|cursor|opencode|cline> [--safe] [--functions] [--json] [--env NAME=VALUE ...]
//
// --safe the server starts in safe mode (SIMS2_SAFE_MODE=1): no cheats, needs or teleporting
// --functions the server offers run_game_function (SIMS2_ALLOW_GAME_FUNCTIONS=1): tried in play on 2026-12-22; as_sim needs the controller package of 2026-12-22 (tools\\build-controller.js)
// --json only the block, for a file or a pipe
// --env NAME=VALUE one more environment variable of the server (may be repeated)
//
// The SIMS2_* variables that are set in this shell (SIMS2_GAME_ROOT, SIMS2_USER_DIR, SIMS2_BRIDGE_DIR,
// SIMS2_DOWNLOADS_DIR) are carried into the block; when the game is in its usual place none is needed.
'use strict';

const fs = require('fs');
const path = require('path');

const SERVER_NAME = 'sims2';
const SERVER = path.join(__dirname, '..', 'mcp', 'server.js');
// the SIMS2_* variables of paths, in the order they are documented
const PATH_VARS = ['SIMS2_GAME_ROOT', 'SIMS2_USER_DIR', 'SIMS2_BRIDGE_DIR', 'SIMS2_DOWNLOADS_DIR'];
// what Cline may run without asking: the tools that only read (wait sends nothing to the game either)
const READ_ONLY_TOOLS = ['get_game_state', 'wait', 'get_sim_wants', 'get_sim_memories', 'list_objects', 'get_object_actions', 'bridge_status'];

// What a client needs, and where. notes: lines for the screen; cli: the one line that does the same with the
// client's own command, where there is one.
const CLIENTS = {
 claude: {
 file: () => path.join(process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json'),
 notes: ['Claude Desktop: put the block into the file (merge it with what is there: "sims2" goes under "mcpServers"), then restart Claude Desktop.', 'Check: the "+" of the chat box -> Connectors lists sims2 and its tools. How the model is to play goes into its system prompt.'],
 block: env => ({ mcpServers: { [SERVER_NAME]: { command: 'node', args: [SERVER], ...(Object.keys(env).length ? { env } : {}) } } }),
 },
 cursor: {
 file: () => path.join('.cursor', 'mcp.json'),
 notes: ['Cursor: the block goes into .cursor\\mcp.json of the project (or %USERPROFILE%\\.cursor\\mcp.json for every project), merged with what is there.', 'How the model is to play goes into its system prompt: the descriptions of the tools carry what it must know about the bridge.'],
 block: env => ({ mcpServers: { [SERVER_NAME]: { command: 'node', args: [SERVER], ...(Object.keys(env).length ? { env } : {}) } } }),
 },
 opencode: {
 file: () => 'opencode.json(c)',
 notes: ['OpenCode (V2): the block goes into opencode.json(c) of the project, or into ~/.config/opencode/opencode.json(c) for every project; a change is picked up without a restart.', 'Claude Code reads the same entry, under "mcpServers" of .mcp.json. How the model is to play goes into its system prompt.'],
 cli: env => ['opencode', 'mcp', 'add', SERVER_NAME, '--global', ...Object.entries(env).map(([k, v]) => ['--env', `${k}=${v}`]).flat(), '--', 'node', `"${SERVER}"`].join(' '),
 block: env => ({ $schema: 'https://opencode.ai/config.json', mcp: { servers: { [SERVER_NAME]: { type: 'local', command: ['node', SERVER], ...(Object.keys(env).length ? { environment: env } : {}) } } } }),
 },
 cline: {
 file: () => '~/.cline/data/settings/cline_mcp_settings.json',
 notes: ['Cline: in the Cline panel -> MCP Servers -> Configure -> "Configure MCP Servers" the file opens (cline_mcp_settings.json; the Cline CLI reads ~/.cline/data/settings/cline_mcp_settings.json). Put the block into it, merged with what is there.', 'autoApprove lists only the tools that read, so that a look at the game needs no confirmation; everything that acts still asks.'],
 cli: () => ['cline', 'mcp', 'add', SERVER_NAME, '--yes', '--', 'node', `"${SERVER}"`].join(' '),
 block: env => ({ mcpServers: { [SERVER_NAME]: { command: 'node', args: [SERVER], ...(Object.keys(env).length ? { env } : {}), disabled: false, autoApprove: READ_ONLY_TOOLS } } }),
 },
};

function parseArgs(argv) {
 const client = argv.find(a => !a.startsWith('--') && CLIENTS[a]) || null;
 const env = {};
 for (const name of PATH_VARS) if (process.env[name]) env[name] = process.env[name];
 for (let i = 0; i < argv.length; i++) {
 if (argv[i] === '--safe') env.SIMS2_SAFE_MODE = '1';
 else if (argv[i] === '--functions') env.SIMS2_ALLOW_GAME_FUNCTIONS = '1';
 else if (argv[i] === '--env' && argv[i + 1]) {
 const eq = argv[++i].indexOf('=');
 if (eq <= 0) throw new Error(`--env expects NAME=VALUE, got ${argv[i]}`);
 env[argv[i].slice(0, eq)] = argv[i].slice(eq + 1);
 }
 }
 return { client, env, json: argv.includes('--json') };
}

function build(client, env) {
 const c = CLIENTS[client];
 if (!c) throw new Error(`unknown client "${client}": claude, cursor, opencode or cline`);
 const block = c.block(env);
 return { file: c.file(), notes: c.notes, cli: c.cli ? c.cli(env) : null, json: JSON.stringify(block, null, 2) };
}

module.exports = { build, READ_ONLY_TOOLS };

if (require.main === module) {
 try {
 const { client, env, json } = parseArgs(process.argv.slice(2));
 if (!client) {
 console.log(['Prints the block that registers this server with an MCP client. Nothing is written.', '', 'usage: node tools\\mcp-config.js <claude|cursor|opencode|cline> [--safe] [--functions] [--json] [--env NAME=VALUE ...]', '', ' claude Claude Desktop', ' cursor Cursor', ' opencode OpenCode (V2 config)', ' cline Cline (VS Code, JetBrains, CLI)', '', ' --safe start the server in safe mode: no cheats, needs or teleporting', ' --functions offer run_game_function (the game functions by name; not tried in play)', ' --json only the block', ' --env NAME=VALUE one more environment variable of the server'].join('\n'));
 process.exitCode = 1;
 } else {
 const out = build(client, env);
 if (!json) {
 const lines = [`# ${client}: ${out.file}`, ...out.notes.map(n => `# ${n}`)];
 if (out.cli) lines.push('# or, with the client\'s own command:', `# ${out.cli}`);
 console.log(lines.join('\n') + '\n');
 }
 console.log(out.json);
 if (!fs.existsSync(SERVER)) { console.error(`mcp\\server.js is not at ${SERVER}`); process.exitCode = 1; }
 }
 } catch (err) {
 console.error(err.message);
 process.exitCode = 1;
 }
}
