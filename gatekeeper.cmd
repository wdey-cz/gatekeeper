@echo off
rem Gatekeeper repository-local launcher (Milestone R.1). Works from any folder:
rem   gatekeeper.cmd --help            (CMD, inside the repository)
rem   .\gatekeeper.cmd --help          (PowerShell, inside the repository)
rem   C:\path\to\repo\gatekeeper.cmd   (from another folder)
rem It needs Node.js on PATH and the repository's node_modules (npm install). It does not change PATH,
rem execution policies or the working directory, and it never echoes arguments.
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo gatekeeper: Node.js was not found on PATH. Install Node.js 20 or later. 1>&2
  exit /b 1
)
node "%~dp0bin\gatekeeper.cjs" %*
exit /b %ERRORLEVEL%
