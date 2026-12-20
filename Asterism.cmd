@echo off
setlocal
rem Let Windows PowerShell discover its own modules even when called from pwsh.
set "PSModulePath="
set "shell=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "script=%~dp0experiments\dsh-local\start-desktop.ps1"
set "mode="
if /i "%~1"=="-PrepareOnly" set "mode=-PrepareOnly"
"%shell%" -NoProfile -File "%script%" %mode%
set "status=%errorlevel%"
if not "%status%"=="0" if not defined mode pause
exit /b %status%
