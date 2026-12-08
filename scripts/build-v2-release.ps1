# Build and stage Mana v2.0.0 Windows release (Tauri 2.x NSIS/MSI + portable bundle)
# Strictly excludes AGPL-3.0 tools\searxng, proprietary Live2D Cubism Core, and third-party avatar/model weights.
param(
    [ValidateSet('x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc')][string]$Target = 'x86_64-pc-windows-msvc',
    [string]$NodeVersion = '22.14.0',
    [string]$OutDir = '',
    [switch]$SkipTauriBuild
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$desktopDir = Join-Path $repoRoot 'mana-desktop'
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'release-artifacts-v2' }
$archSlug = if ($Target -like 'aarch64*') { 'arm64' } else { 'x64' }
$stageDir = Join-Path $repoRoot "tmp\v2-stage-win-$archSlug"
$sylphiraPath = $null
if ($env:MANA_SYLPHIRA_BINARY -or $env:MANA_SYLPHIRA_SHA256) {
    if (-not $env:MANA_SYLPHIRA_BINARY -or $env:MANA_SYLPHIRA_SHA256 -notmatch '^[a-f0-9]{64}$') {
        throw 'Set MANA_SYLPHIRA_BINARY and its matching MANA_SYLPHIRA_SHA256.'
    }
    $sylphiraPath = (Get-Item -LiteralPath $env:MANA_SYLPHIRA_BINARY).FullName
    $actualHash = (Get-FileHash -LiteralPath $sylphiraPath -Algorithm SHA256).Hash
    if ($actualHash -ne $env:MANA_SYLPHIRA_SHA256) {
        throw 'The Sylphira binary does not match MANA_SYLPHIRA_SHA256.'
    }
}

if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
New-Item -ItemType Directory -Path $stageDir, $OutDir -Force | Out-Null

# 1. Build Tauri release binary / installers
$sylphiraConfig = $null
Push-Location $desktopDir
try {
    if (-not (Test-Path -LiteralPath (Join-Path $desktopDir 'node_modules'))) {
        npm ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "mana-desktop npm ci failed." }
    }
    if (-not $SkipTauriBuild) {
        $tauriArgs = @('build', '--target', $Target)
        if ($sylphiraPath) {
            $sylphiraConfig = Join-Path $repoRoot "tmp\v2-sylphira-$archSlug.json"
            $resources = @{}
            $resources[$sylphiraPath] = 'sylphira/sylphira-embed.exe'
            $configJson = @{ bundle = @{ resources = $resources } } | ConvertTo-Json -Depth 4
            [System.IO.File]::WriteAllText($sylphiraConfig, $configJson)
            $tauriArgs += @('--config', $sylphiraConfig)
        }
        npx tauri @tauriArgs
        if ($LASTEXITCODE -ne 0) { throw "tauri build failed." }
    }
} finally {
    if ($sylphiraConfig) { Remove-Item -LiteralPath $sylphiraConfig -ErrorAction SilentlyContinue }
    Pop-Location
}

# 2. Stage portable Node.js 22 runtime (strictly major >= 20 to match native addons)
function Get-NodeMajor([string]$ExePath) {
    if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) { return 0 }
    try {
        $ver = (& $ExePath --version 2>$null | Out-String).Trim().TrimStart('v', 'V')
        return [int]($ver.Split('.')[0])
    } catch {
        return 0
    }
}

$nodeBinDir = Join-Path $stageDir 'node_bin'
New-Item -ItemType Directory -Path $nodeBinDir -Force | Out-Null
$localNode = Join-Path $repoRoot 'node-bin\node.exe'
$systemNodeCmd = Get-Command node -ErrorAction SilentlyContinue
$systemNode = if ($systemNodeCmd) { $systemNodeCmd.Source } else { '' }
$hostIsX64 = ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64')

