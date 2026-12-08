@echo off
rem Local archive and index only. No model or transcript backfill.
setlocal DisableDelayedExpansion
if not "%~1"=="" exit /b 2
set "NODE=%AGENTMEMORY_NODE%"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE set "NODE=node"
set "STATE=%USERPROFILE%\.local\state\agentmemory-library"
if not exist "%STATE%" mkdir "%STATE%"
if not exist "%STATE%" exit /b 1
set "LOG=%STATE%\archive.log"
if exist "%LOG%" for %%F in ("%LOG%") do if %%~zF GTR 2097152 move /Y "%LOG%" "%LOG%.1" >nul
"%NODE%" "%~dp0archive-local-runner.mjs" >>"%LOG%" 2>&1
exit /b %ERRORLEVEL%
