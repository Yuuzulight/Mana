#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$LogDirectory,
    [ValidateRange(10, 120)][int]$StartupTimeoutSeconds = 60,
    [switch]$VerifyWhisper
)

$ErrorActionPreference = 'Stop'
$archivePath = (Resolve-Path -LiteralPath $Archive).Path
$logs = (New-Item -ItemType Directory -Path $LogDirectory -Force).FullName
$scratch = [System.IO.Directory]::CreateTempSubdirectory('mana-smoke-').FullName
$portable = Join-Path $scratch 'app'
$data = (New-Item -ItemType Directory -Path (Join-Path $scratch 'data')).FullName
$manaExe = Join-Path $portable 'Mana.exe'
$nodeExe = Join-Path $portable 'node_bin/node.exe'
$backendDir = Join-Path $portable 'node-bot'
$app = $null
$childEnvironment = $null
$smokeFailed = $false

function Stop-TestProcess([System.Diagnostics.Process]$Process) {
    if (!$Process) { return }
    try {
        if (!$Process.HasExited) {
            $Process.Kill($true)
            [void]$Process.WaitForExit(5000)
        }
    } catch {
        Write-Warning "Could not stop temporary process $($Process.Id): $($_.Exception.Message)"
    } finally {
        $Process.Dispose()
    }
}

function Write-BackendDiagnostics {
    if (!(Test-Path -LiteralPath $nodeExe -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $backendDir 'server.js') -PathType Leaf)) { return }
    # The GUI captures its child output internally. On failure only, start the
    # bundled backend itself briefly to surface launch errors in an artifact.
    # This diagnostic process cannot make the smoke pass.
    $probe = $null
    try {
        $diagnosticEnvironment = $childEnvironment.Clone()
        $diagnosticEnvironment['MANA_AUTH_DIR'] = Join-Path $data 'node-bot-data'
        $probe = Start-Process -FilePath $nodeExe -ArgumentList 'server.js' -WorkingDirectory $backendDir `
            -Environment $diagnosticEnvironment -RedirectStandardOutput (Join-Path $logs 'backend.stdout.log') `
            -RedirectStandardError (Join-Path $logs 'backend.stderr.log') -PassThru
        [void]$probe.WaitForExit(8000)
    } catch {
        Add-Content -LiteralPath (Join-Path $logs 'failure.txt') -Value "Backend diagnostic failed: $($_.Exception.Message)"
    } finally {
        Stop-TestProcess $probe
    }
}

