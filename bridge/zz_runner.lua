-- zz_runner.lua - loads the bridge scripts and reports their errors where they can be read.
-- TS2 Extender runs every *.lua of <user dir>/Lua, but its loader only prints errors to a debug console.
-- So this file loads the real scripts itself, from <user dir>/llm_bridge/scripts: each is compiled with
-- loadstring and reported as "ok", "COMPILE ERROR" or "RUNTIME ERROR" in <user dir>/llm_bridge/loader.txt.
-- Hot reload: while the game runs, put any text into <user dir>/llm_bridge/reload.txt; within two seconds
-- every script is loaded again (a script takes its old callbacks out through the global table LLM).
-- The game's Lua is 5.0: no "..." and no hexadecimal numbers.

local dir = GetUserDirectory() .. "/llm_bridge"
local report = {}
local function log(s) table.insert(report, tostring(s)) end
local function flush() WriteFile(dir .. "/loader.txt", table.concat(report, "\n") .. "\n") end

local function loadScripts()
	-- the folder must exist: GetFilesInDirectory throws a C++ exception for a missing folder
	EnsureDirectory(dir .. "/scripts")
	report = { "=== loading started ===" }
	flush()
	local files = GetFilesInDirectory(dir .. "/scripts", ".lua")
	for i = 1, table.getn(files) do
		local path = files[i]
		local f, err = loadstring(ReadFile(path))
		if f == nil then
			log(path .. ": COMPILE ERROR: " .. tostring(err))
		else
			local ok, e = pcall(f)
			if ok then log(path .. ": ok")
			else log(path .. ": RUNTIME ERROR: " .. tostring(e)) end
		end
	end
	flush()
end

local acc = 0
AddGameCallback(Delegates.OnFrameUpdate, function(delta)
	local ok, err = pcall(function()
		acc = acc + (tonumber(delta) or 0)
		if acc < 2 then return end
		acc = 0
		if ReadFile(dir .. "/reload.txt") ~= "" then
			WriteFile(dir .. "/reload.txt", "")
			loadScripts()
		end
	end)
	if not ok then
		report = { "reload check: " .. tostring(err) }
		flush()
	end
end, 0)

loadScripts()
