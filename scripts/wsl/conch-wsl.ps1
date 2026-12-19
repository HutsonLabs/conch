<#
.SYNOPSIS
Conch on Windows, by way of WSL: installs the Linux Flatpak into a WSL
distro, starts the web server there, and opens it.

.DESCRIPTION
Runs conch-wsl.sh inside WSL to install or update the Flatpak, then keeps
the web server (`conch web`) running in a hidden wsl.exe. The window has to
stay: a WSL distro shuts down once no Windows process is attached to it, and
takes the server with it.

Without -Daemon the server stops at sign-out; run this again to bring it
back. With -Daemon it is a daemon: a scheduled task starts it at every
sign-in and restarts it whenever it dies (a crash, `wsl --shutdown`). A clean
stop (-Stop) stays stopped until the next sign-in. The choice sticks: later
runs start the server through the task until -RemoveDaemon.

With WSLg (Windows 11, or Windows 10 with a current WSL), Conch opens as a
real window. Without it, or with -Browser, it opens in the default browser at
http://localhost:<port>/?tkn=<token>, which WSL forwards from the distro.

The first install pulls the GNOME runtime the Flatpak runs on (about 1 GB),
and may ask for your Linux password (sudo) to install flatpak, dbus and Xvfb.

.PARAMETER Distro
WSL distro to use. Defaults to the default distro.

.PARAMETER Version
Conch version to install, e.g. 26.9.14. Defaults to the latest release.

.PARAMETER Browser
Open in the Windows browser even when WSLg is available.

.PARAMETER NoOpen
Install and start the server, print its URL, open nothing.

.PARAMETER Stop
Stop the server and exit.

.PARAMETER Daemon
Run the server as a daemon: start it at sign-in and restart it if it dies.

.PARAMETER RemoveDaemon
Undo -Daemon: remove the sign-in task and stop the server.

.EXAMPLE
.\conch-wsl.ps1

.EXAMPLE
.\conch-wsl.ps1 -Distro Ubuntu-24.04 -Browser

.EXAMPLE
.\conch-wsl.ps1 -Daemon

.EXAMPLE
# This file is unsigned, so a downloaded copy is refused by the default
# execution policy; conch-wsl.cmd runs it with the policy lifted:
conch-wsl.cmd -Distro AlmaLinux-9

