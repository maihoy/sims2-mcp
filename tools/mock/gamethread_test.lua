-- gamethread_test.lua - runs zz_game_thread.lua (the script the controller object calls inside the game's
-- thread) on a real Lua 5.0 with pretend game functions. Called by mock-test.cmd.
-- usage: lua50 gamethread_test.lua <workDir> <zz_game_thread.lua>      exit code = number of failed checks

local work, script = arg[1], arg[2]
assert(work and script, 'usage: lua50 gamethread_test.lua <workDir> <zz_game_thread.lua>')
local function readAll(p) local f = io.open(p, 'rb'); if not f then return nil end; local s = f:read('*a'); f:close(); return s end
local function writeAll(p, s) local f = assert(io.open(p, 'wb')); f:write(s); f:close(); end

PARAMS, TEMPS, RUNS, CHEATS = {}, {}, 0, {}
function GetPrimitiveParameter(n) return PARAMS[n] end
function SetTemp(n, v) TEMPS[n] = v end
function SetScriptReturnValue(v) RET = v end
function GetUserDirectory() return work end
function ReadFile(p) return readAll(p) or '' end
function WriteFile(p, s) writeAll(p, s) end
function GetObjectData(id, field) return 2 end
ObjData = { ['primitive result'] = 1 }
function ExecuteCommand(c) table.insert(CHEATS, c) end
CachedPerson = { new = function(id) return { setMotive = function() end } end }
-- simulator globals as the game keeps them: an array of shorts by index; index beyond 59 (0x3B) is a game error
SimulatorGlobal = { ['Free Will'] = 30, ['Hour'] = 0 }
GLOBALS = {}
for i = 0, 59 do GLOBALS[i] = 0 end
GLOBALS[30] = 1
function GetSimulatorGlobal(i) if i < 0 or i > 59 then error('global out of range', 0) end return GLOBALS[i] or 0 end
function SetSimulatorGlobal(i, v) if i < 0 or i > 59 then error('global out of range', 0) end GLOBALS[i] = v end
-- the wall clock as the game's Lua gives it: ours to set
NOW = 1800000000
os.time = function() return NOW end

local bridge = work .. '/llm_bridge'
-- RunTree as the game has it here: "Sub - In Sim Stack" starts a tree in the stack of the Sim given as the third
-- argument, where (in the game) the LUA primitive runs zz_in_sim.lua: it answers in in_sim_result.txt with the
-- stamp of the request, the running object (the Sim) and the tree's true. Any other tree is counted.
INSIMS = 0
-- RunTree as the game has it here: "Sub - In Sim Stack" starts a tree in the stack of the Sim given as the third
-- argument, where (in the game) the LUA primitive runs zz_in_sim.lua: it answers in in_sim_result.txt with the
-- stamp of the request, the running object (the Sim) and the tree's true. Any other tree is counted.
-- The object manager knows the objects and Sims the commands below name; any other id is not on the lot.
ON_LOT = { [325] = true, [352] = true, [173] = true, [201] = true, [400] = true, [353] = true, [401] = true }
GlobalObjManager = { verifyObjectId = function(self, id) return ON_LOT[id] or false end }
function RunTree(name, a, b, c, d)
	if name == 'Sub - In Sim Stack' then
		INSIMS = INSIMS + 1
		local req = readAll(bridge .. '/in_sim_request.txt') or ''
		writeAll(bridge .. '/in_sim_result.txt', string.sub(req, 1, (string.find(req, '|') or 1) - 1) .. '|' .. tostring(b) .. '|true\nEND\n')
		return true
	end
	RUNS = RUNS + 1
	return true
end
local function run() local f = assert(loadfile(script)); RET = nil; f(); return RET end
local function squash(p) return (string.gsub(string.gsub(readAll(p) or '', '%s+', ' '), '%s+$', '')) end	-- Lua 5.0: no "s:gsub(...)", only string.gsub(s, ...)
local bad = 0
local function expect(label, got, want)
	local ok = tostring(got) == tostring(want)
	if not ok then bad = bad + 1 end
	print(string.format('[game thread] %-44s %s  (got %s, expected %s)', label, ok and 'ok  ' or 'FAIL', tostring(got), tostring(want)))
