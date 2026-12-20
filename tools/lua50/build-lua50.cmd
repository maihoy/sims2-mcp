@echo off
rem Builds the original Lua 5.0.3 (the version embedded in The Sims 2) with the MSVC of this machine.
rem Output: lua50.exe (interpreter) and luac50.exe (byte-code compiler, "-p" = syntax check only) in .\_out
rem ("build" is already a file in the Lua sources, hence the underscore names).
rem Needs the C++ build tools of Visual Studio 2022: set VCVARS to its vcvars64.bat if yours is elsewhere.
setlocal
if not defined VCVARS set "VCVARS=C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat"
call "%VCVARS%" >nul 2>&1
if errorlevel 1 ( echo vcvars64.bat failed & exit /b 1 )
cd /d "%~dp0lua-5.0.3"
if not exist _obj mkdir _obj
if not exist _out mkdir _out
pushd _obj
del /q *.obj 2>nul
set CF=/nologo /O2 /W3 /D_CRT_SECURE_NO_DEPRECATE /D_CRT_NONSTDC_NO_DEPRECATE /DLUA_OPNAMES /I..\include /I..\src
set CORE=..\src\lapi.c ..\src\lcode.c ..\src\ldebug.c ..\src\ldo.c ..\src\ldump.c ..\src\lfunc.c ..\src\lgc.c ..\src\llex.c ..\src\lmem.c ..\src\lobject.c ..\src\lopcodes.c ..\src\lparser.c ..\src\lstate.c ..\src\lstring.c ..\src\ltable.c ..\src\ltm.c ..\src\lundump.c ..\src\lvm.c ..\src\lzio.c
set LB=..\src\lib\lauxlib.c ..\src\lib\lbaselib.c ..\src\lib\ldblib.c ..\src\lib\liolib.c ..\src\lib\lmathlib.c ..\src\lib\loadlib.c ..\src\lib\lstrlib.c ..\src\lib\ltablib.c
cl %CF% /c %CORE% %LB%
if errorlevel 1 ( popd & echo CORE BUILD FAILED & exit /b 1 )
cl /nologo %CF% /Fe..\_out\lua50.exe ..\src\lua\lua.c l*.obj
if errorlevel 1 ( popd & echo LUA LINK FAILED & exit /b 1 )
del /q lua.obj 2>nul
cl /nologo %CF% /Fe..\_out\luac50.exe ..\src\luac\luac.c ..\src\luac\print.c l*.obj
if errorlevel 1 ( popd & echo LUAC LINK FAILED & exit /b 1 )
del /q print.obj 2>nul
popd
echo BUILD OK
dir /b _out
