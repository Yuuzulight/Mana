# Build and package an unsigned standalone Mana Windows release using Velopack.
param(
    [string]$Version = '',
    [ValidateSet('win-x64', 'win-arm64')][string]$Runtime = 'win-x64',
    [string]$NodeVersion = '22.14.0',
    [string]$OutDir = '',
    [switch]$SkipFolioPack,
    [switch]$SkipVoicePython,
    [switch]$SkipVpk
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$launcherProject = Join-Path $repoRoot 'windows-native-launcher\ManaNativeLauncher.csproj'
$iconPath = Join-Path $repoRoot 'windows-native-launcher\assets\mana.ico'
$packFolioScript = Join-Path $repoRoot 'windows-native-launcher\pack-folio.ps1'

if (-not $Version) {
    $csprojXml = [xml](Get-Content -Raw -LiteralPath $launcherProject)
    $versionNode = $csprojXml.SelectSingleNode('//Version')
    $Version = if ($versionNode) { $versionNode.InnerText.Trim() } else { '' }
    if (-not $Version) {
        throw "Could not read <Version> from $launcherProject; pass -Version explicitly."
    }
}

if (-not $OutDir) {
    $OutDir = Join-Path $repoRoot 'release-artifacts'
}

$stageDir = Join-Path $repoRoot "tmp\release-stage-$Runtime"
if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force
}
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

# 1. Ensure Folio content host exists for the requested RID.
$csprojXml = [xml](Get-Content -Raw -LiteralPath $launcherProject)
$folioNode = $csprojXml.SelectSingleNode('//FolioCommit')
$folioCommit = if ($folioNode) { $folioNode.InnerText.Trim() } else { '' }
$folioHostExe = Join-Path $repoRoot "windows-native-launcher\folio-feed\content-host\$folioCommit\$Runtime\Folio.ContentHost.exe"
if (-not $SkipFolioPack -and -not (Test-Path -LiteralPath $folioHostExe)) {
    Write-Host "[build-release] Packing Folio ($Runtime)..."
    & $packFolioScript -Runtime $Runtime
    if ($LASTEXITCODE -ne 0) { throw "pack-folio.ps1 failed ($LASTEXITCODE)." }
}

# 2. Publish self-contained native launcher.
Write-Host "[build-release] Publishing ManaNativeLauncher v$Version ($Runtime)..."
dotnet publish $launcherProject `
    --configuration Release `
    --runtime $Runtime `
    --self-contained true `
    -p:PublishSingleFile=false `
    -p:DebugType=None `
    -p:DebugSymbols=false `
    -o $stageDir `
    --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed ($LASTEXITCODE)." }

# 3. Bundle portable Node binary (matching requested major version) into stage\node_bin\node.exe.
$stageNodeBin = Join-Path $stageDir 'node_bin'
New-Item -ItemType Directory -Path $stageNodeBin -Force | Out-Null
$targetMajor = ($NodeVersion -split '\.')[0]
$existingNode = Join-Path $repoRoot 'node-bin\node.exe'
$cachedNode = Join-Path $repoRoot "tmp\release-node-$Runtime\node.exe"
$selectedNode = $null
foreach ($candidateNode in @($existingNode, $cachedNode)) {
    if (Test-Path -LiteralPath $candidateNode) {
        $ver = (& $candidateNode -v 2>$null | Out-String).Trim()
        if ($ver -match "^v$targetMajor\.") {
            $selectedNode = $candidateNode
            break
        }
    }
}
if (-not $selectedNode) {
    $arch = if ($Runtime -eq 'win-arm64') { 'arm64' } else { 'x64' }
    $fileName = "node-v$NodeVersion-win-$arch.zip"
    $nodeUrl = "https://nodejs.org/dist/v$NodeVersion/$fileName"
    $nodeCacheDir = Join-Path $repoRoot "tmp\release-node-$Runtime"
    $tmpNodeZip = Join-Path $repoRoot "tmp\$fileName"
    New-Item -ItemType Directory -Path $nodeCacheDir -Force | Out-Null
    Write-Host "[build-release] Downloading portable Node v$NodeVersion ($arch)..."
    Invoke-WebRequest -Uri $nodeUrl -OutFile $tmpNodeZip -UseBasicParsing
    $extractTmp = Join-Path $repoRoot "tmp\node-extract-$Runtime"
    if (Test-Path -LiteralPath $extractTmp) { Remove-Item -LiteralPath $extractTmp -Recurse -Force }
    Expand-Archive -LiteralPath $tmpNodeZip -DestinationPath $extractTmp -Force
    $extractedExe = Get-ChildItem -LiteralPath $extractTmp -Recurse -Filter 'node.exe' | Select-Object -First 1
    if (-not $extractedExe) { throw "Could not find node.exe inside $fileName" }
    Copy-Item -LiteralPath $extractedExe.FullName -Destination (Join-Path $nodeCacheDir 'node.exe') -Force
    Remove-Item -LiteralPath $extractTmp, $tmpNodeZip -Recurse -Force -ErrorAction SilentlyContinue
    $selectedNode = Join-Path $nodeCacheDir 'node.exe'
}
Copy-Item -LiteralPath $selectedNode -Destination (Join-Path $stageNodeBin 'node.exe') -Force

