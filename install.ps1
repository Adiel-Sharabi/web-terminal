<#
.SYNOPSIS
    Install Web Terminal on a Windows machine.
.DESCRIPTION
    Clones the repo, installs dependencies, configures auto-start via Scheduled Task,
    and optionally exposes via Tailscale.
.EXAMPLE
    # Fresh install:
    powershell -ExecutionPolicy Bypass -File install.ps1

    # Custom settings:
    powershell -ExecutionPolicy Bypass -File install.ps1 -Port 7681 -Password "mypass"
#>
param(
    [string]$InstallDir = "C:\tools\web-terminal",
    [int]$Port = 7681,
    [string]$User = "admin",
    [string]$Password = "admin",
    [string]$Shell = "C:\Program Files\Git\bin\bash.exe",
    [string]$DefaultCwd = "C:\dev",
    [switch]$SkipTailscale,
    [switch]$Uninstall,
    [switch]$FilesOnly   # files and config.json only: no npm, no scheduled task, nothing started (tests/installer.spec.js)
)

$ErrorActionPreference = "Stop"
# One absolute form: git's quoting breaks on a trailing backslash, and -Uninstall matches command lines with it.
$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir).TrimEnd('\')
$TaskName = "WebTerminal-$Port"  # the name register-task.ps1 gives it

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $FilesOnly -and -not $isAdmin) {
    Write-Host "ERROR: run this as Administrator (it registers a scheduled task)." -ForegroundColor Red
    exit 1
}

# Run a program and stop on a non-zero exit code. Under "Stop", Windows PowerShell turns any line a program
# writes to stderr (git and npm report progress there) into a fatal error, so stderr is not redirected in it.
function Invoke-Program([string]$What, [scriptblock]$Command) {
    $ErrorActionPreference = "Continue"
    $global:LASTEXITCODE = $null  # a command that is not found must not read as the last success
    & $Command 2>&1 | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: $What failed (exit code $LASTEXITCODE)." -ForegroundColor Red
        exit 1
    }
}

