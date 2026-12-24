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
    & $Command 2>&1 | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: $What failed (exit code $LASTEXITCODE)." -ForegroundColor Red
        exit 1
    }
}

# --- Uninstall ---
if ($Uninstall) {
    Write-Host "Uninstalling Web Terminal..." -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    # Stop this install's server on this port. The monitor first, or it would start the others again.
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        $web = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
        $script = Join-Path $InstallDir "server.js"
        if ($web -and $web.CommandLine -and $web.CommandLine.IndexOf($script, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $monitor = Get-CimInstance Win32_Process -Filter "ProcessId=$($web.ParentProcessId)" | Where-Object { $_.CommandLine -like '*monitor.js*' }
            $stop = @($web.ProcessId)
            if ($monitor) {
                $stop = @($monitor.ProcessId) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($monitor.ProcessId)" | ForEach-Object { $_.ProcessId })
            }
            Stop-Process -Id $stop -Force -ErrorAction SilentlyContinue
        } else {
            Write-Host "[WARN] Port $Port is used by something that is not $script; left running." -ForegroundColor Yellow
        }
    }
    if (-not $SkipTailscale) {
        tailscale serve --https=443 off 2>$null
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
