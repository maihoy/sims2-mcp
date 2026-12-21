-- run_mock.lua - runs the bridge scripts on a real Lua 5.0 against a pretend game.
-- usage (see mock-test.cmd): lua50 run_mock.lua <zz_runner.lua> <workDir>
-- <workDir> plays the user directory: it must contain llm_bridge\scripts\*.lua and gets all report files.
-- <workDir>\scripts.lst lists those script paths (one per line), because plain Lua cannot list folders.
-- The exit code is the number of failed checks (the lines marked FAIL).

local runnerPath, work = arg[1], arg[2]
assert(runnerPath and work, "usage: lua50 run_mock.lua <zz_runner.lua> <workDir>")

local function readAll(p)
	local f = io.open(p, "rb")
	if not f then return nil end
	local s = f:read("*a")
	f:close()
	return s
end
local function writeAll(p, s)
	local f = assert(io.open(p, "wb"))
	f:write(s)
	f:close()
end

-- ---------- the pretend Extender ----------
function GetUserDirectory() return work end
function EnsureDirectory(p) end
function ReadFile(p) return readAll(p) or "" end
function WriteFile(p, s) writeAll(p, s) end
function GetFilesInDirectory(dirName, ext)
	local list = {}
	for line in string.gfind(readAll(work .. "/scripts.lst") or "", "[^\r\n]+") do table.insert(list, line) end
	return list
end
function GetTS2ExtenderVersion() return "1.0.0-mock" end
function IsLegacy() return true end
function GetExecutableDirectory() return "D:/mock/EP9/TSBin" end
Delegates = { OnBuildPieMenu = 0, OnModifyVoiceEvent = 1, OnFrameUpdate = 2, OnNeighborhoodLoaded = 3, OnLotLoaded = 4 }
MOCK = { runTrees = {}, cheats = {}, callbacks = {}, nextId = 100, lotLoaded = 0 }
function AddGameCallback(d, fn, prio)
	MOCK.nextId = MOCK.nextId + 1
	MOCK.callbacks[tostring(MOCK.nextId)] = { d = d, fn = fn }
	return tostring(MOCK.nextId)
end
function RemoveGameCallback(d, id) MOCK.callbacks[id] = nil end

-- ---------- the pretend game (vanilla Lua API) ----------
local objects = { 11, 12, 13, 21, 22 }		-- 21 and 22 are Sims
local persons = { 21, 22 }
local names = { [11] = "object - fridge", [12] = "object - bed", [13] = "object - tv", [21] = "Person", [22] = "Person" }
ObjectManager = { kQuery_All = 0, kQuery_ByGUID = 1, kSpeciesMask_All = 255 }
GlobalObjManager = {}
function GlobalObjManager:getObjectIds(q) return objects end
function GlobalObjManager:getPersonIds(q)
	if q == ObjectManager.kQuery_All then error("bad query") end	-- so that the fallback forms are exercised too
	return persons
end
function GlobalObjManager:verifyObjectId(id)
	for _, v in pairs(objects) do if v == id then return 1 end end
	return 0
end
function GlobalObjManager:getObjectGUIDFromObjectId(id) return 100000 + id end
function GetObjectName(id) return names[id] or "?" end
ObjData = { ["category"] = 57, ["lead tile object ID"] = 17, ["neighbor id"] = 27 }
function GetObjectData(id, field)
	if field == 57 then if id >= 20 then return 0 else return 29 end end
	if field == 17 then return id end
	if field == 27 then if id >= 20 then return id - 14 else return 0 end end
	return 0
end
function GetObjectAttribute(id, i) return i end
CachedPerson = {}
CachedPerson.new = function(id)
	if id < 20 then error("not a person") end
	return setmetatable({ id = id }, { __index = CachedPerson })
