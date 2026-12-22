-- zz_llm_probe.lua - bridge between the running game and an external program.
-- Loaded by zz_runner.lua from <user dir>/llm_bridge/scripts. Needs TS2-Extender. The game's Lua is 5.0:
-- no "..." and no hexadecimal numbers.
--
--   tables.txt    (each load) field names by index: ObjData, PersonData, SimulatorGlobal, ...
--   objects.txt   (each lot load, and on request) all objects of the lot
--   state.txt     (every 3 seconds) clock, speed, family, Sims (needs, skills, personality, the game's zodiac code, ...), relationships, lot health
--   last.txt      the command being executed right now (it stays there if the game crashes on it)
--   command.txt   one command per write, read every 0.4 seconds; cleared at once, the answer goes to result.txt.
--                 The MCP server and bridge.js write "@<seconds>|<command>": a command older than MAX_AGE seconds
--                 was left behind by a session that is gone and is thrown away, not run
--   error.txt     the latest error, if any
--
-- Commands:
--   Ping
--   Note|text                               notification in the corner of the screen
--   Cheat|text                              as typed into the cheat console
--   Motive|sim|motive|value                 set one need (5 Energy 6 Comfort 7 Hunger 8 Hygiene 9 Bladder 14 Social 15 Fun)
--   Cancel|sim|index                        cancel a queued interaction
--   Teleport|objectId|x|y|level|rotation    move an object
--   Loc|objectId                            position of an object
--   Objects                                 write objects.txt again
--   DumpObj|objectId                        every field of one object -> dump.txt
--   G|name, Glob|part, Call|name            look at the global Lua names (for debugging)
--   RunTree|...                             REFUSED: running game scripts from the per-frame callback
--                                           crashes the game; they belong to the controller (llm_bridge\game_thread)
--
-- A Sim object (CachedPerson) is only ever made for an id that the game itself listed as a Sim.

local ALLOW_ACTIONS = true	-- actions (notifications, cheats, needs, teleporting) are what the MCP tools use; false makes the bridge read-only

-- Every command of the MCP server and of bridge.js starts with the second it was written: "@<seconds>|<command>".
-- This callback reads command.txt only while a lot is loaded and the game renders frames; a command can lie in the
-- file for minutes when the game is loading or frozen, and a server that was killed while it waited cannot take it
-- back. On another lot the same ids mean other objects, so a command older than MAX_AGE seconds is thrown away
-- instead of run (the server waits at most 10 seconds for an answer of this channel). It needs the wall clock of
-- the game's Lua (os.time); without one the age is not checked, and state.txt says so ("bridge: clock none").
local MAX_AGE = 15

local dir = GetUserDirectory() .. "/llm_bridge"
local errors = 0
local persons = {}

local function out(name, text)
	-- WriteFile throws a C++ exception when it cannot open the file and Lua cannot catch that,
	-- so the folder is made first and nothing else can stand in the way.
	pcall(EnsureDirectory, dir)
	WriteFile(dir .. "/" .. name, text)
end

-- tostring of a call that is allowed to fail (Lua 5.0 has no "...", so one explicit argument at most)
local function strOf(f, a1)
	local ok, v = pcall(f, a1)
	if ok then return tostring(v) end
	return "?"
end

-- Locale-independent number formatting (ru-RU Lua tostring prints decimal commas)
local function numStr(v)
	if type(v) == "number" then
		local s = string.gsub(tostring(v), ",", ".")
		return s
	end
	return tostring(v)
end
local function numOf(f, a1)
	local ok, v = pcall(f, a1)
	if ok then return numStr(v) end
	return "?"
end

-- the Sims as the game itself lists them
local function findPersons()
	local tries = {
		function() return GlobalObjManager:getPersonIds(ObjectManager.kSpeciesMask_All) end,
		function() return GlobalObjManager:getPersonIds(ObjectManager.kQuery_All) end,
		function() return GlobalObjManager:getPersonIds() end,
	}
	for _, f in ipairs(tries) do
		local ok, ids = pcall(f)
		if ok and type(ids) == "table" then
			local list = {}
			for _, v in pairs(ids) do
				local n = tonumber(v)
				if n ~= nil and n > 0 and strOf(function() return GlobalObjManager:verifyObjectId(n) end) ~= "0" then table.insert(list, n) end
			end
			table.sort(list)
			return list
		end
	end
	return {}
end

local function simulatorGlobal(key) return strOf(function() return GetSimulatorGlobal(SimulatorGlobal[key]) end) end
local function personData(p, key) return strOf(function() return p:getPersonData(PersonData[key]) end) end
local function clockText() return simulatorGlobal("Hour") .. ":" .. simulatorGlobal("Minute") end

-- "index=name; ..." for a named-index table of the game
local function namesOf(t)
	local list = {}
	for k, v in pairs(t) do if type(v) == "number" then table.insert(list, { v, tostring(k) }) end end
	table.sort(list, function(a, b) return a[1] < b[1] end)
	local o = {}
	for _, e in ipairs(list) do table.insert(o, e[1] .. "=" .. e[2]) end
	return table.concat(o, "; ")
end

local MOTIVES = { [3] = "Mood", [4] = "MoodMem", [5] = "Energy", [6] = "Comfort", [7] = "Hunger", [8] = "Hygiene", [9] = "Bladder", [11] = "Sleep", [13] = "Environment", [14] = "Social", [15] = "Fun" }
local MOTIVE_ORDER = { 5, 6, 7, 8, 9, 13, 14, 15, 3, 11 }
local SIM_FIELDS = { "Person Age", "zodiac", "Gender(0=male/1=female)", "Person Type", "family number", "neighbor id", "Aspiration", "Aspiration Score", "Aspiration Score Raw (/10)", "Aspiration Reward Points Spent (/10)", "Long Term Aspiration", "School Grade", "kEP1 - Influence Score", "Personality Neat", "Personality Outgoing", "Personality Active", "Personality Playful", "Personality Nice", "Cooking Skill", "Mechanical Skill", "Charisma Skill", "Body Skill", "Logic Skill", "Creativity Skill", "Cleaning Skill", "Romance Skill", "Job Promotion Level", "job performance", "Age Days Left", "Priority", "ci: Current Interaction Object ID", "ci: Current Interaction Index", "ci: Current Interaction GUID", "ci: Current Running Object ID", "ci: Current Running Interaction Index", "cn: Next Queued Interaction Index", "cn: Next Queued Interaction Object ID", "Unselectable Sim", "NPC Type", "Species", "Motives Static?", "Predestined Hobby", "Hobby Enthusiasm: Cuisine", "Hobby Enthusiasm: Arts and Crafts", "Hobby Enthusiasm: Films and Literature", "Hobby Enthusiasm: Sports", "Hobby Enthusiasm: Games", "Hobby Enthusiasm: Nature", "Hobby Enthusiasm: Tinkering", "Hobby Enthusiasm: Fitness", "Hobby Enthusiasm: Science", "Hobby Enthusiasm: Music and Dance", "i: Politics", "i: Money", "i: Environment", "i: Crime", "i: Entertainment", "i: Culture", "i: Food", "i: Health", "i: Fashion", "i: Sports", "i: Paranormal", "i: Travel", "i: Work", "i: Weather", "i: Animals", "i: School", "i: Toys", "i: Sci-Fi" }

local function dumpTables()
	local T = { "=== field names by index ===" }
	for _, name in ipairs({ "ObjData", "PersonData", "SimulatorGlobal", "Inventory", "ObjectManager", "RelVars", "RelFlags", "RelFamilial", "Delegates" }) do
		local t = getfenv(0)[name]
		if type(t) == "table" then table.insert(T, name .. ": " .. namesOf(t)) end
	end
	out("tables.txt", table.concat(T, "\n") .. "\nEND\n")
end

local function locationText(id)
	local ok, a, b, c, d, e = pcall(function() return nWorld.GetObjectLocation(id) end)
	if not ok then return "? (" .. tostring(a) .. ")" end
	return numStr(a) .. "," .. numStr(b) .. "," .. numStr(c) .. "," .. numStr(d) .. "," .. numStr(e)
end

local function shortLoc(id)
	local ok, a, b, c = pcall(function() return nWorld.GetObjectLocation(id) end)
	if not ok or a == nil or b == nil then return nil end
	return numStr(a) .. "," .. numStr(b) .. "," .. numStr(c or 0)
end

local function objField(id, key)
	local idx = ObjData[key]
	if idx == nil then return nil end
	local ok, v = pcall(GetObjectData, id, idx)
	if ok then return tonumber(v) end
	return nil
end

local function objAttr(id, idx)
	local ok, v = pcall(GetObjectAttribute, id, idx)
	if ok then return tonumber(v) end
	return nil
end

local function dumpObjects()
	local L = { "=== objects on the lot ===" }
	local ok, ids = pcall(function() return GlobalObjManager:getObjectIds(ObjectManager.kQuery_All) end)
	if not ok then
		L[2] = "getObjectIds failed: " .. tostring(ids)
		out("objects.txt", table.concat(L, "\n") .. "\nEND\n")
		return
	end
	persons = findPersons()
	local isPerson = {}
	for _, id in ipairs(persons) do isPerson[id] = true end
	local total = 0
	for _, id in pairs(ids) do
		total = total + 1
		local guid = strOf(function() return GlobalObjManager:getObjectGUIDFromObjectId(id) end)
		local catNum = objField(id, "category")
		local roomNum = objField(id, "room")
		local cat = catNum ~= nil and tostring(catNum) or "?"
		local room = roomNum ~= nil and tostring(roomNum) or "?"
		local extra = ""
		if roomNum ~= nil and roomNum >= 0 and not isPerson[id] then
			local lead = objField(id, "lead tile object ID")
			local dirty = objField(id, "dirty level")
			local repair = objField(id, "Repair Level")
			local maint = objField(id, "Maintain Level")
			local isLead = (lead == nil or lead == 0 or lead == id)
			if lead ~= nil and lead > 0 then extra = extra .. " lead=" .. tostring(lead) end
			if dirty ~= nil and dirty > 0 then extra = extra .. " dirty=" .. tostring(dirty) end
			if repair ~= nil and repair > 0 then extra = extra .. " repair=" .. tostring(repair) end
			if maint ~= nil and maint > 0 then extra = extra .. " maint=" .. tostring(maint) end
			if catNum == 24 and isLead then
				local food = objAttr(id, 0)
				if food ~= nil then extra = extra .. " food=" .. tostring(food) end
			end
			if catNum == 70 then
				local trash = objField(id, "Trash Units")
				if trash ~= nil and trash > 0 then extra = extra .. " trash=" .. tostring(trash) end
			end
			if isLead then
				local sl = shortLoc(id)
				if sl ~= nil then extra = extra .. " loc=" .. sl end
			end
		end
		table.insert(L, "OBJ " .. tostring(id) .. " guid=" .. guid .. " cat=" .. cat .. " room=" .. room .. extra .. (isPerson[id] and " PERSON" or "") .. " name=" .. strOf(GetObjectName, id))
	end
	table.insert(L, "objects: " .. total)
	local first = persons[1]
	if first ~= nil then
		-- raw object data of the first Sim, to see what each field holds
		local raw = {}
		for i = 0, 100 do
			local okr, v = pcall(GetObjectData, first, i)
			table.insert(raw, i .. "=" .. (okr and tostring(v) or "ERR"))
		end
		table.insert(L, "PERSON " .. first .. " object data: " .. table.concat(raw, " "))
	end
	out("objects.txt", table.concat(L, "\n") .. "\nEND\n")
end

local function lotHealthLines(personIds)
	local ok, ids = pcall(function() return GlobalObjManager:getObjectIds(ObjectManager.kQuery_All) end)
	if not ok or type(ids) ~= "table" then return {} end
	local isPerson = {}
	for _, pid in ipairs(personIds) do isPerson[pid] = true end
	local B = {
		fires = {},
		broken = {},
		dirty = {},
		unmade_beds = {},
		dishes_food = {},
		puddles = {},
		weeds = {},
		roaches = {},
		bills = {},
		deliveries = {},
		clutter = {},
		fridges = {},
		vehicles = {},
	}
	for _, id in pairs(ids) do
		if not isPerson[id] then
			local room = objField(id, "room")
			if room ~= nil and room >= 0 then
				local cat = objField(id, "category") or 0
				local lead = objField(id, "lead tile object ID")
				local isLead = (lead == nil or lead == 0 or lead == id)
				local name = strOf(GetObjectName, id)
				local lname = string.lower(name)
				local dirty = objField(id, "dirty level") or 0
				local repair = objField(id, "Repair Level") or 0

				if cat == 69 or lname == "fire" or string.find(lname, "fire -", 1, true) ~= nil then
					table.insert(B.fires, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if isLead and repair > 0 then
					table.insert(B.broken, tostring(id) .. ":" .. name .. "(repair=" .. tostring(repair) .. ",dirty=" .. tostring(dirty) .. ",room=" .. tostring(room) .. ")")
				end
				if isLead and dirty >= 100 and cat == 4 then
					table.insert(B.unmade_beds, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				elseif isLead and dirty >= 100 and cat ~= 36 and cat ~= 37 and cat ~= 55 and cat ~= 70 and cat ~= 78 and string.find(lname, "newspaper", 1, true) == nil then
					table.insert(B.dirty, tostring(id) .. ":" .. name .. "(dirty=" .. tostring(dirty) .. ",room=" .. tostring(room) .. ")")
				end
				if isLead and (cat == 37 or cat == 78 or (cat == 36 and dirty >= 400)) then
					table.insert(B.dishes_food, tostring(id) .. ":" .. name .. "(dirty=" .. tostring(dirty) .. ",room=" .. tostring(room) .. ")")
				end
				if (cat == 55 or string.find(lname, "puddle", 1, true) ~= nil) and not (room == 0 and string.find(lname, "rain", 1, true) ~= nil) then
					table.insert(B.puddles, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if string.find(lname, "weed", 1, true) ~= nil then
					table.insert(B.weeds, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if string.find(lname, "roach", 1, true) ~= nil then
					table.insert(B.roaches, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if string.find(lname, "bill", 1, true) ~= nil and string.find(lname, "controller", 1, true) == nil then
					table.insert(B.bills, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if cat ~= 40 and (string.find(lname, "food delivery", 1, true) ~= nil or string.find(lname, "market basket", 1, true) ~= nil or string.find(lname, "pizza", 1, true) ~= nil) then
					table.insert(B.deliveries, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if (string.find(lname, "ash pile", 1, true) ~= nil or string.find(lname, "ashes", 1, true) ~= nil or string.find(lname, "trash pile", 1, true) ~= nil or string.find(lname, "garbage", 1, true) ~= nil or string.find(lname, "diaper", 1, true) ~= nil or string.find(lname, "pet waste", 1, true) ~= nil or string.find(lname, "newspaper", 1, true) ~= nil or string.find(lname, "homework", 1, true) ~= nil) and string.find(lname, "trash can", 1, true) == nil and string.find(lname, "trash or treasure", 1, true) == nil then
					table.insert(B.clutter, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
				if isLead and cat == 24 then
					local food = objAttr(id, 0)
					table.insert(B.fridges, tostring(id) .. ":" .. name .. "(food=" .. tostring(food or "?") .. ",room=" .. tostring(room) .. ")")
				end
				if isLead and (cat == 2 or cat == 3) then
					table.insert(B.vehicles, tostring(id) .. ":" .. name .. "(room=" .. tostring(room) .. ")")
				end
			end
		end
	end
	local order = { "fires", "broken", "dirty", "unmade_beds", "dishes_food", "deliveries", "puddles", "weeds", "roaches", "bills", "clutter", "fridges", "vehicles" }
	local outLines = {}
	for _, k in ipairs(order) do
		if table.getn(B[k]) > 0 then
			table.insert(outLines, "HEALTH " .. k .. " | " .. table.concat(B[k], " | "))
		end
	end
	return outLines
end

local function simLine(id)
	if strOf(function() return GlobalObjManager:verifyObjectId(id) end) == "0" then return nil end
	local p = CachedPerson.new(id)
	local F = {}
	local function kv(k, v) table.insert(F, k .. "=" .. tostring(v)) end
	for _, key in ipairs(SIM_FIELDS) do kv(key, personData(p, key)) end
	local nid = tonumber(personData(p, "neighbor id")) or 0
	local fullname = ""
	if nid > 0 then
		local ok, cn = pcall(CachedNeighbor.new, nid)
		if ok and cn ~= nil then fullname = strOf(function() return cn:getFullName() end) end
	end
	kv("fullname", fullname)
	kv("loc", locationText(id))
	for _, m in ipairs(MOTIVE_ORDER) do kv((MOTIVES[m] or m) .. "", numOf(function() return p:getMotive(m) end)) end
	local n = tonumber(strOf(function() return p:getNumQueuedInteractions() end)) or 0
	local q = {}
	for i = 0, math.min(n, 7) do
		local iid = strOf(function() return p:getQueuedInteractionId(i) end)
		local oid = strOf(function() return p:getQueuedInteractionObjectId(i) end)
		table.insert(q, iid .. "@" .. oid .. ":" .. strOf(GetObjectName, tonumber(oid)))
	end
	kv("queue", n .. " [" .. table.concat(q, " ") .. "]")
	local cur = tonumber(personData(p, "ci: Current Interaction Object ID")) or 0
	kv("current", personData(p, "ci: Current Interaction Index") .. "@" .. cur .. ":" .. strOf(GetObjectName, cur))
	return "SIM " .. tostring(id) .. " | " .. table.concat(F, " | ")
end

local function relationshipLine(a, b)
	local na, nb = tonumber(a), tonumber(b)
	if na == nil or nb == nil then return nil end
	local ltr = strOf(function() return GetNeighborRelationship(na, nb, RelVars["LTR"]) end)
	local str = strOf(function() return GetNeighborRelationship(na, nb, RelVars["STR"]) end)
	local flags = strOf(function() return GetNeighborRelationship(na, nb, RelVars["Flags"]) end)
	local marks = {}
	for _, name in ipairs({ "Friend", "BestFriend", "Crush", "Love", "GoingSteady", "Engaged", "Married", "Enemy", "Contact" }) do
		local fv = tonumber(flags)
		local set = "?"
		if fv ~= nil then set = strOf(function() return IsFlagSet(fv, RelFlags[name]) end) end
		if set == "1" or set == "true" then table.insert(marks, name) end
	end
	return "REL " .. tostring(na) .. "-" .. tostring(nb) .. " LTR=" .. ltr .. " STR=" .. str .. " flags=" .. flags .. " [" .. table.concat(marks, ",") .. "]"
end

-- one command -> one result text; may crash the game for RunTree (see the warning at the top)
local function execute(line)
	if line == "Ping" then return "pong" end
	if not ALLOW_ACTIONS then return "REFUSED: actions are switched off" end
	out("last.txt", clockText() .. " " .. line .. "\n")
	local s, e, text = string.find(line, "^Note|(.+)$")
	if s ~= nil then
		local ok, err = pcall(function() nUI.ShowTextNotification(1, text) end)
		return "Note -> " .. (ok and "ok" or ("error " .. tostring(err)))
	end
	local s2, e2, cmd = string.find(line, "^Cheat|(.+)$")
	if s2 ~= nil then
		local ok, err = pcall(ExecuteCommand, cmd)
		return "Cheat " .. cmd .. " -> " .. (ok and "ok" or ("error " .. tostring(err)))
	end
	local s3, e3, sim3, m3, v3 = string.find(line, "^Motive|(%-?%d+)|(%d+)|(%-?%d+%.?%d*)$")
	if s3 ~= nil then
		local p = CachedPerson.new(tonumber(sim3))
		local ok, err = pcall(function() p:setMotive(tonumber(m3), tonumber(v3)) end)
		return "Motive " .. m3 .. " of " .. sim3 .. " := " .. v3 .. " -> " .. (ok and ("ok, now " .. strOf(function() return p:getMotive(tonumber(m3)) end)) or ("error " .. tostring(err)))
	end
	local s4, e4, sim4, i4 = string.find(line, "^Cancel|(%-?%d+)|(%d+)$")
	if s4 ~= nil then
		local p = CachedPerson.new(tonumber(sim4))
		local ok, err = pcall(function() p:cancelQueuedInteraction(tonumber(i4)) end)
		return "Cancel " .. i4 .. " of " .. sim4 .. " -> " .. (ok and "ok" or ("error " .. tostring(err)))
	end
	local s5, e5, id5 = string.find(line, "^Loc|(%-?%d+)$")
	if s5 ~= nil then return "Loc " .. id5 .. " -> " .. locationText(tonumber(id5)) end
	if line == "Objects" then
		local ok, err = pcall(dumpObjects)
		return "Objects -> " .. (ok and "objects.txt" or ("error " .. tostring(err)))
	end
	-- G|name: type of a global; Call|name: call a global function without arguments (for testing entries of STR# "Lua Scripts")
	local sg, eg, gname = string.find(line, "^G|([%w _%-]+)$")
	if sg ~= nil then return "global " .. gname .. ": " .. type(getfenv(0)[gname]) end
	-- Glob|part: names of globals that contain the text (functions only)
	local sl, el, part = string.find(line, "^Glob|(.+)$")
	if sl ~= nil then
		local found = {}
		for k, v in pairs(getfenv(0)) do if type(k) == "string" and type(v) == "function" and string.find(string.lower(k), string.lower(part), 1, true) then table.insert(found, k) end end
		table.sort(found)
		out("globals.txt", table.concat(found, "\n") .. "\nEND\n")
		return "Glob " .. part .. " -> " .. table.getn(found) .. " names in globals.txt"
	end
	local sc, ec, cname = string.find(line, "^Call|([%w _%-]+)$")
	if sc ~= nil then
		local f = getfenv(0)[cname]
		if type(f) ~= "function" then return "Call " .. cname .. " -> not a function (" .. type(f) .. ")" end
		local ok, r = pcall(f)
		return "Call " .. cname .. " -> " .. (ok and ("ok " .. tostring(r)) or ("error " .. tostring(r)))
	end
	-- DumpObj|id: every field of the object (object data by index, attributes 0..15) - for diagnosing scripts
	local sd, ed, idd = string.find(line, "^DumpObj|(%-?%d+)$")
	if sd ~= nil then
		local o = tonumber(idd)
		local D = { "object " .. idd .. " " .. strOf(GetObjectName, o) }
		for i = 0, 100 do local okd, v = pcall(GetObjectData, o, i); table.insert(D, "data " .. i .. "=" .. (okd and tostring(v) or "ERR")) end
		local A = {}
		for i = 0, 15 do table.insert(A, i .. "=" .. strOf(function() return GetObjectAttribute(o, i) end)) end
		table.insert(D, "attributes: " .. table.concat(A, " "))
		local names = {}
		for k, v in pairs(ObjData) do if type(v) == "number" and v <= 100 then table.insert(names, v .. "=" .. k) end end
		table.sort(names)
		table.insert(D, "field names: " .. table.concat(names, "; "))
		out("dump.txt", table.concat(D, "\n") .. "\nEND\n")
		return "DumpObj -> dump.txt (" .. table.getn(D) .. " lines)"
	end
	local s6, e6, id6, x6, y6, l6, r6 = string.find(line, "^Teleport|(%-?%d+)|(%-?%d+%.?%d*)|(%-?%d+%.?%d*)|(%-?%d+)|(%-?%d+)$")
	if s6 ~= nil then
		local ok, err = pcall(function() nWorld.MoveObjectToLocation(tonumber(id6), tonumber(x6), tonumber(y6), tonumber(l6), tonumber(r6)) end)
		if not ok then return "Teleport " .. id6 .. " -> error " .. tostring(err) end
		return "Teleport " .. id6 .. " -> " .. (ok and ("ok, now " .. locationText(tonumber(id6))) or ("error " .. tostring(err)))
	end
	local s7, e7 = string.find(line, "^RunTree|")
	if s7 ~= nil then
		return "REFUSED: RunTree from the per-frame callback crashes the game (twice, 2026-12-21); use the game thread (bridge.js gcmd)"
	end
	return "unknown command"
end

-- seconds of the wall clock, or nil when the game's Lua has no clock
local function nowSeconds()
	local ok, t = pcall(function() return os.time() end)
	if ok and type(t) == "number" then return t end
	return nil
end
local HAS_CLOCK = nowSeconds() ~= nil

-- "@<seconds>|<command>" -> the command and the second it was written (nil without a stamp: run as before)
local function splitStamp(line)
	local s, e, stamp, rest = string.find(line, "^@(%d+)|(.+)$")
	if s == nil then return line, nil end
	return rest, tonumber(stamp)
end

-- the command if it may run, otherwise nil and the text of the refusal
local function admitCommand(line)
	local command, written = splitStamp(line)
	if written == nil then return command, nil end
	local now = nowSeconds()
	if now == nil then return command, nil end
	local age = now - written
	if age >= 0 and age <= MAX_AGE then return command, nil end
	return nil, "REFUSED: the command is " .. tostring(age) .. " s old (more than " .. MAX_AGE .. " s): it was left behind by a session that is gone, and is not run"
end

local function processCommand()
	local content = ReadFile(dir .. "/command.txt") or ""
	if content == "" then return end
	WriteFile(dir .. "/command.txt", "")
	local line = string.gsub(content, "^%s+", "")
	line = string.gsub(line, "%s+$", "")
	if line == "" then return end
	local command, written = splitStamp(line)
	local result
	local admitted, refusal = admitCommand(line)
	if not admitted then
		result = refusal
	else
		local ok, r = pcall(execute, admitted)
		if not ok then r = "error inside the bridge: " .. tostring(r) end
		result = r
	end
	out("result.txt", "command: " .. command .. "\nresult: " .. tostring(result) .. "\nEND\n")
end

local function tick()
	local okp, plist = pcall(findPersons)
	if okp and plist ~= nil then persons = plist end
	local S = { "=== state ===" }
	local function kv(k, v) table.insert(S, k .. ": " .. tostring(v)) end
	kv("clock", simulatorGlobal("Hour") .. ":" .. simulatorGlobal("Minute") .. ":" .. simulatorGlobal("Second") .. "  day " .. simulatorGlobal("Day Of Week") .. "  speed " .. simulatorGlobal("Speed") .. "  paused " .. simulatorGlobal("Paused") .. "  free will " .. simulatorGlobal("Free Will"))
	local famId = tonumber(simulatorGlobal("Current Family")) or 0
	local famName, funds = "?", "?"
	if famId > 0 then
		local okf, fam = pcall(CachedFamily.new, famId)
		if okf and fam ~= nil then famName = strOf(function() return fam:getName() end); funds = strOf(function() return fam:getFunds() end) end
	end
	kv("family", famId .. " " .. famName .. "  funds " .. funds .. "  house " .. simulatorGlobal("Current House") .. "  zoning " .. simulatorGlobal("Lot Zoning") .. "  selected " .. simulatorGlobal("Selected Person ID"))
	local nids = {}
	for _, id in ipairs(persons) do
		local ok, l = pcall(simLine, id)
		if ok and l ~= nil then
			table.insert(S, l)
			local p = CachedPerson.new(id)
			table.insert(nids, tonumber(personData(p, "neighbor id")) or 0)
		end
	end
	for i = 1, table.getn(nids) do
		for j = i + 1, table.getn(nids) do
			local okr, l = pcall(relationshipLine, nids[i], nids[j])
			if okr and l ~= nil then table.insert(S, l) end
		end
	end
	local okh, hlines = pcall(lotHealthLines, persons)
	if okh and type(hlines) == "table" then
		for _, hl in ipairs(hlines) do table.insert(S, hl) end
	end
	table.insert(S, "sims: " .. table.getn(persons))
	-- what the bridge can do about stale commands: the clock it has, and how old a command may be
	table.insert(S, "bridge: clock " .. (HAS_CLOCK and "os.time" or "none") .. "  command max age " .. MAX_AGE .. " s")
	out("state.txt", table.concat(S, "\n") .. "\nEND\n")
end

dumpTables()

-- callbacks: the ids are kept in a global table, so that a reload can take the old ones out first
if type(BRIDGE) == "table" and type(BRIDGE.ids) == "table" then
	for _, r in ipairs(BRIDGE.ids) do pcall(RemoveGameCallback, r[1], r[2]) end
end
BRIDGE = { ids = {} }
local function keep(d, id) if id ~= nil then table.insert(BRIDGE.ids, { d, id }) end end

local ok1, id1 = pcall(AddGameCallback, Delegates.OnLotLoaded, function()
	local ok, err = pcall(dumpObjects)
	if not ok then
		errors = errors + 1
		if errors <= 5 then out("error.txt", "lot: " .. tostring(err) .. "\n") end
	end
end, 0)
if ok1 then keep(Delegates.OnLotLoaded, id1) end

local cmdAcc = 0
local stateAcc = 0
local ok2, id2 = pcall(AddGameCallback, Delegates.OnFrameUpdate, function(delta)
	local ok, err = pcall(function()
		local dt = tonumber(delta) or 0
		cmdAcc = cmdAcc + dt
		stateAcc = stateAcc + dt
		if cmdAcc >= 0.4 then
			cmdAcc = 0
			processCommand()
		end
		if stateAcc >= 3 then
			stateAcc = 0
			tick()
		end
	end)
	if not ok then
		errors = errors + 1
		if errors <= 5 then out("error.txt", "frame: " .. tostring(err) .. "\n") end
	end
end, 0)
if ok2 then keep(Delegates.OnFrameUpdate, id2) end

print("LLM bridge loaded; callbacks: " .. tostring(ok1) .. ", " .. tostring(ok2))
