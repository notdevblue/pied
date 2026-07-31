@echo off
rem Run Pied from a clone without installing it:  pied doctor
rem Paths resolve from this script (%~dp0); the CLI still acts on the current
rem directory, so you can call it from any project.
setlocal
set "PIED_ENTRY=%~dp0packages\cli\dist\bin.js"

if not exist "%PIED_ENTRY%" (
  echo pied: not built yet ^("%PIED_ENTRY%" is missing^)>&2
  echo   run: npm install ^&^& npm run build>&2
  echo   and for the browser UI: npm run build -w @pied/web>&2
  exit /b 2
)

node "%PIED_ENTRY%" %*
exit /b %ERRORLEVEL%