.EXAMPLE
# Without a local copy (conch-wsl.sh is fetched from the same release):
& ([scriptblock]::Create((irm https://hutsonlabs.com/conch/releases/latest/download/conch-wsl.ps1)))

.NOTES
Before the rename this was termhut-wsl.ps1 (and .cmd, .sh). Every release
still publishes this file under that name as well, so the old one-liners run
it; it fetches only the conch-wsl names.
#>
[CmdletBinding()]
param(
    [string]$Distro,
    [string]$Version,
    [switch]$Browser,
    [switch]$NoOpen,
    [switch]$Stop,
    [switch]$Daemon,
    [switch]$RemoveDaemon
)

# Keep this file ASCII: Windows PowerShell 5.1 reads BOM-less files as ANSI.
# Not 'Stop': 5.1 turns a native command's stderr into terminating errors.
# Every wsl.exe call checks $LASTEXITCODE instead.
$ErrorActionPreference = 'Continue'
$Site = 'https://hutsonlabs.com/conch'
# Otherwise wsl.exe's own messages (-l, errors) come back as UTF-16.
$env:WSL_UTF8 = '1'

# throw/return, never exit: run as the irm scriptblock, exit would close the
# user's PowerShell window.
function Fail([string]$msg) {
    throw "conch-wsl: $msg"
}

if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    Fail "WSL isn't installed. In an administrator PowerShell run 'wsl --install', restart, then run this again."
}

$Base = @()
if ($Distro) { $Base = @('-d', $Distro) }

# Run a command in the distro, no shell in between (-e): arguments arrive as
# given, so nothing here needs quoting for sh.
function Invoke-Wsl {
    & wsl.exe @Base -e @args
}

$distros = (& wsl.exe -l -q 2>$null) -replace "`0", '' | Where-Object { $_.Trim() }
if (-not $distros) {
    Fail "no WSL distro is installed. Run 'wsl --install -d Ubuntu', finish its first-run setup, then run this again."
}
if ($Distro -and -not ($distros | Where-Object { $_.Trim() -eq $Distro })) {
    Fail "no WSL distro named '$Distro' (have: $(($distros | ForEach-Object { $_.Trim() }) -join ', '))"
}

# Flatpak's sandbox (bubblewrap) needs a real Linux kernel: WSL 2, not WSL 1.
$kernel = Invoke-Wsl uname -r
if ($LASTEXITCODE -ne 0) { Fail "couldn't start the WSL distro" }
if ($kernel -notmatch 'WSL2|microsoft-standard') {
    $name = if ($Distro) { $Distro } else { '<distro>' }
    Fail "the distro runs under WSL 1, which can't run Flatpak. Convert it with 'wsl --set-version $name 2'."
}

$LinuxHome = (Invoke-Wsl printenv HOME | Select-Object -First 1).Trim()
$Bin = "$LinuxHome/.local/bin/conch-wsl"

# --- daemon: a sign-in task running a restart loop ----------------------------
$TaskName = 'Conch web (WSL)'
$TaskPath = '\Conch\'
$Launcher = Join-Path $env:LOCALAPPDATA 'Conch\wsl-daemon.ps1'
$task = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue

# --- what releases through 26.12.15 installed --------------------------------
# The sign-in task 'term.hut web (WSL)', its launcher, and the script in the
# distro as ~/.local/bin/termhut-wsl. This installer removes them (two tasks
# would fight over the port), stopping the server they run; a user who had
# the task gets the new one in its place.
$OldBin = "$LinuxHome/.local/bin/termhut-wsl"
$OldTaskName = 'term.hut web (WSL)'
$OldTaskPath = '\term.hut\'
$OldLauncher = Join-Path $env:LOCALAPPDATA 'term.hut\wsl-daemon.ps1'
function Remove-LegacyInstall {
    $old = Get-ScheduledTask -TaskName $OldTaskName -TaskPath $OldTaskPath -ErrorAction SilentlyContinue
    if ($old) {
        Stop-ScheduledTask -TaskName $OldTaskName -TaskPath $OldTaskPath -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $OldTaskName -TaskPath $OldTaskPath -Confirm:$false
    }
    if (Test-Path $OldLauncher) {
        Remove-Item -Force -ErrorAction SilentlyContinue $OldLauncher
        Remove-Item -ErrorAction SilentlyContinue (Split-Path $OldLauncher)
    }
    # No double quotes in a native argument: Windows PowerShell 5.1 drops them.
    & wsl.exe @Base -e sh -c '[ -e $1 ] || exit 0; $1 stop; rm -f $1' sh $OldBin | Out-Host
    if ($old) { Write-Host "==> removed the term.hut sign-in task" }
    return [bool]$old
}

if ($RemoveDaemon) {
    if ($task) { Unregister-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Confirm:$false }
    Remove-Item -Force -ErrorAction SilentlyContinue $Launcher
    Invoke-Wsl sh -c '[ -e $1 ] || exit 0; $1 stop' sh $Bin
    $null = Remove-LegacyInstall
    Write-Host "==> removed the Conch sign-in task"
    return
}

if ($Stop) {
    Invoke-Wsl sh -c 'for b in $@; do [ -e $b ] && exec $b stop; done' sh $Bin $OldBin
    return
}

if (Remove-LegacyInstall) { $Daemon = $true }

if ($Daemon) {
    # The loop lives in a file rather than the task's argument string: no
    # quoting to survive, and the task shows what it runs. Exit 0 is a clean
    # stop (-Stop, or an update restarting it) and ends the loop; anything
    # else -- a crash, `wsl --shutdown` -- brings it back.
    $wslArgs = ($Base + @('-e', $Bin, 'serve') | ForEach-Object { "'" + ($_ -replace "'", "''") + "'" }) -join ', '
    New-Item -ItemType Directory -Force -Path (Split-Path $Launcher) | Out-Null
    Set-Content -Encoding ASCII -Path $Launcher -Value @"
# Written by conch-wsl.ps1 -Daemon; removed by -RemoveDaemon.
`$delay = 5
while (`$true) {
    `$started = Get-Date
    & wsl.exe $wslArgs
    if (`$LASTEXITCODE -eq 0) { break }
    if (((Get-Date) - `$started).TotalMinutes -gt 5) { `$delay = 5 }
    Start-Sleep -Seconds `$delay
    `$delay = [Math]::Min(`$delay * 2, 300)
}
"@
    # conhost --headless: no console window, and no Windows Terminal tab
    # either when that's the default terminal.
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument (
        "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$Launcher`"")
    $user = "$env:USERDOMAIN\$env:USERNAME"
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    # No time limit: the default would kill the server after 72 hours.
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $task = Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Force `
        -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
        -Description 'Starts the Conch web server in WSL at sign-in and restarts it if it dies.'
    if (-not $task) { Fail "couldn't register the sign-in task" }
    Write-Host "==> Conch will start at sign-in and restart if it dies (-RemoveDaemon to undo)"
}

# --- put conch-wsl.sh in the distro ----------------------------------------
# From beside this script when there is one, else from the release mirror
# (the irm | iex route). Copied, not run from /mnt/c: the hidden server
# outlives this script, and a CRLF checkout would break it -- tr strips that.
$src = Join-Path $PSScriptRoot 'conch-wsl.sh'
if (-not $PSScriptRoot -or -not (Test-Path $src)) {
    $dir = Join-Path $env:TEMP 'conch-wsl'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $src = Join-Path $dir 'conch-wsl.sh'
    $tag = if ($Version) { "download/v$Version" } else { 'latest/download' }
    Write-Host "==> fetching conch-wsl.sh"
    try {
        Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -OutFile $src "$Site/releases/$tag/conch-wsl.sh"
    } catch {
        # A -Version from before the rename has only termhut-wsl.sh.
        if (-not $Version) { throw }
        Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -OutFile $src "$Site/releases/$tag/termhut-wsl.sh"
    }
}
# --cd takes the Windows path, so a user folder with spaces never has to pass
# through a shell word.
& wsl.exe @Base --cd (Split-Path $src) -e sh -c 'mkdir -p $HOME/.local/bin && tr -d \\r < $1 > $HOME/.local/bin/conch-wsl && chmod +x $HOME/.local/bin/conch-wsl' sh (Split-Path -Leaf $src)
if ($LASTEXITCODE -ne 0) { Fail "couldn't copy conch-wsl.sh into the distro" }

# --- install / update --------------------------------------------------------
# CONCH_VERSION, and TERMHUT_VERSION for a -Version from before the rename,
# whose script reads only that.
if ($Version) {
    $env:CONCH_VERSION = $Version
    $env:TERMHUT_VERSION = $Version
    $env:WSLENV = (@($env:WSLENV, 'CONCH_VERSION/u', 'TERMHUT_VERSION/u') | Where-Object { $_ }) -join ':'
}
Invoke-Wsl $Bin install
if ($LASTEXITCODE -ne 0) { Fail "install failed (see above)" }

# --- start -----------------------------------------------------------------
$url = Invoke-Wsl $Bin url
if ($LASTEXITCODE -ne 0) {
    Write-Host "==> starting the Conch web server"
    if ($task) {
        # Daemon mode: start it under the task, so the restart loop owns it.
        Start-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath
    } else {
        $argLine = (@('--headless', 'wsl.exe') + $Base + @('-e', "`"$Bin`"", 'serve')) -join ' '
        Start-Process -FilePath conhost.exe -ArgumentList $argLine -WindowStyle Hidden
    }
    $url = $null
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 500
        $url = Invoke-Wsl $Bin url
        if ($LASTEXITCODE -eq 0 -and $url) { break }
        $url = $null
    }
    if (-not $url) {
        Invoke-Wsl tail -n 30 "$LinuxHome/.hutsonlabs/conch/wsl/serve.log"
        Fail "the server didn't come up within 60s (the log is above: ~/.hutsonlabs/conch/wsl/serve.log)"
    }
}
$url = ($url | Select-Object -First 1).Trim()
Write-Host "==> Conch is running: $url"

# --- open --------------------------------------------------------------------
if ($NoOpen) { return }
if (-not $Browser) {
    Invoke-Wsl $Bin has-gui
    if ($LASTEXITCODE -eq 0) {
        Invoke-Wsl $Bin open
        if ($LASTEXITCODE -eq 0) {
            Write-Host "==> opened Conch via WSLg (use -Browser for the web UI instead)"
            return
        }
    }
}
Start-Process $url
