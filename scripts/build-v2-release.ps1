# Build and stage Mana v2.0.0 for Windows (NSIS + portable, with MSI for stable releases)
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
$appVersion = (Get-Content -LiteralPath (Join-Path $desktopDir 'package.json') -Raw | ConvertFrom-Json).version
$isPrerelease = (($appVersion -split '\+', 2)[0] -like '*-*')
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'release-artifacts-v2' }
$archSlug = if ($Target -like 'aarch64*') { 'arm64' } else { 'x64' }
$stageDir = Join-Path $repoRoot "tmp\v2-stage-win-$archSlug"

if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
New-Item -ItemType Directory -Path $stageDir, $OutDir -Force | Out-Null

$bundleRoot = Join-Path $desktopDir "src-tauri\target\$Target\release\bundle"
function Get-ReleaseInstallers([string]$Suffix = '') {
    $stem = "Mana_${appVersion}_$archSlug"
    $nsis = Join-Path $bundleRoot "nsis\$stem-setup.exe$Suffix"
    if (Test-Path -LiteralPath $nsis -PathType Leaf) { Get-Item -LiteralPath $nsis }
    $msiDir = Join-Path $bundleRoot 'msi'
    if (-not $isPrerelease -and (Test-Path -LiteralPath $msiDir)) {
        Get-ChildItem -LiteralPath $msiDir -File -Filter "${stem}_*.msi$Suffix"
    }
}

# 1. Build Tauri release binary / installers
Push-Location $desktopDir
try {
    if (-not (Test-Path -LiteralPath (Join-Path $desktopDir 'node_modules'))) {
        npm ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "mana-desktop npm ci failed." }
    }
    if (-not $SkipTauriBuild) {
        $tauriBuildArgs = @('build', '--target', $Target)
        if ($isPrerelease) {
            # MSI cannot distinguish the prerelease from the corresponding stable ProductVersion.
            $tauriBuildArgs += @('--bundles', 'nsis')
        }
        # A same-version rebuild may no longer produce a signature.
        foreach ($old in @(Get-ReleaseInstallers; Get-ReleaseInstallers '.sig')) {
            Remove-Item -LiteralPath $old.FullName -Force
        }
        npx tauri @tauriBuildArgs
        if ($LASTEXITCODE -ne 0) { throw "tauri build failed." }
    }
} finally {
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

# Select matching Tauri installers even when -SkipTauriBuild reuses a bundle tree.
$installers = @(Get-ReleaseInstallers)
if (-not ($installers | Where-Object Extension -eq '.exe')) { throw "Missing NSIS installer for $appVersion ($archSlug)" }
if (-not $isPrerelease -and -not ($installers | Where-Object Extension -eq '.msi')) { throw "Missing MSI for $appVersion ($archSlug)" }

# Only clean versioned Windows release names. OutDir can contain unrelated files.
$versionPattern = '[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?'
$installerPattern = '^Mana_' + $versionPattern + '_(?:x64|arm64)(?:-setup\.exe|_en-US\.msi)(?:\.sig)?$'
$portablePattern = '^Mana-' + $versionPattern + '-(?:win-(?:x64|arm64)-portable|portable-windows-(?:x64|arm64))\.zip$'
Get-ChildItem -LiteralPath $OutDir -File | Where-Object {
    $_.Name -eq 'SHA256SUMS.txt' -or $_.Name -match $installerPattern -or $_.Name -match $portablePattern
} | Remove-Item -Force

$artifacts = @(foreach ($installer in $installers) {
    Copy-Item -LiteralPath $installer.FullName -Destination $OutDir -Force -PassThru
    $signature = "$($installer.FullName).sig"
    if (Test-Path -LiteralPath $signature -PathType Leaf) {
        Copy-Item -LiteralPath $signature -Destination $OutDir -Force -PassThru
    }
})

$portableZip = Join-Path $OutDir "Mana-$appVersion-win-$archSlug-portable.zip"
Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $portableZip -CompressionLevel Optimal
$artifacts += Get-Item -LiteralPath $portableZip

$hashLines = $artifacts | Sort-Object Name | ForEach-Object {
    $h = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$h  $($_.Name)"
}
Set-Content -LiteralPath (Join-Path $OutDir 'SHA256SUMS.txt') -Value $hashLines
Write-Host "[build-v2-release] Windows ($archSlug) artifacts ready in $OutDir"