function Copy-FilteredTree {
    param(
        [string]$Source,
        [string]$Destination,
        [string[]]$ExcludeDirs = @(),
        [string[]]$ExcludePatterns = @()
    )
    if (-not (Test-Path -LiteralPath $Source)) { return }
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $rcArgs = @($Source, $Destination, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS')
    if ($ExcludeDirs.Count -gt 0) {
        $rcArgs += '/XD'
        $rcArgs += $ExcludeDirs
    }
    if ($ExcludePatterns.Count -gt 0) {
        $rcArgs += '/XF'
        $rcArgs += $ExcludePatterns
    }
    & robocopy @rcArgs | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed ($LASTEXITCODE) copying $Source -> $Destination"
    }
    $global:LASTEXITCODE = 0
}

# 4. Stage node-bot, plugins, TTS wrappers, sandbox bundle, and launcher assets.
# Explicitly NEVER copy tools\searxng (AGPL-3.0) or assets\avatar\model* (DeepSeek-chan is user-imported).
Write-Host "[build-release] Staging node-bot and plugins..."
$nodeBotSrc = Join-Path $repoRoot 'node-bot'
if (-not (Test-Path -LiteralPath (Join-Path $nodeBotSrc 'node_modules'))) {
    Write-Host "[build-release] Installing node-bot production dependencies..."
    Push-Location $nodeBotSrc
    try {
        npm ci --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "npm ci --omit=dev failed ($LASTEXITCODE)." }
    } finally {
        Pop-Location
    }
}
Copy-FilteredTree `
    -Source $nodeBotSrc `
    -Destination (Join-Path $stageDir 'node-bot') `
    -ExcludeDirs @('data', 'test', '.cache', (Join-Path $nodeBotSrc 'runtime\arcana')) `
    -ExcludePatterns @('.env', '*.log', '*.prev.log', 'run-mana-queue.js', 'run-mana-self-work.js')

Write-Host '[build-release] Building the pinned Arcana and Folio runtime...'
& pwsh -NoProfile -File (Join-Path $repoRoot 'tools\install-arcana.ps1') `
    -Destination (Join-Path $stageDir 'node-bot\runtime\arcana') -Runtime $Runtime
if ($LASTEXITCODE -ne 0) { throw "install-arcana.ps1 failed ($LASTEXITCODE)." }

Copy-FilteredTree `
    -Source (Join-Path $repoRoot 'plugins') `
    -Destination (Join-Path $stageDir 'plugins') `
    -ExcludeDirs @('test', 'node_modules', '.git')