end
function CachedPerson:getMotive(m) if m > 15 then error("Invalid motive ID") end if self.m and self.m[m] ~= nil then return self.m[m] end return 40 + m end
function CachedPerson:setMotive(m, v) if m > 15 then error("Invalid motive ID") end self.m = self.m or {}; self.m[m] = v end
function CachedPerson:cancelQueuedInteraction(i) MOCK.cancelled = { self.id, i } end
nUI = { ShowTextNotification = function(a, s) MOCK.note = s end }
nWorld = {}
nWorld.GetObjectLocation = function(id) return 10, 20, 0, 90, 5 end
nWorld.MoveObjectToLocation = function(id, x, y, l, r) MOCK.moved = { id, x, y, l, r } end
function CachedPerson:getNumQueuedInteractions() return 2 end
function CachedPerson:getQueuedInteractionId(i) return i end
function CachedPerson:getQueuedInteractionObjectId(i) return 11 + i end
CachedNeighbor = {}
CachedNeighbor.new = function(nid) return setmetatable({ nid = nid }, { __index = CachedNeighbor }) end
function CachedNeighbor:getFullName() return "Mock Sim " .. self.nid end
function CachedNeighbor:getPersonData(k) return k end
PersonData = { ["Person Age"] = 58, ["Gender(0=male/1=female)"] = 65, ["neighbor id"] = 27, ["family number"] = 61 }
function CachedPerson:getPersonData(k)
	if k == nil then error("nil field") end
	if k == 58 then return 1 end
	if k == 65 then return math.mod(self.id, 2) end
	if k == 27 then return self.id - 14 end
	if k == 61 then return 5 end
	return 0
end
CachedFamily = {}
CachedFamily.new = function(id) return setmetatable({ id = id }, { __index = CachedFamily }) end
function CachedFamily:getName() return "Mock Family" end
function CachedFamily:getFunds() return 12345 end
RelVars = { ["LTR"] = 1, ["STR"] = 2, ["Flags"] = 3 }
RelFlags = { ["Friend"] = 1, ["BestFriend"] = 2, ["Enemy"] = 4, ["Love"] = 8 }
function GetNeighborRelationship(a, b, kind) if kind == 3 then return 3 elseif kind == 2 then return 40 else return 50 end end
function IsFlagSet(v, bit) if math.mod(v, bit * 2) >= bit then return 1 else return 0 end end
nGameState = { GetCurrentState = function() return "live" end }
SimulatorGlobal = { ["Current Family"] = 1, ["Current House"] = 2, ["Lot Zoning"] = 3, ["Hour"] = 10, ["Minute"] = 11, ["Second"] = 12, ["Day Of Week"] = 13, ["Speed"] = 14, ["Paused"] = 15, ["Free Will"] = 16, ["Selected Person ID"] = 17 }
function GetSimulatorGlobal(k) return 100 + k end
function RunTree(name, oid, a, b, c) table.insert(MOCK.runTrees, { name = name, oid = oid, a = a, b = b, c = c }); return true end
function ExecuteCommand(cmd) table.insert(MOCK.cheats, cmd) end

-- ---------- the scenario ----------
local bad = 0
local function expect(label, got, want)
	local ok = tostring(got) == tostring(want)
	if not ok then bad = bad + 1 end
	print(string.format("[mock] %-54s %s  (got %s, expected %s)", label, ok and "ok  " or "FAIL", tostring(got), tostring(want)))
end
local function has(s, part) return string.find(s or "", part, 1, true) ~= nil end
local function countCallbacks()
	local n = 0
	for _, _ in pairs(MOCK.callbacks) do n = n + 1 end
	return n
end
local function fire(d, a1)
	for _, cb in pairs(MOCK.callbacks) do if cb.d == d then cb.fn(a1) end end
end
local function squash(s) return (string.gsub(string.gsub(s or "", "%s+", " "), "%s+$", "")) end	-- Lua 5.0: no "s:gsub(...)", only string.gsub(s, ...)

local bridge = work .. "/llm_bridge/"
dofile(runnerPath)
print("[mock] runner loaded; callbacks registered: " .. countCallbacks())
fire(Delegates.OnLotLoaded)
fire(Delegates.OnFrameUpdate, 2.5)
fire(Delegates.OnFrameUpdate, 2.5)
print("[mock] after a lot load and 5 seconds: callbacks " .. countCallbacks())
local function run(c)
	writeAll(bridge .. "result.txt", "(no result)")
	writeAll(bridge .. "command.txt", c .. "\n")
	fire(Delegates.OnFrameUpdate, 2.5)
	fire(Delegates.OnFrameUpdate, 2.5)
	local r = readAll(bridge .. "result.txt") or "(no result)"
	print("[mock] " .. string.gsub(r, "\n", "  "))
	return r
