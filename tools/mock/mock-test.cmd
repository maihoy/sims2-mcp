@echo off
rem Runs the bridge scripts on the real Lua 5.0 against a pretend game (see run_mock.lua).
rem usage: mock-test.cmd [workDir]     (default work dir: %TEMP%\sims2-mcp-mock - it is recreated)
setlocal
set HERE=%~dp0
set WS=%HERE%..\..
set LUA=%HERE%..\lua50\lua50.exe
set LUAC=%HERE%..\lua50\luac50.exe
if "%~1"=="" (set WORK=%TEMP%\sims2-mcp-mock) else (set WORK=%~1)

if exist "%WORK%" rmdir /s /q "%WORK%"
mkdir "%WORK%\llm_bridge\scripts"
mkdir "%WORK%\Lua"
copy /y "%WS%\bridge\scripts\*.lua" "%WORK%\llm_bridge\scripts\" >nul
copy /y "%WS%\bridge\zz_runner.lua" "%WORK%\Lua\" >nul
dir /b /s "%WORK%\llm_bridge\scripts\*.lua" > "%WORK%\scripts.lst"

echo === syntax (real Lua 5.0 compiler) ===
set BAD=0
for %%F in ("%WORK%\Lua\zz_runner.lua" "%HERE%run_mock.lua" "%HERE%gamethread_test.lua" "%WORK%\llm_bridge\scripts\*.lua" "%WS%\bridge\game_thread\*.lua") do (
  "%LUAC%" -p "%%~fF" >nul 2>&1 && (echo   ok    %%~nxF) || (echo   BAD   %%~fF & "%LUAC%" -p "%%~fF" & set BAD=1)
)
if not "%BAD%"=="0" echo SYNTAX ERRORS - nothing was run & exit /b 1

echo === run ===
"%LUA%" "%HERE%run_mock.lua" "%WORK%\Lua\zz_runner.lua" "%WORK%"
set /a BAD+=%errorlevel%
echo === the script of the controller object (runs inside the game's thread) ===
"%LUA%" "%HERE%gamethread_test.lua" "%WORK%" "%WS%\bridge\game_thread\zz_game_thread.lua"
set /a BAD+=%errorlevel%
echo === failed checks: %BAD% ===
exit /b %BAD%
endlocal