if (($archSlug -eq 'x64') -and $hostIsX64 -and ((Get-NodeMajor $localNode) -ge 20)) {
    Copy-Item -LiteralPath $localNode -Destination (Join-Path $nodeBinDir 'node.exe') -Force
} elseif (($archSlug -eq 'x64') -and $hostIsX64 -and ((Get-NodeMajor $systemNode) -ge 20)) {
    Copy-Item -LiteralPath $systemNode -Destination (Join-Path $nodeBinDir 'node.exe') -Force
} else {
    $zipName = "node-v$NodeVersion-win-$archSlug.zip"
    $tmpZip = Join-Path $repoRoot "tmp\$zipName"
    New-Item -ItemType Directory -Path (Split-Path $tmpZip) -Force | Out-Null
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/$zipName" -OutFile $tmpZip -UseBasicParsing
    $extDir = Join-Path $repoRoot "tmp\node-ext-v2-$archSlug"
    Expand-Archive -LiteralPath $tmpZip -DestinationPath $extDir -Force
    $exe = Get-ChildItem -LiteralPath $extDir -Recurse -Filter 'node.exe' | Select-Object -First 1
    Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $nodeBinDir 'node.exe') -Force
    Remove-Item -LiteralPath $extDir, $tmpZip -Recurse -Force -ErrorAction SilentlyContinue
}

# 3. Stage node-bot (production deps only) & plugins (strictly excluding AGPL-3.0 searxng & proprietary Live2D)
$nodeBotSrc = Join-Path $repoRoot 'node-bot'
if (-not (Test-Path -LiteralPath (Join-Path $nodeBotSrc 'node_modules'))) {
    Push-Location $nodeBotSrc
    try {
        npm ci --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "node-bot npm ci failed." }
    } finally { Pop-Location }
}

& robocopy $nodeBotSrc (Join-Path $stageDir 'node-bot') /E /NFL /NDL /NJH /NJS /NC /NS /XD data test .cache tmp /XF .env '*.log' | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy node-bot failed ($LASTEXITCODE)." }
$global:LASTEXITCODE = 0

& robocopy (Join-Path $repoRoot 'plugins') (Join-Path $stageDir 'plugins') /E /NFL /NDL /NJH /NJS /NC /NS /XD test node_modules .git | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy plugins failed ($LASTEXITCODE)." }
$global:LASTEXITCODE = 0

# Explicit license/redistribution guard
foreach ($forbidden in @(
    (Join-Path $stageDir 'tools\searxng'),
    (Join-Path $stageDir 'avatars\model'),
    (Join-Path $stageDir 'native\cubism-core')
)) {
    if (Test-Path -LiteralPath $forbidden) { Remove-Item -LiteralPath $forbidden -Recurse -Force }
}

Set-Content -LiteralPath (Join-Path $stageDir '.installed') -Value '2.0.0' -NoNewline

$tauriExe = Join-Path $desktopDir "src-tauri\target\$Target\release\mana-desktop.exe"
if (-not (Test-Path -LiteralPath $tauriExe)) {
    $tauriExe = Join-Path $desktopDir "src-tauri\target\release\mana-desktop.exe"
}
if (Test-Path -LiteralPath $tauriExe) {
    Copy-Item -LiteralPath $tauriExe -Destination (Join-Path $stageDir 'Mana.exe') -Force
} else {
    throw "Expected built binary not found at $tauriExe"
}

if ($sylphiraPath) {
    $rendererDir = Join-Path $stageDir 'sylphira'
    New-Item -ItemType Directory -Path $rendererDir | Out-Null
    Copy-Item -LiteralPath $sylphiraPath -Destination (Join-Path $rendererDir 'sylphira-embed.exe')
}

$bundleRoot = Join-Path $desktopDir "src-tauri\target\$Target\release\bundle"
# An existing installer may predate the requested Sylphira build.
if ((Test-Path -LiteralPath $bundleRoot) -and -not ($SkipTauriBuild -and $sylphiraPath)) {
    Get-ChildItem -LiteralPath $bundleRoot -Recurse -File | Where-Object { $_.Extension -in @('.exe', '.msi', '.sig', '.json') } | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $OutDir $_.Name) -Force
    }
}

$portableZip = Join-Path $OutDir "Mana-2.0.0-win-$archSlug-portable.zip"
if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force }
Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $portableZip -CompressionLevel Optimal

$hashLines = Get-ChildItem -LiteralPath $OutDir -File | Where-Object { $_.Name -ne 'SHA256SUMS.txt' } | Sort-Object Name | ForEach-Object {
    $h = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$h  $($_.Name)"
}
Set-Content -LiteralPath (Join-Path $OutDir 'SHA256SUMS.txt') -Value $hashLines
Write-Host "[build-v2-release] Windows ($archSlug) artifacts ready in $OutDir"
