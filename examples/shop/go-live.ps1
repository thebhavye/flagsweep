# Puts the Lumen & Co. shop on the internet for real visitors, from this PC:
# the shop in one window, a Cloudflare quick tunnel in another. Flagsmith
# stays private; only the shop is reachable. Close both windows to stop.
#
#   powershell -ExecutionPolicy Bypass -File examples\shop\go-live.ps1
#
# Needs Docker running (the self-hosted Flagsmith) and cloudflared.exe.
# The public URL changes every time the tunnel starts: share the new one.

param(
  [string]$EnvFile = "infra\demo.8010.env",
  [int]$Port = 3300,
  [string]$Cloudflared = "$env:USERPROFILE\tools\cloudflared\cloudflared.exe"
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root

if (-not (Test-Path $EnvFile)) { throw "No $EnvFile. Run: npm run demo -- --setup-only" }
if (-not (Test-Path $Cloudflared)) { throw "No cloudflared at $Cloudflared. Download cloudflared-windows-amd64.exe from https://github.com/cloudflare/cloudflared/releases and pass -Cloudflared <path>." }

# Credentials go into this process's environment only; nothing is printed.
foreach ($line in Get-Content $EnvFile) {
  if ($line -match '^([A-Z_]+)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] }
}
$headers = @{ Authorization = "Api-Key $env:FLAGSMITH_API_KEY" }
$environments = (Invoke-RestMethod "$env:FLAGSMITH_API_URL/environments/?project=$env:FLAGSMITH_PROJECT_ID" -Headers $headers).results
$production = $environments | Where-Object { $_.name -eq 'Production' }
$env:FLAGSMITH_ENVIRONMENT_KEY = $production.api_key
$env:FLAGSMITH_HOST = $env:FLAGSMITH_API_URL -replace '/api/v1/?$', ''
$env:PORT = "$Port"
Remove-Item env:SHOP_ALLOW_SIMULATOR -ErrorAction SilentlyContinue

$running = (Invoke-RestMethod "$env:FLAGSMITH_API_URL/environments/$($production.api_key)/experiments/" -Headers $headers).results | Where-Object { $_.status -eq 'running' -and $_.name -like '*real visitors*' }
if (-not $running) { Write-Host "No real-visitor experiment is running. Start one: node examples/shop/experiment/start-live.mjs" -ForegroundColor Yellow }

Start-Process -FilePath node -ArgumentList 'examples/shop/server.mjs' -WorkingDirectory $root
$log = Join-Path $env:TEMP 'lumen-tunnel.log'
Remove-Item $log -ErrorAction SilentlyContinue
Start-Process -FilePath $Cloudflared -ArgumentList @('tunnel', '--no-autoupdate', '--url', "http://127.0.0.1:$Port", '--logfile', $log)

for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 1
  if (Test-Path $log) {
    $url = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1
    if ($url) { break }
  }
}
if ($url) {
  $public = $url.Matches[0].Value
  Write-Host "`nThe shop is live: $public" -ForegroundColor Green
  Write-Host "Live results:     $public/results"
} else {
  Write-Host "The tunnel didn't report a URL yet; look in the cloudflared window or $log." -ForegroundColor Yellow
}
