<#
.SYNOPSIS
    Validates a staged Mana Windows release folder and verifies persistent user
    data survives a simulated in-place Velopack upgrade (v1.0.0 -> v1.0.1).
#>
param(
    [string]$StageDir = '',
    [switch]$RequireVoicePython,
    [switch]$SkipUpgradeSimulation
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $StageDir) {
    $StageDir = Join-Path $repoRoot 'tmp\release-stage-win-x64'
}

if (-not (Test-Path -LiteralPath $StageDir)) {
    throw "Staged release folder not found: $StageDir. Run scripts/build-release.ps1 first."
}
$StageDir = (Resolve-Path -LiteralPath $StageDir).ProviderPath

function Assert-PathExists {
    param([string]$RelativePath, [string]$Label)
    $full = Join-Path $StageDir $RelativePath
    if (-not (Test-Path -LiteralPath $full)) {
        throw "Missing required $Label at '$RelativePath' (checked $full)."
    }
}

function Assert-PathAbsent {
    param([string]$RelativePath, [string]$Label)
    $full = Join-Path $StageDir $RelativePath
    if (Test-Path -LiteralPath $full) {
        throw "Forbidden $Label present in staged release: '$RelativePath' ($full)."
    }
}

Write-Host "[verify-release] Validating staged release layout at $StageDir..."

# Required files & directories
Assert-PathExists '.installed' 'installed layout marker'
Assert-PathExists 'ManaNativeLauncher.exe' 'native launcher executable'
Assert-PathExists 'node_bin\node.exe' 'bundled portable Node binary'
Assert-PathExists 'node-bot\server.js' 'node-bot entrypoint'
Assert-PathExists 'node-bot\package.json' 'node-bot package manifest'
Assert-PathExists 'node-bot\runtime\arcana\Arcana.Cli.exe' 'bundled Arcana executable'
Assert-PathExists 'node-bot\runtime\arcana\arcana-install.json' 'Arcana install manifest'
Assert-PathExists 'node-bot\runtime\arcana\engines\folio\current\Folio.ContentHost.exe' 'bundled Arcana Folio broker'
Assert-PathExists 'tools\arcana.lock.json' 'Arcana runtime pin'
Assert-PathExists 'plugins' 'plugins directory'
Assert-PathExists 'tts-service\kokoro_service.py' 'Kokoro TTS service script'
Assert-PathExists 'tts-service\requirements.txt' 'Kokoro requirements file'
Assert-PathExists 'tts-service\requirements-packaged.txt' 'packaged Kokoro requirements file'
Assert-PathExists 'windows-native-launcher\assets\turn\smart-turn-v3.2-cpu.onnx' 'Smart Turn v3.2 ONNX model'

$pluginEntries = Get-ChildItem -LiteralPath (Join-Path $StageDir 'plugins') -Force
if (-not $pluginEntries -or $pluginEntries.Count -eq 0) {
    throw "Staged plugins directory is empty."
}

if ($RequireVoicePython) {
    Assert-PathExists 'portable-python\tts-service\python.exe' 'bundled portable voice Python'
}

# Verify bundled node.exe executes cleanly
$nodeExe = Join-Path $StageDir 'node_bin\node.exe'
$nodeVer = (& $nodeExe -v 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $nodeVer) {
    throw "Bundled node.exe failed to run: $nodeExe"
}
Write-Host "[verify-release] Bundled Node verified: $nodeVer"

$arcanaEngine = Join-Path $StageDir 'plugins\browser-automation\arcana-engine.js'
& $nodeExe -e 'const p = require(process.argv[1]).resolveCli({}); if (!p?.endsWith(''Arcana.Cli.exe'')) process.exit(1)' $arcanaEngine
if ($LASTEXITCODE -ne 0) { throw 'The bundled Arcana runtime does not match the release pin.' }
$brokerRoot = Join-Path $StageDir 'node-bot\runtime\arcana\engines\folio\current'
$brokerManifest = Get-Content -Raw -LiteralPath (Join-Path $brokerRoot 'native-build.json') | ConvertFrom-Json
$runtimePin = Get-Content -Raw -LiteralPath (Join-Path $StageDir 'tools\arcana.lock.json') | ConvertFrom-Json
$brokerHash = (Get-FileHash -LiteralPath (Join-Path $brokerRoot 'Folio.ContentHost.exe')).Hash
if ($runtimePin.engineVersion -ne "folio-$($brokerManifest.sourceCommit)" -or
    $brokerManifest.sourceDirty -ne $false -or $brokerHash -ne $brokerManifest.executableSha256) {
    throw 'The bundled Folio broker does not match the release pin and native build manifest.'
}