# Ensure windows-native-launcher\assets lives at the expected relative path without avatar/model*.
Copy-FilteredTree `
    -Source (Join-Path $repoRoot 'windows-native-launcher\assets') `
    -Destination (Join-Path $stageDir 'windows-native-launcher\assets') `
    -ExcludeDirs @('model', 'model-disabled')

# Minimal TTS service wrappers & pins (no local venvs or weights bundled).
New-Item -ItemType Directory -Path (Join-Path $stageDir 'tts-service') -Force | Out-Null
foreach ($f in @('kokoro_service.py', 'requirements.txt', 'requirements-packaged.txt')) {
    $src = Join-Path $repoRoot "tts-service\$f"
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination (Join-Path $stageDir "tts-service\$f") -Force
    }
}

foreach ($pair in @(
    @('tools\arcana.lock.json', 'tools\arcana.lock.json'),
    @('tools\read-accessibility-tree.ps1', 'tools\read-accessibility-tree.ps1'),
    @('tools\retriever_service.py', 'tools\retriever_service.py'),
    @('tools\retriever.py', 'tools\retriever.py'),
    @('tools\qwen3tts_service.py', 'tools\qwen3tts_service.py'),
    @('tools\qwen3-tts\requirements.txt', 'tools\qwen3-tts\requirements.txt'),
    @('tools\cosyvoice3_service.py', 'tools\cosyvoice3_service.py'),
    @('tools\cosyvoice\requirements.txt', 'tools\cosyvoice\requirements.txt')
)) {
    $src = Join-Path $repoRoot $pair[0]
    if (Test-Path -LiteralPath $src) {
        $dest = Join-Path $stageDir $pair[1]
        New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
        Copy-Item -LiteralPath $src -Destination $dest -Force
    }
}

if (-not $SkipVoicePython) {
    Write-Host "[build-release] Preparing portable Python for Kokoro TTS..."
    & node (Join-Path $repoRoot 'scripts\prepare-portable-python.js') --target tts-service
    if ($LASTEXITCODE -ne 0) { throw "prepare-portable-python.js failed ($LASTEXITCODE)." }
    $voicePythonSrc = Join-Path $repoRoot 'portable-python\tts-service'
    if (Test-Path -LiteralPath $voicePythonSrc) {
        Copy-FilteredTree -Source $voicePythonSrc -Destination (Join-Path $stageDir 'portable-python\tts-service')
    }
}

$sandboxBundleSrc = Join-Path $repoRoot 'tools\analysis-sandbox\bundle'
if (Test-Path -LiteralPath $sandboxBundleSrc) {
    Copy-FilteredTree -Source $sandboxBundleSrc -Destination (Join-Path $stageDir 'tools\analysis-sandbox\bundle')
}

# Remove any accidental AGPL searxng or model-disabled files before packing.
foreach ($forbidden in @(
    (Join-Path $stageDir 'tools\searxng'),
    (Join-Path $stageDir 'windows-native-launcher\assets\avatar\model'),
    (Join-Path $stageDir 'windows-native-launcher\assets\avatar\model-disabled')
)) {
    if (Test-Path -LiteralPath $forbidden) {
        Remove-Item -LiteralPath $forbidden -Recurse -Force
    }
}

# 5. Mark installed layout for ManaPaths.
Set-Content -LiteralPath (Join-Path $stageDir '.installed') -Value $Version -NoNewline

# 6. Build unsigned Velopack installer + portable archive.
if (-not $SkipVpk) {
    if (-not (Get-Command vpk -ErrorAction SilentlyContinue)) {
        Write-Host "[build-release] Installing vpk CLI tool..."
        dotnet tool install -g vpk
        if ($LASTEXITCODE -ne 0) { throw "Failed to install vpk CLI ($LASTEXITCODE)." }
    }
    $channel = if ($Runtime -eq 'win-arm64') { 'win-arm64' } else { 'win' }
    Write-Host "[build-release] Packing Velopack installer ($channel)..."
    $vpkArgs = @(
        'pack',
        '--packId', 'Mana',
        '--packVersion', $Version,
        '--packDir', $stageDir,
        '--mainExe', 'ManaNativeLauncher.exe',
        '--icon', $iconPath,
        '--packTitle', 'Mana',
        '--packAuthors', 'Mashiron Labs',
        '--channel', $channel,
        '--runtime', $Runtime,
        '--outputDir', $OutDir
    )
    $notesPath = Join-Path $repoRoot 'RELEASE_NOTES.md'
    if (Test-Path -LiteralPath $notesPath) {
        $vpkArgs += @('--releaseNotes', $notesPath)
    }
    & vpk @vpkArgs
    if ($LASTEXITCODE -ne 0) { throw "vpk pack failed ($LASTEXITCODE)." }
}

$portableZip = Join-Path $OutDir "Mana-$Version-$Runtime-portable.zip"
if (Test-Path -LiteralPath $portableZip) {
    Remove-Item -LiteralPath $portableZip -Force
}
$vpkChannel = if ($Runtime -eq 'win-arm64') { 'win-arm64' } else { 'win' }
$vpkPortable = Join-Path $OutDir "Mana-$vpkChannel-Portable.zip"
if (-not $SkipVpk -and (Test-Path -LiteralPath $vpkPortable)) {
    Move-Item -LiteralPath $vpkPortable -Destination $portableZip -Force
} else {
    Write-Host "[build-release] Creating portable archive $portableZip..."
    Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $portableZip -CompressionLevel Optimal
}

# 7. Write SHA256SUMS.txt.
$hashLines = Get-ChildItem -LiteralPath $OutDir -File |
    Where-Object { $_.Name -ne 'SHA256SUMS.txt' -and ($_.Extension -in @('.exe', '.nupkg', '.zip', '.json') -or $_.Name -like 'RELEASES*') } |
    Sort-Object Name |
    ForEach-Object {
        $h = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        "$h  $($_.Name)"
    }
Set-Content -LiteralPath (Join-Path $OutDir 'SHA256SUMS.txt') -Value $hashLines

Write-Host "[build-release] Done. Artifacts in ${OutDir}:"
Get-ChildItem -LiteralPath $OutDir -File | Select-Object Name, Length | Format-Table -AutoSize
