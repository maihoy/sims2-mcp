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
--   RunTree|name|myObjectId|p0|p1|p2
--   Cheat|text
--   Motive|sim|motive|value
--   SetGlob|<name or index>|<value>   write a simulator global (table SimulatorGlobal, index 0..0x3B, checked by the game)
--   GetGlob|<name or index>
--   Ping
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
	local function pd(key)
		local idx = PersonData[key]
		if idx == nil then return 0 end
		local ok, v = pcall(function() return p:getPersonData(idx) end)
		if ok then return tonumber(v) or 0 end
		return 0
	end
	local fam = pd("family number")
	local ptype = pd("Person Type")
	local unsel = pd("Unselectable Sim")
	local npct = pd("NPC Type")
	local mstat = pd("Motives Static?")
	if ptype ~= 0 or npct ~= 0 or mstat ~= 0 then
		return false, "technical NPC (PersonType=" .. tostring(ptype) .. ", NPCType=" .. tostring(npct) .. ", MotivesStatic=" .. tostring(mstat) .. ")"
	end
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
if line == "Ping" then
	result = "pong (game thread)"
else
	local s2, e2, name, a, b, c, d = string.find(line, "^RunTree|([^|]+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)%s*$")
	if s2 ~= nil then
		local ok, r = pcall(RunTree, name, tonumber(a), tonumber(b), tonumber(c), tonumber(d))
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