try {
    Expand-Archive -LiteralPath $archivePath -DestinationPath $portable
    foreach ($required in @($manaExe, $nodeExe, (Join-Path $backendDir 'server.js'))) {
        if (!(Test-Path -LiteralPath $required -PathType Leaf)) {
            throw "The portable zip is missing $([System.IO.Path]::GetRelativePath($portable, $required))."
        }
    }
    $manaExe = (Resolve-Path -LiteralPath $manaExe).ProviderPath
    $nodeExe = (Resolve-Path -LiteralPath $nodeExe).ProviderPath
    $renderer = Join-Path $portable 'sylphira/sylphira-embed.exe'
    if ((Test-Path -LiteralPath $renderer) -or $env:MANA_SYLPHIRA_BINARY -or $env:MANA_SYLPHIRA_SHA256) {
        $sylphiraLog = Join-Path $logs 'sylphira.log'
        & $nodeExe (Join-Path $PSScriptRoot 'smoke-v2-sylphira.cjs') $renderer > $sylphiraLog 2>&1
        $sylphiraExitCode = $LASTEXITCODE
        Get-Content -LiteralPath $sylphiraLog | Write-Host
        if ($sylphiraExitCode -ne 0) { throw 'Bundled Sylphira failed the protocol smoke test.' }
    }

    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        $port = $listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
    $baseUrl = "http://127.0.0.1:$port"
    @{
        backendBaseUrl = $baseUrl
        localOnly = !$VerifyWhisper.IsPresent
        noCheckIns = $true
        autoCheckUpdates = $false
        firstRunWizardDismissed = $true
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $data 'v2-settings.json') -Encoding utf8NoBOM
    $envFile = Join-Path $data 'mana.env'
    New-Item -ItemType File -Path $envFile | Out-Null
    $childEnvironment = @{
        PORT = "$port"
        MANA_BIND_HOST = '127.0.0.1'
        MANA_USER_DATA_DIR = $data
        MANA_ENV_FILE = $envFile
        MANA_LOCAL_ONLY = '1'
        MANA_ALLOW_REMOTE_AI = '0'
        OPENAI_API_KEY = $null
        OPENAI_BASE_URL = $null
        OPENAI_MODEL = $null
        RETRIEVER_REQUIRED = '0'
        TTS_PROVIDER = 'none'
        WEBVIEW2_USER_DATA_FOLDER = Join-Path $data 'webview'
        # Exercise the app's shipped root discovery and its bundled Node.
        MANA_ROOT_DIR = $null
        MANA_NODE_BIN = $null
        MANA_FORCE_REPO_LAYOUT = $null
        NODE_ENV = $null
        NODE_TEST_CONTEXT = $null
    }
    if ($VerifyWhisper) {
        # The loopback completion fixture uses the same compatible-provider
        # route as desktop chat. Public AI stays disabled and the profile is new.
        $childEnvironment['MANA_LOCAL_ONLY'] = '0'
        $childEnvironment['ADMIN_TOKEN'] = [Guid]::NewGuid().ToString('N')
        $speechRuntime = & (Join-Path $PSScriptRoot 'prepare-v2-windows-whisper.ps1') `
            -Directory (Join-Path $scratch 'speech-runtime')
        foreach ($name in $speechRuntime.Keys) { $childEnvironment[$name] = $speechRuntime[$name] }
        $audioDirectory = (New-Item -ItemType Directory -Path (Join-Path $scratch 'audio-fixtures')).FullName
    }

    $app = Start-Process -FilePath $manaExe -WorkingDirectory $portable -Environment $childEnvironment `
        -RedirectStandardOutput (Join-Path $logs 'mana.stdout.log') -RedirectStandardError (Join-Path $logs 'mana.stderr.log') -PassThru
    Write-Host "Started packaged Mana.exe (PID $($app.Id)); waiting for its backend on port $port."
    $startup = [System.Diagnostics.Stopwatch]::StartNew()
    $backendProcessId = $null
    $origin = 'http://tauri.localhost'
    $lastProbe = 'No backend listener.'
    while ($startup.Elapsed.TotalSeconds -lt $StartupTimeoutSeconds) {
        if ($app.HasExited) { throw "Packaged Mana.exe exited before readiness with code $($app.ExitCode)." }
        $server = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($server) {
            $backend = Get-CimInstance Win32_Process -Filter "ProcessId=$($server.OwningProcess)"
            if (!$backend -or $backend.ParentProcessId -ne $app.Id -or $backend.ExecutablePath -ne $nodeExe) {
                throw "Port $port is not owned by the packaged Node child of Mana.exe."
            }
            try {
                $health = Invoke-WebRequest -Uri "$baseUrl/health" -Headers @{ Origin = $origin } -NoProxy `
                    -ConnectionTimeoutSeconds 2 -OperationTimeoutSeconds 2
                $ready = ($health.Content | ConvertFrom-Json).ok -eq $true
                $allowedOrigin = $health.Headers['Access-Control-Allow-Origin'] | Select-Object -First 1
                if ($ready -and $allowedOrigin -eq $origin) {
                    $backendProcessId = $backend.ProcessId
                    break
                }
                $lastProbe = 'Health response did not confirm readiness and the packaged desktop origin.'
            } catch {
                $lastProbe = $_.Exception.Message
            }
        }
        Start-Sleep -Milliseconds 800
    }
    if (!$backendProcessId) {
        throw "The packaged backend did not become ready within ${StartupTimeoutSeconds}s. $lastProbe"
    }

    $privateRoute = Invoke-WebRequest -Uri "$baseUrl/sessions" -Headers @{ Origin = $origin } -NoProxy `
        -ConnectionTimeoutSeconds 2 -OperationTimeoutSeconds 2 -SkipHttpErrorCheck
    if ($privateRoute.StatusCode -ne 401) { throw 'The packaged backend accepted a chat listing without authentication.' }
    if ($VerifyWhisper) {
        $driver = Join-Path $PSScriptRoot 'smoke-v2-whisper-attachments.cjs'
        $speechCheck = Start-Process -FilePath $nodeExe -ArgumentList ('"{0}"' -f $driver) -WorkingDirectory $scratch `
            -Environment @{
                ADMIN_TOKEN = $childEnvironment['ADMIN_TOKEN']
                MANA_SMOKE_BACKEND_URL = $baseUrl
                MANA_SMOKE_AUDIO_DIR = $audioDirectory
                MANA_FFMPEG_PATH = $childEnvironment['MANA_FFMPEG_PATH']
            } -RedirectStandardOutput (Join-Path $logs 'whisper.stdout.log') `
            -RedirectStandardError (Join-Path $logs 'whisper.stderr.log') -PassThru
        try {
            if (!$speechCheck.WaitForExit(570000)) { throw 'The packaged Whisper attachment smoke timed out.' }
            Get-Content -LiteralPath (Join-Path $logs 'whisper.stdout.log') | Write-Host
            if ($speechCheck.ExitCode -ne 0) {
                Get-Content -LiteralPath (Join-Path $logs 'whisper.stderr.log') | Write-Host
                throw "The packaged Whisper attachment smoke failed with exit code $($speechCheck.ExitCode)."
            }
        } finally {
            Stop-TestProcess $speechCheck
        }
    }
    if ($app.HasExited) { throw "Packaged Mana.exe exited after backend readiness with code $($app.ExitCode)." }
    Write-Host "Portable smoke passed. Mana.exe stayed alive, its bundled Node child (PID $backendProcessId) served /health, and /sessions required authentication."
} catch {
    $smokeFailed = $true
    $_.Exception.Message | Set-Content -LiteralPath (Join-Path $logs 'failure.txt')
    throw
} finally {
    Stop-TestProcess $app
    if ($childEnvironment) {
        # Also handle a Node process orphaned by an early GUI exit. Only
        # processes from this newly extracted payload belong to this smoke.
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.ExecutablePath -eq $nodeExe } |
            ForEach-Object { Stop-TestProcess (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue) }
        if ($smokeFailed) { Write-BackendDiagnostics }
    }
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
}
