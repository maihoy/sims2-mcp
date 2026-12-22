-- zz_in_sim.lua - runs INSIDE the script context of a Sim. The tree "LLM Bridge - In Sim" (PersonGlobals and the global
-- group of llm_bridge_controller.package) is started there by "Controller - LLM Bridge" (its tree "Sub - In Sim Stack",
-- primitive "Run Tree by Name", type 1 = run in the stack object's stack) and does one thing: the LUA primitive,
-- which runs the text of its string entry as Lua - and loads this file at every call, so that it can be changed
-- while the game runs. Do NOT put it into llm_bridge\scripts (zz_runner.lua would run it in the per-frame callback).
--
-- Here the Sim is the running object: GetRunningObjectId() is the Sim, and RunTree(name, id, ...) runs a tree with
-- My = the Sim - what the cheat objects of the mods do when they let a Sim "become a vampire", "get pregnant"...
-- (from the controller's own context My is the controller, and those trees answer false and do nothing).
-- With a GUID in the request the tree is looked up in the code of the object type with that GUID instead
-- (RunTreeWithGuid): the game's own cures, for instance, are private trees of the potions ("Cure Vampirism" of
-- Potion - Vampire Cure), written to run as the Sim who drinks.
--
-- in_sim_request.txt  <stamp>|<guid or 0>|<name of the tree>|<object id>|<p0>|<p1>|<p2>|<p3>   written by zz_game_thread.lua
-- in_sim_result.txt   <stamp>|<running object id>|<true | false | error ...>                   written here
-- The game's Lua is 5.0: no "..." and no hexadecimal numbers.

local dir = GetUserDirectory() .. "/llm_bridge"
local function answer(text)
	pcall(function() WriteFile(dir .. "/in_sim_result.txt", text .. "\nEND\n") end)
end

local req = ReadFile(dir .. "/in_sim_request.txt") or ""
local s, e, stamp, guid, name, obj, a, b, c, d = string.find(req, "^(%d+)|(%d+)|([^|]+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)|(%-?%d+)")
if s == nil then
	answer("0|error|bad request: " .. req)
	return
end

local running = "?"
pcall(function() running = tostring(GetRunningObjectId()) end)
local ok, r
local g = tonumber(guid) or 0
if g > 0 then ok, r = pcall(RunTreeWithGuid, g, name, tonumber(obj), tonumber(a), tonumber(b), tonumber(c), tonumber(d))
else ok, r = pcall(RunTree, name, tonumber(obj), tonumber(a), tonumber(b), tonumber(c), tonumber(d)) end
if ok then answer(stamp .. "|" .. running .. "|" .. tostring(r))
else answer(stamp .. "|" .. running .. "|error " .. tostring(r)) end