# The worker and the web of THIS install: monitor.js starts both by full path.
function Get-InstalledChildren {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $line = $_.CommandLine
        $line -and (@("server.js", "pty-worker.js") | Where-Object { $line.IndexOf("$InstallDir\$_", [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    }
}

# --- Uninstall ---
if ($Uninstall) {
    Write-Host "Uninstalling Web Terminal from $InstallDir ..." -ForegroundColor Yellow
    # The task and the tailnet address are named by port alone, so another install may own them: only ours go.
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $ours = [bool]($task -and @($task.Actions | Where-Object { "$($_.WorkingDirectory)".TrimEnd('\') -eq $InstallDir }).Count)
    if ($ours) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    } elseif ($task) {
        Write-Host "[WARN] Task '$TaskName' belongs to another folder; left as it is." -ForegroundColor Yellow
    }

    # The monitor first, or it would start the others again. It has no path on its command line, so it is known as
    # the children's parent - and only one that started before them: Windows reuses the ids of dead processes.
    $children = @(Get-InstalledChildren)
    foreach ($child in $children) {
        Get-CimInstance Win32_Process -Filter "ProcessId=$($child.ParentProcessId)" |
            Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match '(^|[\\/"\s])monitor\.js' -and $_.CreationDate -le $child.CreationDate } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    Get-InstalledChildren | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (-not $children.Count) { Write-Host "No running server of this install was found." }

    if (-not $SkipTailscale -and ($ours -or $children.Count) -and (Get-Command tailscale -ErrorAction SilentlyContinue)) {
        & { $ErrorActionPreference = "Continue"; tailscale serve --https=443 off 2>&1 | Out-Null }
    }
    Write-Host "Done. Files left in $InstallDir (delete manually if needed)." -ForegroundColor Green
    exit 0
}

# --- Pre-checks ---
Write-Host "=== Web Terminal Installer ===" -ForegroundColor Cyan

# Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "ERROR: Node.js not found. Install from https://nodejs.org" -ForegroundColor Red
    exit 1
}
Write-Host "[OK] Node.js $(node --version)" -ForegroundColor Green

# Git Bash
if (-not (Test-Path $Shell)) {
    Write-Host "ERROR: Git Bash not found at $Shell" -ForegroundColor Red
    Write-Host "       Install Git for Windows or pass -Shell parameter" -ForegroundColor Yellow
    exit 1
}
Write-Host "[OK] Git Bash found" -ForegroundColor Green

# npm would replace files a running server holds, and a second monitor would fight the first over the port.
if (-not $FilesOnly -and (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
    Write-Host "ERROR: something already answers on port $Port. To update a running install use git pull and scripts\cold-restart.ps1; to replace it, run -Uninstall first." -ForegroundColor Red
    exit 1
}

# --- Install ---
Write-Host "`nInstalling to $InstallDir ..." -ForegroundColor Cyan

if (Test-Path "$InstallDir\.git") {
    Write-Host "Existing install found, pulling updates..."
    Invoke-Program "git pull" { git -C $InstallDir pull --ff-only }
} elseif ((Test-Path $InstallDir) -and (Get-ChildItem -Force $InstallDir | Select-Object -First 1)) {
    Write-Host "ERROR: $InstallDir is not empty and is not a web-terminal checkout. Move it away or pass another -InstallDir." -ForegroundColor Red
    exit 1
} else {
    # A git checkout, so "git pull" updates it: from the one this script is in, else from GitHub.
    $repoUrl = "https://github.com/Adiel-Sharabi/web-terminal.git"
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    if (Test-Path "$scriptDir\.git") {
        Invoke-Program "git clone" { git clone --quiet $scriptDir $InstallDir }
        $origin = git -C $scriptDir config --get remote.origin.url
        if (-not $origin) { $origin = $repoUrl }
        $origin = $origin -replace '^(https?://)[^/@]*@', '$1'  # never copy a token kept in the url
        Invoke-Program "git remote" { git -C $InstallDir remote set-url origin $origin }
    } else {
        Invoke-Program "git clone" { git clone --quiet $repoUrl $InstallDir }
    }
}
Write-Host "[OK] Files in place" -ForegroundColor Green

# npm install
if (-not $FilesOnly) {
    Write-Host "Installing dependencies..."
    Push-Location $InstallDir
    Invoke-Program "npm install" { npm install --omit=dev --no-audit --no-fund }
    Pop-Location
    Write-Host "[OK] Dependencies installed" -ForegroundColor Green
}

# --- Create config.json (if not exists) ---
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path $configPath)) {
    $configObj = @{
        port = $Port
        user = $User
        password = $Password
        shell = $Shell
        defaultCwd = $DefaultCwd
        scanFolders = @($DefaultCwd)
    }
    # Not Set-Content -Encoding UTF8: Windows PowerShell adds a byte-order mark, and the server cannot read that.
    [IO.File]::WriteAllText($configPath, ($configObj | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
    Write-Host "[OK] Created config.json" -ForegroundColor Green
} else {
    Write-Host "[OK] config.json already exists (not overwritten)" -ForegroundColor Green
}

if ($FilesOnly) { exit 0 }

# --- Scheduled task (auto-start on boot, no window) ---
Write-Host "`nConfiguring auto-start..." -ForegroundColor Cyan
& "$InstallDir\register-task.ps1" -Port $Port | Out-Null
Write-Host "[OK] Scheduled task '$TaskName' created (starts on boot)" -ForegroundColor Green

# --- Start now ---
Write-Host "`nStarting Web Terminal..." -ForegroundColor Cyan
Start-ScheduledTask -TaskName $TaskName
$listening = $null
for ($i = 0; $i -lt 30 -and -not $listening; $i++) {
    Start-Sleep -Seconds 1
    $listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
}
if ($listening) {
    Write-Host "[OK] Running on port $Port" -ForegroundColor Green
} else {
    Write-Host "[WARN] Not listening after 30 seconds. See $InstallDir\logs\monitor.log" -ForegroundColor Yellow
}

# --- Tailscale ---
if (-not $SkipTailscale) {
    if (Get-Command tailscale -ErrorAction SilentlyContinue) {
        Write-Host "`nExposing via Tailscale..." -ForegroundColor Cyan
        Invoke-Program "tailscale serve" { tailscale serve --bg $Port }
        $tsStatus = tailscale status --json | ConvertFrom-Json
        $dnsName = $tsStatus.Self.DNSName.TrimEnd('.')
        Write-Host "[OK] Tailscale configured" -ForegroundColor Green
        Write-Host ""
        Write-Host "=== Access URLs ===" -ForegroundColor Cyan
        Write-Host "  Local:     http://localhost:$Port" -ForegroundColor White
        Write-Host "  Tailscale: https://$dnsName" -ForegroundColor White
    } else {
        Write-Host "`n[SKIP] Tailscale not found. Install from https://tailscale.com/download" -ForegroundColor Yellow
    }
} else {
    Write-Host ""
    Write-Host "=== Access URL ===" -ForegroundColor Cyan
    Write-Host "  Local: http://localhost:$Port" -ForegroundColor White
}

Write-Host ""
Write-Host "Login: $User / $Password" -ForegroundColor Yellow
Write-Host ""
Write-Host "Setup complete!" -ForegroundColor Green
