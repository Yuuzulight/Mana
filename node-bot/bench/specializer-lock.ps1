# Hold deny-write and deny-delete handles across hash, launch and capture.
$ErrorActionPreference = 'Stop'
$handles = @()
try {
  foreach ($name in ($env:MANA_CAPTURE_FILES | ConvertFrom-Json)) {
    $handles += [IO.File]::Open($name, 'Open', 'Read', 'Read')
  }
  [Console]::WriteLine('LOCKED')
  [void][Console]::ReadLine()
} finally {
  foreach ($handle in $handles) { $handle.Dispose() }
}