end

writeAll(bridge .. '/queue.txt', '')
PARAMS = {}; expect('nothing queued -> return value', run(), false)
writeAll(bridge .. '/queue.txt', '  Push|325|352|4 \n')
expect('Push -> return value', run(), true)
expect('Push -> Temp 1 (the Sim)', TEMPS[1], 325)
expect('Push -> Temp 2 (the object)', TEMPS[2], 352)
expect('Push -> Temp 3 (the interaction)', TEMPS[3], 4)
expect('Push -> Temp 4..7 default 0', (TEMPS[4] == 0 and TEMPS[5] == 0 and TEMPS[6] == 0 and TEMPS[7] == 0), true)
expect('Push -> queue pre-cleared against retry loop', readAll(bridge .. '/queue.txt'), '')
writeAll(bridge .. '/queue.txt', 'Push|325|173|0|97|11|22|33\n')
expect('Push with params -> return value', run(), true)
expect('Push with params -> Temp 4 (p0)', TEMPS[4], 97)
expect('Push with params -> Temp 5 (p1)', TEMPS[5], 11)
expect('Push with params -> Temp 6 (p2)', TEMPS[6], 22)
expect('Push with params -> Temp 7 (p3)', TEMPS[7], 33)
PARAMS = { [0] = 17, [1] = 7, [2] = 1 }
expect('report: pushed -> return value', run(), false)
expect('report: pushed -> text', squash(bridge .. '/queue_result.txt'), 'result: Push -> ok END')
expect('report -> queue cleared', readAll(bridge .. '/queue.txt'), '')
PARAMS = { [0] = 17, [1] = 7, [2] = 0 }
run()
expect('report: refused -> text', squash(bridge .. '/queue_result.txt'), 'result: Push -> refused (primitive result 2) END')
PARAMS = {}	-- back to poll mode
writeAll(bridge .. '/queue.txt', 'Ping\n')
run()
expect('Ping -> text', squash(bridge .. '/queue_result.txt'), 'command: Ping result: pong (game thread) END')
writeAll(bridge .. '/queue.txt', 'RunTree|Interaction - Eat|325|0|0|0\n')
run()
expect('RunTree in the thread -> calls', RUNS, 1)
writeAll(bridge .. '/queue.txt', 'Cheat|maxmotives\n')
run()
expect('Cheat -> executed', CHEATS[1], 'maxmotives')
writeAll(bridge .. '/queue.txt', 'nonsense\n')
run()
expect('unknown command -> text', squash(bridge .. '/queue_result.txt'), 'command: nonsense result: unknown command END')
writeAll(bridge .. '/queue.txt', 'GetGlob|Free Will\n')
run()
expect('GetGlob by name -> text', squash(bridge .. '/queue_result.txt'), 'command: GetGlob|Free Will result: GetGlob Free Will (30) -> 1 END')
writeAll(bridge .. '/queue.txt', 'SetGlob|Free Will|0\n')
run()
expect('SetGlob by name -> text', squash(bridge .. '/queue_result.txt'), 'command: SetGlob|Free Will|0 result: SetGlob Free Will (30) := 0 -> ok, now 0 END')
expect('SetGlob by name -> the global itself', GLOBALS[30], 0)
writeAll(bridge .. '/queue.txt', 'SetGlob|0|7\n')
run()
expect('SetGlob by index -> text', squash(bridge .. '/queue_result.txt'), 'command: SetGlob|0|7 result: SetGlob 0 (0) := 7 -> ok, now 7 END')
expect('SetGlob by index -> the global itself', GLOBALS[0], 7)
writeAll(bridge .. '/queue.txt', 'SetGlob|No Such Global|1\n')
run()
expect('SetGlob unknown name -> text', squash(bridge .. '/queue_result.txt'), 'command: SetGlob|No Such Global|1 result: SetGlob No Such Global -> unknown simulator global END')
writeAll(bridge .. '/queue.txt', 'SetGlob|999|1\n')
run()
expect('SetGlob out of range -> error text, no crash', (string.find(squash(bridge .. '/queue_result.txt'), 'result: SetGlob 999 %(999%) := 1 %-> error global out of range END$') ~= nil), true)
expect('SetGlob out of range -> nothing written', GLOBALS[59], 0)
-- Controllable Sim guard tests (visitors, unselectable Sims, technical NPCs like *NPC - Penguin)
SimulatorGlobal['Current Family'] = 20
GLOBALS[20] = 5
PersonData = { ['family number'] = 1, ['Person Type'] = 2, ['Unselectable Sim'] = 3, ['NPC Type'] = 4, ['Motives Static?'] = 5 }
local mockSimData = {
	[325] = { [1] = 5, [2] = 0, [3] = 0, [4] = 0, [5] = 0 }, -- active household member
	[400] = { [1] = 9, [2] = 0, [3] = 0, [4] = 0, [5] = 0 }, -- visitor from another family
	[353] = { [1] = 0, [2] = 2, [3] = 0, [4] = 0, [5] = 1 }, -- technical NPC (*NPC - Penguin)
	[401] = { [1] = 5, [2] = 0, [3] = 1, [4] = 0, [5] = 0 }, -- unselectable household member
}
CachedPerson = {
	new = function(id)
		return {
			setMotive = function() end,
			getPersonData = function(self, k) return (mockSimData[id] and mockSimData[id][k]) or 0 end,
			setPersonData = function(self, k, v) if mockSimData[id] then mockSimData[id][k] = v end end,
		}
	end,
}
writeAll(bridge .. '/queue.txt', 'Push|325|352|4\n')
expect('guard: household member allowed', run(), true)
writeAll(bridge .. '/queue.txt', 'Push|400|201|0\n')
expect('guard: visitor refused (return false)', run(), false)
expect('guard: visitor refused text', (string.find(squash(bridge .. '/queue_result.txt'), 'visitor/other family', 1, true) ~= nil), true)
writeAll(bridge .. '/queue.txt', 'Push|353|201|0\n')
expect('guard: technical NPC refused (return false)', run(), false)
expect('guard: technical NPC refused text', (string.find(squash(bridge .. '/queue_result.txt'), 'technical NPC', 1, true) ~= nil), true)
writeAll(bridge .. '/queue.txt', 'Push|401|201|0\n')
expect('guard: unselectable Sim refused', run(), false)
writeAll(bridge .. '/queue.txt', 'SetPData|353|33|1\n')
run()
expect('guard: SetPData on NPC refused', (string.find(squash(bridge .. '/queue_result.txt'), 'SetPData refused', 1, true) ~= nil), true)
-- a tree run AS THE SIM (RunTreeInSim): the request goes to the Sim through "Sub - In Sim Stack", the answer comes
-- back with the stamp of the request. A visitor may be the Sim (that is how Selectable: Set and Move In - Normal
-- make it join the household), a technical NPC may not: one that gets a portrait breaks.
INSIMS, RUNS = 0, 0
writeAll(bridge .. '/queue.txt', 'RunTreeInSim|Selectable: Set|400|400|0|0|0\n')
run()
expect('in sim: a visitor -> the tree starts in the Sim\'s stack', INSIMS, 1)
expect('in sim: the request: stamp, no GUID, the tree, the Sim, four parameters', squash(bridge .. '/in_sim_request.txt'), '1|0|Selectable: Set|400|400|0|0|0')
expect('in sim: the answer', squash(bridge .. '/queue_result.txt'), 'command: RunTreeInSim|Selectable: Set|400|400|0|0|0 result: RunTreeInSim Selectable: Set as 400 -> ok; in sim: 1|400|true END')
writeAll(bridge .. '/queue.txt', 'RunTreeInSim|Selectable: Set|353|353|0|0|0\n')
run()
expect('in sim: a technical NPC is refused, nothing starts in its stack', INSIMS, 1)
expect('in sim: ... and the answer says why', (string.find(squash(bridge .. '/queue_result.txt'), 'result: RunTreeInSim Selectable: Set as 353 -> refused: technical NPC (PersonType=2, NPCType=0, MotivesStatic=1) END', 1, true) ~= nil), true)
writeAll(bridge .. '/queue.txt', 'RunTreeInSim|Cure Vampirism|325|0|0|0|0|2411682807\n')
run()
expect('in sim: with a GUID the request carries it', squash(bridge .. '/in_sim_request.txt'), '2|2411682807|Cure Vampirism|325|0|0|0|0')
writeAll(bridge .. '/queue.txt', 'RunTreeInSim|Selectable: Set|400|400\n')
run()
expect('in sim: fewer than four parameters -> unknown command, nothing starts', INSIMS, 2)
expect('in sim: ... its answer', squash(bridge .. '/queue_result.txt'), 'command: RunTreeInSim|Selectable: Set|400|400 result: unknown command END')
writeAll(bridge .. '/queue.txt', 'RunTreeInSim|Selectable: Set|999|999|0|0|0\n')
run()
expect('in sim: an id that is not on the lot -> refused, nothing starts', INSIMS, 2)
expect('in sim: ... its answer', squash(bridge .. '/queue_result.txt'), 'command: RunTreeInSim|Selectable: Set|999|999|0|0|0 result: RunTreeInSim Selectable: Set as 999 -> refused: not an object of the lot END')
-- commands with a stamp: "@<seconds>|<command>". The controller polls only while the game runs, so a command can
-- wait for hours; one older than 30 s is refused and never reaches Push.
local function stamped(c, secondsAgo) return '@' .. (NOW - (secondsAgo or 0)) .. '|' .. c end
writeAll(bridge .. '/queue.txt', stamped('Ping') .. '\n')
run()
expect('stamped Ping -> text', squash(bridge .. '/queue_result.txt'), 'command: Ping result: pong (game thread) END')
writeAll(bridge .. '/queue.txt', stamped('Ping', 30) .. '\n')
run()
expect('a command 30 s old still runs', squash(bridge .. '/queue_result.txt'), 'command: Ping result: pong (game thread) END')
writeAll(bridge .. '/queue.txt', 'Push|325|352|4\n')
run()
TEMPS = {}
writeAll(bridge .. '/queue.txt', stamped('Push|325|352|4', 31) .. '\n')
expect('a Push 31 s old -> return value', run(), false)
expect('a Push 31 s old -> nothing set for the script', (next(TEMPS) == nil), true)
expect('a Push 31 s old -> text', squash(bridge .. '/queue_result.txt'), 'command: Push|325|352|4 result: REFUSED: the command is 31 s old (more than 30 s): it was left behind by a session that is gone, and is not run END')
expect('a Push 31 s old -> queue cleared', readAll(bridge .. '/queue.txt'), '')
CHEATS = {}
writeAll(bridge .. '/queue.txt', stamped('Cheat|motherlode', 3600) .. '\n')
run()
expect('a cheat an hour old is not executed', table.getn(CHEATS), 0)
writeAll(bridge .. '/queue.txt', '@' .. (NOW + 60) .. '|Ping\n')
run()
expect('a command with a stamp in the future is refused', squash(bridge .. '/queue_result.txt'), 'command: Ping result: REFUSED: the command is -60 s old (more than 30 s): it was left behind by a session that is gone, and is not run END')
-- without any clock in the game's Lua nothing is checked, as before
local realOs = os
os = nil
writeAll(bridge .. '/queue.txt', stamped('Cheat|motherlode', 3600) .. '\n')
run()
expect('without a clock an old command runs as before', CHEATS[1], 'motherlode')
os = realOs
expect('queue cleared at the end', readAll(bridge .. '/queue.txt'), '')
print('[game thread] failed checks: ' .. bad)
os.exit(bad)
