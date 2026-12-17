<#
  Publish this machine's web-terminal on the tailnet, on the https port its publicUrl names.
  The ONE place that mounts it (#686): install.ps1 and a boot wrapper call this.

  - only ADDS a missing mount: a port that holds something else is reported and left alone
  - never on a port Funnel opens to the internet, and says so loudly if it is already on one
  - -Off removes only mounts that point at web-terminal

  Output: one line per finding. Exit 0 = the mount is as wanted, 1 = it is not, because
  something needs a person or tailscale refused the change. ASCII only (PowerShell 5.1 reads this file as ANSI).
#>
param(
    [string]$ConfigFile = (Join-Path (Split-Path -Parent $PSScriptRoot) 'config.json'),
    [string]$Tailscale = 'C:\Program Files\Tailscale\tailscale.exe',
    [int]$Port = 0,
    [int]$WaitSec = 60,
    [switch]$Off
)
$ErrorActionPreference = 'Continue'
function Say([string]$s) { Write-Output ('tailnet: ' + $s) }
function PortOf([string]$hostPort) { [int]($hostPort.Substring($hostPort.LastIndexOf(':') + 1)) }

if (-not (Test-Path $Tailscale)) { Say 'tailscale is not installed - skipping'; exit 0 }

# An unreadable config is not "no publicUrl": guessing 443 could publish on the wrong port.
$config = $null
if (Test-Path $ConfigFile) {
    try { $config = Get-Content $ConfigFile -Raw -ErrorAction Stop | ConvertFrom-Json } catch { }
    if ($null -eq $config) { Say 'config.json could not be read - not touching any mount'; exit 1 }
}
if ($Port -le 0) { $Port = 7681; if ($config -and $config.port) { $Port = [int]$config.port } }
$local = '(127\.0\.0\.1|localhost|\[::1\])'
$ours = '^http://' + $local + ':' + $Port + '(/|$)'

# At boot tailscaled may not have reached Running yet. Wait, bounded.
$until = (Get-Date).AddSeconds($WaitSec)
while ($true) {
    $state = ''
    try { $state = (& $Tailscale status --json 2>$null | Out-String | ConvertFrom-Json).BackendState } catch { }
    if ($state -eq 'Running' -or (Get-Date) -ge $until) { break }
    Start-Sleep -Seconds 5
}
if ($state -ne 'Running') { Say ("backend not Running (state '" + $state + "') - skipping"); exit 1 }

$serve = $null
try {
    $raw = (& $Tailscale serve status --json 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $raw) { $serve = $raw | ConvertFrom-Json }
} catch { $serve = $null }
if ($null -eq $serve) { Say 'serve status could not be read - not touching any mount'; exit 1 }

$mounts = @()
if ($serve.Web) {
    foreach ($site in $serve.Web.PSObject.Properties) {
        foreach ($h in $site.Value.Handlers.PSObject.Properties) {
            $mounts += [pscustomobject]@{ Port = (PortOf $site.Name); Path = $h.Name; Proxy = [string]$h.Value.Proxy }
        }
    }
}
$funnel = @()
if ($serve.AllowFunnel) {
    foreach ($f in $serve.AllowFunnel.PSObject.Properties) { if ($f.Value) { $funnel += (PortOf $f.Name) } }
}
foreach ($m in @($mounts | Where-Object { $funnel -contains $_.Port -and $_.Proxy -match $ours })) {
    Say ('DANGER: web-terminal is open to the INTERNET on :' + $m.Port + ' (Funnel). Turn it off: tailscale serve --https=' + $m.Port + ' off')
}
# A TCP forward publishes the port with no Web entry at all.
if ($serve.TCP) {
    foreach ($t in $serve.TCP.PSObject.Properties) {
        if ($funnel -contains [int]$t.Name -and [string]$t.Value.TCPForward -match ('^' + $local + ':' + $Port + '$')) {
            Say ('DANGER: web-terminal is open to the INTERNET on :' + $t.Name + ' (Funnel). Turn it off: tailscale serve --tcp=' + $t.Name + ' off')
        }
    }
}

if ($Off) {
    $failed = $false
    foreach ($p in @($mounts | Where-Object { $_.Path -eq '/' -and $_.Proxy -match $ours } | ForEach-Object { $_.Port } | Sort-Object -Unique)) {
        $kind = '--https='
        if ($serve.TCP -and $serve.TCP."$p" -and $serve.TCP."$p".HTTP) { $kind = '--http=' }
        $out = & $Tailscale serve ($kind + $p) off 2>&1
        if ($LASTEXITCODE -eq 0) { Say ('removed the mount on :' + $p); continue }
        $failed = $true
        Say ('could not remove the mount on :' + $p + ': ' + (($out | Out-String) -replace '\s+', ' ').Trim())
    }
    if ($failed) { exit 1 }
    exit 0
}

$https = 443
if ($config -and $config.publicUrl) {
    $u = $null
    if (-not [Uri]::TryCreate([string]$config.publicUrl, [UriKind]::Absolute, [ref]$u) -or $u.Scheme -ne 'https') {
        Say 'publicUrl is not an https address - not touching any mount'; exit 1
    }
    $https = $u.Port
}

if ($funnel -contains $https) { Say ('REFUSING to mount on :' + $https + ' - that port is open to the internet (Funnel)'); exit 1 }

$there = @($mounts | Where-Object { $_.Port -eq $https })
$taken = $there.Count -gt 0 -or ($serve.TCP -and $serve.TCP."$https")
if ($taken) {
    if (@($there | Where-Object { $_.Path -eq '/' -and $_.Proxy -match $ours }).Count) { Say ('OK (:' + $https + ' -> ' + $Port + ')'); exit 0 }
    Say ('WARNING :' + $https + ' is mounted to [' + (($there | ForEach-Object { $_.Proxy }) -join ', ') + '], not to port ' + $Port + ' - leaving it alone, never evict')
    exit 1
}

Say (':' + $https + ' not mounted - restoring')
$out = & $Tailscale serve --bg ('--https=' + $https) $Port 2>&1
$code = $LASTEXITCODE
Say ('tailscale said: ' + (($out | Out-String) -replace '\s+', ' ').Trim())
if ($code -ne 0) { exit 1 }
exit 0
