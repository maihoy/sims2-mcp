-- zz_game_thread.lua - runs INSIDE the game's script thread, not in the per-frame callback:
-- the controller object's script (llm_bridge_controller.package) calls it through the LUA primitive every
-- 5 sim-minutes. Only here game scripts may be run with RunTree (from the per-frame callback it crashed
-- the game on 2026-12-21). The package only holds a tiny stub that loads this file each time, so this
-- file can be changed while the game runs. Do NOT put it into llm_bridge\scripts (zz_runner.lua would run
-- it in the per-frame callback).
--
-- Parameters from the script: 0 = id of the controller object, 1 = 7 in "report" mode (2 = Push result).
-- Commands come from <user dir>/llm_bridge/queue.txt, one per write; the answer goes to queue_result.txt:
--   Push|sim|object|number[|p0[|p1[|p2[|p3]]]]  queue interaction <number> of <object>'s pie menu for the Sim
--   Cheat|text
--   SetRel|a|b|<var>|<value>          relationship variable <var> (STR, LTR, Flags, Flags2, AttractionScore...: RelVars) that
--                                     neighbor a holds towards neighbor b, written with SetNeighborRelationship
--   RelFlag|a|b|<flag>|<0|1>          one relationship flag a holds towards b (Crush, Love, GoingSteady, Engaged, Married,
--                                     Friend, BestFriend, Enemy, Contact: RelFlags), set or cleared
--   SetNPData|nid|<field>|<value>     person data of any Sim of the neighborhood, by neighbor id (GetNPData|nid|<field> reads it)
--   SetPFlag|sim|<flag>|<0|1>         one state of a Sim kept as a flag of person data 0x54 (Vampire, Is Zombie, Is Witch,
--                                     Is Plantman, Lycanthropy - Carrier / - Active, Permanent Platinum: PersonDataFlags1)
--   RunTreeInSim|name|sim|p0|p1|p2|p3[|guid]
--                                     a tree run AS THE SIM (My = the Sim), through zz_in_sim.lua: the private tree
--                                     "Sub - In Sim Stack" of the controller starts "LLM Bridge - In Sim" in the stack of
--                                     the Sim (package of 2026-12-22). With a guid the tree is the one of that object type
--                                     (RunTreeWithGuid): e.g. "Cure Vampirism" of Potion - Vampire Cure, GUID 0x8F9CACF7.
--                                     Refused for a technical NPC: "Selectable: Set" and the like would break it.
--   Motive|sim|motive|value
--   SetGlob|<name or index>|<value>   write a simulator global (table SimulatorGlobal, index 0..0x3B, checked by the game)
--   GetGlob|<name or index>
--   Ping
-- RunTree|name|objectId|p0|p1|p2[|p3]  run a tree of the globals by name. The game runs it as the RUNNING object, and that
--   is this controller (its package's script called this file), not the object of the id: "My" in the tree is the
--   controller, "Stack Object" is the object of the id. A function that reads "My" (My object id, My person data,
--   "Am I ...?") answers false or does nothing; one that takes its Sims from the Stack Object and the parameters works.
-- SetSimulatorGlobal is the game's own Lua function next to GetSimulatorGlobal; its arguments are (index, value)
-- after the open-source engine reimplementation NeoTS2 (src/sim/lua_objects.cpp). The names are in tables.txt.
-- The game's Lua is 5.0: no "..." and no hexadecimal numbers.
--
-- Every command of the MCP server and of bridge.js starts with the second it was written: "@<seconds>|<command>".
-- The controller polls only while the game runs unpaused on a lot, so a command can wait in queue.txt for hours
-- (paused, loading, another lot), and a server that was killed while it waited cannot take it back. On another lot
-- the same ids mean other objects: a command older than MAX_AGE seconds is thrown away instead of run (the server
-- waits at most 25 seconds for an answer of this channel). It needs the wall clock of the game's Lua (os.time);
-- without one the age is not checked.

local MAX_AGE = 30

local marker = GetPrimitiveParameter(1) or 0
local dir = GetUserDirectory() .. "/llm_bridge"

local function answer(text)
	pcall(function() WriteFile(dir .. "/queue_result.txt", text .. "\nEND\n") end)
	pcall(function() WriteFile(dir .. "/queue.txt", "") end)
end
-- why "a tree as the Sim" may not work in this game
local function controllerPackageNote()
	return 'the controller package in Downloads has no tree "Sub - In Sim Stack" or "LLM Bridge - In Sim", or the game does not find them: rebuild it with tools\\build-controller.js (2026-12-22 or later) and restart the game'
end

-- one person data field of a Sim (0 when it cannot be read)
local function personField(p)
	return function(key)
		local idx = PersonData[key]
		if idx == nil then return 0 end
		local ok, v = pcall(function() return p:getPersonData(idx) end)
		if ok then return tonumber(v) or 0 end
		return 0
	end
end

-- What makes a Sim a technical NPC (e.g. *NPC - Penguin, delivery, maid, the ghost of a dead Sim at its urn), as
-- text: "Person Type", "NPC Type" or "Motives Static?" other than 0. nil when it is not one.
local function technicalWhy(pd)
	local ptype, npct, mstat = pd("Person Type"), pd("NPC Type"), pd("Motives Static?")
	if ptype ~= 0 or npct ~= 0 or mstat ~= 0 then
		return "technical NPC (PersonType=" .. tostring(ptype) .. ", NPCType=" .. tostring(npct) .. ", MotivesStatic=" .. tostring(mstat) .. ")"
	end
	return nil
end

-- A technical NPC by its object id: why it is one, or nil - also when it cannot be told (no table, not a person)
local function technicalNpc(simId)
	if PersonData == nil then return nil end
	local okp, p = pcall(CachedPerson.new, simId)
	if not okp or p == nil then return nil end
	return technicalWhy(personField(p))
end

-- Refuse controlling visitors, unselectable Sims, or technical NPCs (e.g. *NPC - Penguin, delivery, maid).
local function checkControllable(simId)
	if PersonData == nil or SimulatorGlobal == nil or SimulatorGlobal["Current Family"] == nil then
		return true, nil
	end
	local okf, activeFam = pcall(GetSimulatorGlobal, SimulatorGlobal["Current Family"])
	if not okf then return true, nil end
	activeFam = tonumber(activeFam) or 0
	if activeFam <= 0 then return true, nil end
	local okp, p = pcall(CachedPerson.new, simId)
	if not okp or p == nil then return false, "not a person" end
	local pd = personField(p)
	local tech = technicalWhy(pd)
	if tech ~= nil then return false, tech end
	local fam = pd("family number")
	local unsel = pd("Unselectable Sim")
	if fam ~= activeFam then
		return false, "visitor/other family (family=" .. tostring(fam) .. ", active=" .. tostring(activeFam) .. ")"
	end
	if unsel ~= 0 then
		return false, "unselectable Sim (Unselectable=" .. tostring(unsel) .. ")"
	end
	return true, nil
end

if marker == 7 then
	local pushed = GetPrimitiveParameter(2)
	local reason = "?"
	pcall(function() reason = tostring(GetObjectData(GetPrimitiveParameter(0), ObjData["primitive result"])) end)
	if pushed == 1 then answer("result: Push -> ok") else answer("result: Push -> refused (primitive result " .. reason .. ")") end
	SetScriptReturnValue(false)
	return
end

local content = ReadFile(dir .. "/queue.txt") or ""
if content == "" then
	SetScriptReturnValue(false)
	return
end
local line = string.gsub(content, "^%s+", "")
line = string.gsub(line, "%s+$", "")

-- the stamp: "@<seconds>|<command>"; a command too old is answered with a refusal and never run
local ss, es, stamp, rest = string.find(line, "^@(%d+)|(.+)$")
if ss ~= nil then
	line = rest
	local okc, now = pcall(function() return os.time() end)
	if okc and type(now) == "number" then
		local age = now - tonumber(stamp)
		if age < 0 or age > MAX_AGE then
			answer("command: " .. line .. "\nresult: REFUSED: the command is " .. tostring(age) .. " s old (more than " .. MAX_AGE .. " s): it was left behind by a session that is gone, and is not run")
			SetScriptReturnValue(false)
			return
		end
	end
end

local sp, ep, pushRest = string.find(line, "^Push|(.+)$")
if sp ~= nil then
	local parts = {}
	for tok in string.gfind(pushRest, "[^|]+") do table.insert(parts, tok) end
	local nparts = table.getn(parts)
	local sim = tonumber(parts[1])
	local obj = tonumber(parts[2])
	local num = tonumber(parts[3])
	if nparts >= 3 and nparts <= 7 and sim ~= nil and obj ~= nil and num ~= nil and num >= 0 then
		-- Verify both Sim and target object still exist on the lot before entering BHAV Push:
		-- pushing onto a despawned object (e.g. a carpool that just left) throws a SimAntics error
		-- that resets the controller before report mode runs.
		local simOk, objOk = true, true
		if GlobalObjManager ~= nil then
			local ok1, v1 = pcall(function() return GlobalObjManager:verifyObjectId(sim) end)
			local ok2, v2 = pcall(function() return GlobalObjManager:verifyObjectId(obj) end)
			if ok1 then simOk = (v1 ~= false and v1 ~= nil and v1 ~= 0 and v1 ~= "0") end
			if ok2 then objOk = (v2 ~= false and v2 ~= nil and v2 ~= 0 and v2 ~= "0") end
		end
		if not simOk or not objOk then
			answer("result: Push -> invalid object id (sim=" .. tostring(sim) .. " ok=" .. tostring(simOk) .. ", obj=" .. tostring(obj) .. " ok=" .. tostring(objOk) .. ")")
			SetScriptReturnValue(false)
			return
		end
		local ctrlOk, ctrlWhy = checkControllable(sim)
		if not ctrlOk then
			answer("result: Push -> refused (sim " .. tostring(sim) .. " not controllable: " .. tostring(ctrlWhy) .. ")")
			SetScriptReturnValue(false)
			return
		end
		-- Clear queue.txt now so a SimAntics error in Push can never leave the controller retrying forever.
		pcall(function() WriteFile(dir .. "/queue.txt", "") end)
		local p0 = tonumber(parts[4]) or 0
		local p1 = tonumber(parts[5]) or 0
		local p2 = tonumber(parts[6]) or 0
		local p3 = tonumber(parts[7]) or 0
		SetTemp(1, sim)
		SetTemp(2, obj)
		SetTemp(3, num)
		SetTemp(4, p0)
		SetTemp(5, p1)
		SetTemp(6, p2)
		SetTemp(7, p3)
		SetScriptReturnValue(true)	-- the script does the Push and calls again in report mode
		return
	end
end

local result = "unknown command"
-- Relationships and the person data of Sims that are not on the lot are written with the game's own Lua, not with a
-- tree: the trees for them keep their working values in the attributes of "My", and My is the controller here.
local s9, e9, ra, rb, rv, rvalue = string.find(line, "^SetRel|(%d+)|(%d+)|([%w ]+)|(%-?%d+)%s*$")
local f9, ef9, fa, fb, fname, fon
if s9 == nil then f9, ef9, fa, fb, fname, fon = string.find(line, "^RelFlag|(%d+)|(%d+)|([%w ]+)|([01])%s*$") end
local n9, en9, nid9, fld9, val9
if s9 == nil and f9 == nil then n9, en9, nid9, fld9, val9 = string.find(line, "^SetNPData|(%d+)|([^|]+)|(%-?%d+)%s*$") end
local g9, eg9, gid9, gfld9
if s9 == nil and f9 == nil and n9 == nil then g9, eg9, gid9, gfld9 = string.find(line, "^GetNPData|(%d+)|([^|]+)%s*$") end
local p9, ep9, psim, pflag, pon
if s9 == nil and f9 == nil and n9 == nil and g9 == nil then p9, ep9, psim, pflag, pon = string.find(line, "^SetPFlag|(%d+)|([%w %-]+)|([01])%s*$") end
local q9, eq9, qsim, qflag
if s9 == nil and f9 == nil and n9 == nil and g9 == nil and p9 == nil then q9, eq9, qsim, qflag = string.find(line, "^GetPFlag|(%d+)|([%w %-]+)%s*$") end
local i9, ei9, iname, isim, ia, ib, ic, id, ig
if s9 == nil and f9 == nil and n9 == nil and g9 == nil and p9 == nil then i9, ei9, iname, isim, ia, ib, ic, id, ig = string.find(line, "^RunTreeInSim|([^|]+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%d+)%s*$") end
if i9 == nil and s9 == nil and f9 == nil and n9 == nil and g9 == nil and p9 == nil and q9 == nil then i9, ei9, iname, isim, ia, ib, ic, id = string.find(line, "^RunTreeInSim|([^|]+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)%s*$") end
local function relNow(na, nb, idx)
	local ok, v = pcall(GetNeighborRelationship, na, nb, idx)
	if ok then return tostring(v) end
	return "?"
end
local function fieldIndex(text)
	if PersonData ~= nil and PersonData[text] ~= nil then return PersonData[text] end
	return tonumber(text)
end
if s9 ~= nil then
	local idx = RelVars ~= nil and RelVars[rv] or tonumber(rv)
	if idx == nil or RelVars == nil then result = "SetRel " .. rv .. " -> unknown relationship variable"
	else
		local na, nb, val = tonumber(ra), tonumber(rb), tonumber(rvalue)
		local ok, err = pcall(SetNeighborRelationship, na, nb, idx, val)
		result = "SetRel " .. rv .. " (" .. idx .. ") " .. na .. "->" .. nb .. " := " .. val .. " -> " .. (ok and ("ok, now " .. relNow(na, nb, idx)) or ("error " .. tostring(err)))
	end
elseif f9 ~= nil then
	local bit = RelFlags ~= nil and RelFlags[fname] or nil
	if bit == nil or RelVars == nil then result = "RelFlag " .. fname .. " -> unknown relationship flag"
	else
		local na, nb = tonumber(fa), tonumber(fb)
		local okg, old = pcall(GetNeighborRelationship, na, nb, RelVars["Flags"])
		if not okg then result = "RelFlag " .. fname .. " " .. na .. "->" .. nb .. " -> error " .. tostring(old)
		else
			local okf, new = pcall(function() if fon == "1" then return SetFlag(old, bit) else return ClearFlag(old, bit) end end)
			local oks, errs = false, new
			if okf then oks, errs = pcall(SetNeighborRelationship, na, nb, RelVars["Flags"], new) end
			local now = "?"
			if okf and oks then local isok, is = pcall(IsFlagSet, tonumber(relNow(na, nb, RelVars["Flags"])), bit); if isok then now = tostring(is) end end
			result = "RelFlag " .. fname .. " " .. na .. "->" .. nb .. " := " .. fon .. " -> " .. ((okf and oks) and ("ok, now " .. now .. ", flags " .. relNow(na, nb, RelVars["Flags"])) or ("error " .. tostring(okf and errs or new)))
		end
	end
elseif n9 ~= nil then
	local fidx = fieldIndex(fld9)
	if fidx == nil then result = "SetNPData " .. fld9 .. " -> unknown PersonData field"
	else
		local okc, nb9 = pcall(CachedNeighbor.new, tonumber(nid9))
		local ok, err = false, nb9
		if okc and nb9 ~= nil then ok, err = pcall(function() nb9:setPersonData(fidx, tonumber(val9)) end) end
		local now = "?"
		if ok then local okr, v = pcall(function() return nb9:getPersonData(fidx) end); if okr then now = tostring(v) end end
		result = "SetNPData " .. fld9 .. " (" .. fidx .. ") of neighbor " .. nid9 .. " := " .. val9 .. " -> " .. (ok and ("ok, now " .. now) or ("error " .. tostring(err)))
	end
elseif g9 ~= nil then
	local fidx = fieldIndex(gfld9)
	if fidx == nil then result = "GetNPData " .. gfld9 .. " -> unknown PersonData field"
	else
		local okc, nb9 = pcall(CachedNeighbor.new, tonumber(gid9))
		local ok, v = false, nb9
		if okc and nb9 ~= nil then ok, v = pcall(function() return nb9:getPersonData(fidx) end) end
		result = "GetNPData " .. gfld9 .. " (" .. fidx .. ") of neighbor " .. gid9 .. " -> " .. (ok and tostring(v) or ("error " .. tostring(v)))
	end
elseif p9 ~= nil then
	-- one of the states of a Sim the game keeps as flags of its person data 0x54 ("PersonData Flags 1"): Vampire, Is Zombie,
	-- Is Witch, Is Plantman, Lycanthropy - Carrier / - Active, Permanent Platinum ... (the game's table PersonDataFlags1).
	-- The flag alone makes the Sim one of these for every check of the game; the looks come with the trees (become/cure).
	local bit = PersonDataFlags1 ~= nil and PersonDataFlags1[pflag] or nil
	local ctrlOk9, ctrlWhy9 = checkControllable(tonumber(psim))
	if bit == nil then result = "SetPFlag " .. pflag .. " -> unknown flag (PersonDataFlags1)"
	elseif not ctrlOk9 then result = "SetPFlag refused (sim " .. psim .. " not controllable: " .. tostring(ctrlWhy9) .. ")"
	else
		local p = CachedPerson.new(tonumber(psim))
		local ok, err = pcall(function()
			local f = p:getPersonData(84)
			p:setPersonData(84, pon == "1" and SetFlag(f, bit) or ClearFlag(f, bit))
		end)
		local now = "?"
		if ok then local okr, v = pcall(function() return IsFlagSet(p:getPersonData(84), bit) end); if okr then now = tostring(v) end end
		result = "SetPFlag " .. pflag .. " (" .. bit .. ") of " .. psim .. " := " .. pon .. " -> " .. (ok and ("ok, now " .. now) or ("error " .. tostring(err)))
	end
elseif q9 ~= nil then
	local bit = PersonDataFlags1 ~= nil and PersonDataFlags1[qflag] or nil
	if bit == nil then result = "GetPFlag " .. qflag .. " -> unknown flag (PersonDataFlags1)"
	else
		local p = CachedPerson.new(tonumber(qsim))
		local ok, v = pcall(function() return IsFlagSet(p:getPersonData(84), bit) end)
		result = "GetPFlag " .. qflag .. " (" .. bit .. ") of " .. qsim .. " -> " .. (ok and tostring(v) or ("error " .. tostring(v)))
	end
elseif i9 ~= nil then
	-- A tree run AS THE SIM (zz_in_sim.lua). A tree that RunTree runs from here runs as the controller ("My" is the
	-- controller), and the trees that change a Sim itself read My. So the private tree "Sub - In Sim Stack" of the
	-- controller does it: primitive 0x1C "Run Tree by Name", type 1 = run in the stack object's stack, starts
	-- "LLM Bridge - In Sim" in the stack of the Sim, and that tree's LUA primitive runs zz_in_sim.lua there, where
	-- the Sim is the running object. Tried in play on 2026-12-22: a private tree of the controller's package is found
	-- by name; a tree that package adds to the GLOBAL group is not found from the controller (RunTree by name: false),
	-- while the Sim finds "LLM Bridge - In Sim" in its own scope (the package puts it into PersonGlobals as well).
	-- The request and the answer go through two files.
	-- A visitor may be the Sim here (that is how "Selectable: Set" and "Move In - Normal" make it join the
	-- household); a technical NPC may not: with a portrait it breaks. The server refuses it first.
	local sim = tonumber(isim)
	local simOk = true
	if GlobalObjManager ~= nil then
		local ok1, v1 = pcall(function() return GlobalObjManager:verifyObjectId(sim) end)
		if ok1 then simOk = (v1 ~= false and v1 ~= nil and v1 ~= 0 and v1 ~= "0") end
	end
	local tech = nil
	if simOk then tech = technicalNpc(sim) end
	if not simOk then result = "RunTreeInSim " .. iname .. " as " .. isim .. " -> refused: not an object of the lot"
	elseif tech ~= nil then result = "RunTreeInSim " .. iname .. " as " .. isim .. " -> refused: " .. tech
	else
		LLM_IN_SIM_STAMP = (LLM_IN_SIM_STAMP or 0) + 1
		local stamp = tostring(LLM_IN_SIM_STAMP)
		pcall(function() WriteFile(dir .. "/in_sim_result.txt", "") end)
		pcall(function() WriteFile(dir .. "/in_sim_request.txt", stamp .. "|" .. tostring(tonumber(ig) or 0) .. "|" .. iname .. "|" .. isim .. "|" .. ia .. "|" .. ib .. "|" .. ic .. "|" .. id) end)
		local ok, r = pcall(RunTree, "Sub - In Sim Stack", 0, sim, 0, 0, 0, 0)
		local res = string.gsub(ReadFile(dir .. "/in_sim_result.txt") or "", "%s*END%s*$", "")
		local head = "^" .. stamp .. "|"
		if string.find(res, head) ~= nil then result = "RunTreeInSim " .. iname .. " as " .. isim .. " -> ok; in sim: " .. res
		elseif ok and r == true then result = "RunTreeInSim " .. iname .. " as " .. isim .. " -> the tree started, but the Sim's context did not answer"
		else result = "RunTreeInSim " .. iname .. " as " .. isim .. " -> not started (" .. (ok and tostring(r) or ("error " .. tostring(r))) .. "); in sim: no answer from the Sim's context (" .. controllerPackageNote() .. ")" end
	end
elseif line == "Ping" then
	result = "pong (game thread)"
else
	-- the fourth parameter is optional (a BHAV has four; some functions read them all)
	local s2, e2, name, a, b, c, d, f = string.find(line, "^RunTree|([^|]+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)%s*$")
	if s2 == nil then s2, e2, name, a, b, c, d = string.find(line, "^RunTree|([^|]+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)%s*$") end
	if s2 ~= nil then
		local ok, r = pcall(RunTree, name, tonumber(a), tonumber(b), tonumber(c), tonumber(d), tonumber(f) or 0)
		if ok then result = "RunTree " .. name .. " on " .. a .. " -> ok " .. tostring(r)
		else result = "RunTree " .. name .. " on " .. a .. " -> error " .. tostring(r) end
	else
		local s3, e3, cmd = string.find(line, "^Cheat|(.+)$")
		if s3 ~= nil then
			local ok, r = pcall(ExecuteCommand, cmd)
			result = "Cheat " .. cmd .. " -> " .. (ok and "ok" or ("error " .. tostring(r)))
		else
			local s4, e4, sim4, m4, v4 = string.find(line, "^Motive|(%-?%d+)|(%d+)|(%-?%d+%.?%d*)$")
			if s4 ~= nil then
				local p = CachedPerson.new(tonumber(sim4))
				local ok, err = pcall(function() p:setMotive(tonumber(m4), tonumber(v4)) end)
				result = "Motive " .. m4 .. " of " .. sim4 .. " := " .. v4 .. " -> " .. (ok and "ok" or ("error " .. tostring(err)))
			else
				local function globalIndex(text)
					if SimulatorGlobal ~= nil and SimulatorGlobal[text] ~= nil then return SimulatorGlobal[text] end
					return tonumber(text)
				end
				local s5, e5, gname, gval = string.find(line, "^SetGlob|([^|]+)|(%-?%d+)%s*$")
				if s5 ~= nil then
					local idx = globalIndex(gname)
					if idx == nil then result = "SetGlob " .. gname .. " -> unknown simulator global"
					else
						local ok, err = pcall(SetSimulatorGlobal, idx, tonumber(gval))
						local now = "?"
						if ok then local okr, v = pcall(GetSimulatorGlobal, idx); if okr then now = tostring(v) end end
						result = "SetGlob " .. gname .. " (" .. idx .. ") := " .. gval .. " -> " .. (ok and ("ok, now " .. now) or ("error " .. tostring(err)))
					end
				else
					local s6, e6, gname6 = string.find(line, "^GetGlob|([^|]+)%s*$")
					if s6 ~= nil then
						local idx = globalIndex(gname6)
						if idx == nil then result = "GetGlob " .. gname6 .. " -> unknown simulator global"
						else
							local ok, v = pcall(GetSimulatorGlobal, idx)
							result = "GetGlob " .. gname6 .. " (" .. idx .. ") -> " .. (ok and tostring(v) or ("error " .. tostring(v)))
						end
					else
						local s7, e7, sim7, fld7, val7 = string.find(line, "^SetPData|(%-?%d+)|([^|]+)|(%-?%d+)%s*$")
						if s7 ~= nil then
							local fidx = (PersonData ~= nil and PersonData[fld7] ~= nil) and PersonData[fld7] or tonumber(fld7)
							if fidx == nil then result = "SetPData " .. fld7 .. " -> unknown PersonData field"
							else
								local ctrlOk7, ctrlWhy7 = checkControllable(tonumber(sim7))
								if not ctrlOk7 then
									result = "SetPData refused (sim " .. sim7 .. " not controllable: " .. tostring(ctrlWhy7) .. ")"
								else
									local p7 = CachedPerson.new(tonumber(sim7))
									local ok, err = pcall(function() p7:setPersonData(fidx, tonumber(val7)) end)
									local now = "?"
									if ok then local okr, v = pcall(function() return p7:getPersonData(fidx) end); if okr then now = tostring(v) end end
									result = "SetPData " .. fld7 .. " (" .. fidx .. ") of " .. sim7 .. " := " .. val7 .. " -> " .. (ok and ("ok, now " .. now) or ("error " .. tostring(err)))
								end
							end
						end
					end
				end
			end
		end
	end
end
answer("command: " .. line .. "\nresult: " .. result)
SetScriptReturnValue(false)