end
local function reloadScripts()
	writeAll(bridge .. "reload.txt", "x")
	fire(Delegates.OnFrameUpdate, 2.5)
	fire(Delegates.OnFrameUpdate, 2.5)
end

for _, c in ipairs({ "Ping", "Note|hello", "Cheat|motherlode", "Motive|21|7|55", "Cancel|21|0", "Loc|21", "Teleport|21|5|6|0|90", "RunTree|Interaction - Eat|13|0|0|0", "nonsense" }) do run(c) end
local before = countCallbacks()
reloadScripts()
print("[mock] after a reload: callbacks " .. countCallbacks() .. " (before: " .. before .. "), RunTree calls: " .. table.getn(MOCK.runTrees) .. ", cheats: " .. table.getn(MOCK.cheats))

-- commands with a stamp: "@<seconds>|<command>". The wall clock is ours.
MOCK.now = 1800000000
os.time = function() return MOCK.now end
local function stamped(c, secondsAgo) return "@" .. (MOCK.now - (secondsAgo or 0)) .. "|" .. c end
expect("a stamped command runs", squash(run(stamped("Ping"))), "command: Ping result: pong END")
MOCK.note = nil
local r = run(stamped("Note|too old", 16))
expect("a command 16 s old is not run", MOCK.note, nil)
expect("... and is refused with its age", squash(r), "command: Note|too old result: REFUSED: the command is 16 s old (more than 15 s): it was left behind by a session that is gone, and is not run END")
expect("command.txt is emptied for it", readAll(bridge .. "command.txt"), "")
MOCK.note = nil
run(stamped("Note|just in time", 15))
expect("a command 15 s old still runs", MOCK.note, "just in time")
MOCK.note = nil
run(stamped("Note|from the future", -60))
expect("a command with a stamp in the future is not run", MOCK.note, nil)
MOCK.note = nil
run("Note|no stamp")
expect("a command without a stamp runs as before", MOCK.note, "no stamp")
MOCK.cheats = {}
run(stamped("Cheat|motherlode", 600))
expect("a cheat 10 minutes old is not run", table.getn(MOCK.cheats), 0)
MOCK.moved = nil
run(stamped("Teleport|21|5|6|0|90", 600))
expect("a teleport 10 minutes old is not run", MOCK.moved, nil)
fire(Delegates.OnFrameUpdate, 3.5)
expect("state.txt tells the clock and the age limit", has(readAll(bridge .. "state.txt"), "bridge: clock os.time  command max age 15 s"), true)

-- the same without any clock in the game's Lua: nothing is checked, and state.txt says so
local realOs = os
os = nil
reloadScripts()
local loader = readAll(bridge .. "loader.txt") or ""
expect("the scripts load without a clock", has(loader, "ERROR"), false)
fire(Delegates.OnFrameUpdate, 3.5)
expect("state.txt says that there is no clock", has(readAll(bridge .. "state.txt"), "bridge: clock none"), true)
MOCK.note = nil
run("@" .. (MOCK.now - 600) .. "|Note|old, no clock")
expect("without a clock an old command runs as before", MOCK.note, "old, no clock")
os = realOs
reloadScripts()
fire(Delegates.OnFrameUpdate, 3.5)
expect("with the clock back, state.txt names it again", has(readAll(bridge .. "state.txt"), "bridge: clock os.time"), true)
MOCK.note = nil
run(stamped("Note|still refused", 600))
expect("and an old command is refused again", MOCK.note, nil)

for _, name in ipairs({ "loader.txt", "state.txt", "result.txt" }) do
	local s = readAll(bridge .. name)
	print("---- " .. name .. " ----")
	print(s or "(missing)")
end
for _, name in ipairs({ "tables.txt", "objects.txt", "error.txt" }) do
	local s = readAll(bridge .. name)
	if s then
		local lines = 0
		for _ in string.gfind(s, "[^\n]+") do lines = lines + 1 end
		print("---- " .. name .. ": " .. string.len(s) .. " bytes, " .. lines .. " lines ----")
		local shown = 0
		for line in string.gfind(s, "[^\n]+") do
			shown = shown + 1
			if shown > 14 then break end
			print(string.sub(line, 1, 200))
		end
	else
		print("---- " .. name .. ": (missing) ----")
	end
end
print("[mock] failed checks: " .. bad)
os.exit(bad)