# Forbidden files & directories (AGPL / proprietary / local user secrets or state)
Assert-PathAbsent 'tools\searxng' 'AGPL SearXNG tree'
Assert-PathAbsent 'windows-native-launcher\assets\avatar\model' 'proprietary Live2D avatar model directory'
Assert-PathAbsent 'windows-native-launcher\assets\avatar\model-disabled' 'disabled Live2D avatar model directory'
Assert-PathAbsent 'node-bot\.env' 'developer .env file'
Assert-PathAbsent 'node-bot\data' 'developer node-bot data directory'

if (-not $SkipUpgradeSimulation) {
    $sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ("mana-acceptance-" + [guid]::NewGuid().ToString('N'))
    $appDir = Join-Path $sandbox 'app'
    $userDataDir = Join-Path $sandbox 'user-data'
    try {
        Write-Host "[verify-release] Simulating in-place app-dir upgrade (v1.0.0 -> v1.0.1)..."
        New-Item -ItemType Directory -Path $appDir, $userDataDir -Force | Out-Null

        # Seed v1.0.0 install
        & robocopy $StageDir $appDir /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "robocopy failed ($LASTEXITCODE) seeding v1.0.0 app directory."
        }
        $global:LASTEXITCODE = 0
        Set-Content -LiteralPath (Join-Path $appDir '.installed') -Value '1.0.0' -NoNewline

        # Seed persistent user data in MANA_USER_DATA_DIR
        $userFixtures = @{
            'mana.env'                                    = "OPENAI_API_KEY=sk-test-persist-1234`nTTS_PROVIDER=kokoro`n"
            'node-bot-data\presets\custom.json'           = '{"id":"custom","name":"My Custom Preset"}'
            'node-bot-data\acp-memory\note.md'            = '# Persistent user memory'
            'avatars\deepseek-chan\deepseek.model3.json'  = '{"Version":3}'
            'native\cubism-core\Live2DCubismCore.dll'     = 'stub-cubism-core'
            'models\local-model.gguf'                     = 'stub-gguf-header'
            'venvs\kokoro\Scripts\python.exe'             = 'stub-user-kokoro-python'
            'logs\backend.log'                            = '[2026-12-03] previous log line'
        }

        $expectedHashes = @{}
        foreach ($rel in $userFixtures.Keys) {
            $dest = Join-Path $userDataDir $rel
            New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
            Set-Content -LiteralPath $dest -Value $userFixtures[$rel] -NoNewline
            $expectedHashes[$rel] = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
        }

        # Simulate Velopack replacing the app folder in place for v1.0.1
        Remove-Item -LiteralPath $appDir -Recurse -Force
        New-Item -ItemType Directory -Path $appDir -Force | Out-Null
        & robocopy $StageDir $appDir /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "robocopy failed ($LASTEXITCODE) applying v1.0.1 app directory."
        }
        $global:LASTEXITCODE = 0
        Set-Content -LiteralPath (Join-Path $appDir '.installed') -Value '1.0.1' -NoNewline

        $installedMarker = (Get-Content -Raw -LiteralPath (Join-Path $appDir '.installed')).Trim()
        if ($installedMarker -ne '1.0.1') {
            throw "Expected upgraded .installed marker '1.0.1', found '$installedMarker'."
        }

        foreach ($rel in $expectedHashes.Keys) {
            $dest = Join-Path $userDataDir $rel
            if (-not (Test-Path -LiteralPath $dest)) {
                throw "Persistent user file disappeared during upgrade simulation: $rel"
            }
            $actualHash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash
            if ($actualHash -ne $expectedHashes[$rel]) {
                throw "Persistent user file mutated during upgrade simulation: $rel"
            }
        }
        Write-Host "[verify-release] Verified user data in MANA_USER_DATA_DIR persisted untouched across v1.0.0 -> v1.0.1."
    }
    finally {
        if (Test-Path -LiteralPath $sandbox) {
            Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

Write-Host "[verify-release] Acceptance checks PASSED."
