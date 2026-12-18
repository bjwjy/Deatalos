@echo off
setlocal
if exist "%~dp0..\resources\app.asar.unpacked\dist\deatalos-cli.cjs" goto packaged
node "%~dp0..\..\apps\desktop\dist\deatalos-cli.cjs" %*
exit /b %errorlevel%
:packaged
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\Deatalos.exe" "%~dp0..\resources\app.asar.unpacked\dist\deatalos-cli.cjs" %*
exit /b %errorlevel%
