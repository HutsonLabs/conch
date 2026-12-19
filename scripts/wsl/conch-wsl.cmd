@echo off
rem Conch on Windows via WSL 2: double-click, or run from cmd/PowerShell
rem with the same flags as conch-wsl.ps1 (e.g. conch-wsl.cmd -Distro AlmaLinux-9 -Daemon).
rem
rem Why this file exists: conch-wsl.ps1 is not Authenticode-signed, and a
rem downloaded .ps1 carries the Mark of the Web, so the default execution
rem policy (RemoteSigned) refuses to run it. Policy does not apply to batch
rem files, and -ExecutionPolicy Bypass on the command line lifts it for this
rem one process without touching the machine's setting.
rem
rem Uses the conch-wsl.ps1 next to this file when there is one, else fetches
rem the latest release's copy. Every release also publishes this file as
rem termhut-wsl.cmd, its name before the rename; it fetches conch-wsl.ps1
rem either way. Keep this file ASCII with CRLF line endings.
setlocal
set "PS1=%~dp0conch-wsl.ps1"
if exist "%PS1%" goto run
set "PS1=%TEMP%\conch-wsl.ps1"
echo ==^> fetching conch-wsl.ps1
curl.exe -fsSL -o "%PS1%" https://hutsonlabs.com/conch/releases/latest/download/conch-wsl.ps1
if errorlevel 1 (
  echo conch-wsl: couldn't download conch-wsl.ps1 1>&2
  goto fail
)
:run
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
if errorlevel 1 goto fail
endlocal
exit /b 0
:fail
rem A double-clicked window would close before the error could be read.
echo %CMDCMDLINE% | find /i "/c" >nul && pause
endlocal
exit /b 1
