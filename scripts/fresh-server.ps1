$ErrorActionPreference = "Stop"

$repo = Resolve-Path (Join-Path $PSScriptRoot "..")
$port = if ($env:PORT) { $env:PORT } else { "3000" }

$listeners = netstat -ano |
  Select-String -Pattern "LISTENING" |
  Where-Object { $_.Line -match "[:.]$port\s" }

$pids = @()
foreach ($listener in $listeners) {
  $parts = $listener.Line.Trim() -split "\s+"
  if ($parts.Length -ge 5) {
    $pids += [int]$parts[-1]
  }
}

foreach ($processId in ($pids | Sort-Object -Unique)) {
  Stop-Process -Id $processId -Force
}

$env:PORT = $port
Start-Process -WindowStyle Hidden -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $repo
Write-Host "GE Alchemist running at http://localhost:$port"
