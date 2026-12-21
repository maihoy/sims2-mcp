@echo off
rem Builds read_wants.exe - the reader that looks up the live Wants and Fears in the memory of a running
rem Sims2EP9.exe, and with --memories the live memory lists of Sims (read-only) - with the C# compiler
rem that ships with Windows (.NET Framework 4).
rem Output: read_wants.exe next to this file.
setlocal
set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo csc.exe not found. Compile tools\read_wants.cs with any C# compiler instead, e.g.:
  echo   csc /nologo /optimize+ /target:exe /out:read_wants.exe read_wants.cs
  exit /b 1
)
"%CSC%" /nologo /optimize+ /target:exe /out:"%~dp0read_wants.exe" "%~dp0read_wants.cs"
if errorlevel 1 ( echo BUILD FAILED & exit /b 1 )
echo BUILD OK: %~dp0read_wants.exe
