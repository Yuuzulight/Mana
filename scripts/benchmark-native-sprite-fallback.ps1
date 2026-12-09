#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$LauncherExe,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$SpriteDirectory = (Join-Path $PSScriptRoot '../windows-native-launcher/assets/avatar')
)

$ErrorActionPreference = 'Stop'
$launcher = (Resolve-Path -LiteralPath $LauncherExe).ProviderPath
$sprites = (Resolve-Path -LiteralPath $SpriteDirectory).ProviderPath
foreach ($name in @('idle.png', 'talking.png')) {
    if (!(Test-Path -LiteralPath (Join-Path $sprites $name) -PathType Leaf)) {
        throw "Missing benchmark sprite $name."
    }
}

$destination = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$report = (New-Item -ItemType Directory -Path (Join-Path $destination ("sprite-" + [Guid]::NewGuid().ToString('N')))).FullName
$fixture = [IO.Directory]::CreateTempSubdirectory('mana-sprite-benchmark-').FullName
try {
    $avatar = (New-Item -ItemType Directory -Path (Join-Path $fixture 'windows-native-launcher/assets/avatar')).FullName
    $hashes = @{}
    foreach ($asset in (Get-ChildItem -LiteralPath $sprites -Filter '*.png' -File | Sort-Object Name)) {
        Copy-Item -LiteralPath $asset.FullName -Destination $avatar
        $hashes[$asset.Name] = (Get-FileHash -LiteralPath (Join-Path $avatar $asset.Name) -Algorithm SHA256).Hash
    }

    # Counterbalance warm caches and changing runner load. Each mode gets
    # its own Mana process and uses the same staged PNGs.
    $number = 0
    $samples = foreach ($renderer in @('png', 'sylphira', 'sylphira', 'png')) {
        $number++
        $stem = "$number-$renderer"
        $samplePath = Join-Path $report "$stem.json"
        $start = [Diagnostics.ProcessStartInfo]::new($launcher)
        $start.UseShellExecute = $false
        $start.WorkingDirectory = $fixture
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        foreach ($argument in @('--benchmark-sprite-fallback', $fixture, $renderer, $samplePath)) {
            $start.ArgumentList.Add($argument)
        }
        $child = [Diagnostics.Process]::Start($start)
        try {
            $stdout = $child.StandardOutput.ReadToEndAsync()
            $stderr = $child.StandardError.ReadToEndAsync()
            if (!$child.WaitForExit(55000)) {
                $child.Kill($true)
                throw "The $renderer sprite sample timed out."
            }
            $stdout.GetAwaiter().GetResult() | Set-Content -LiteralPath (Join-Path $report "$stem.stdout.log")
            $stderr.GetAwaiter().GetResult() | Set-Content -LiteralPath (Join-Path $report "$stem.stderr.log")
            if ($child.ExitCode -ne 0 -or !(Test-Path -LiteralPath $samplePath -PathType Leaf)) {
                throw "The $renderer sprite sample failed. See $report."
            }
        } finally {
            $child.Dispose()
        }

        $sample = Get-Content -LiteralPath $samplePath -Raw | ConvertFrom-Json
        if ($sample.Renderer -ne $renderer -or $sample.Idle.PresentedFrames -ne 0 -or
            $sample.Talking.PresentedFrames -le 0 -or $sample.InputIntervalMs -ne 100 -or $sample.TicksPerPhase -ne 120) {
            throw "The $renderer sample did not measure the requested renderer and phases."
        }
        foreach ($phase in @($sample.Idle, $sample.Talking)) {
            if ($phase.WallSeconds -le 0 -or $phase.MemorySamples -ne 25 -or
                $phase.WorkingSetMedianBytes -le 0 -or $phase.PrivateMedianBytes -le 0) {
                throw "The $renderer sample has incomplete process measurements."
            }
        }
        $sample
    }
    @{
        ExecutableSha256 = (Get-FileHash -LiteralPath $launcher -Algorithm SHA256).Hash
        LogicalProcessors = [Environment]::ProcessorCount
        WindowsVersion = [Environment]::OSVersion.VersionString
        SpriteSha256 = $hashes
        Samples = @($samples)
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $report 'summary.json')
    Write-Host "Sprite benchmark results saved in $report"
} finally {
    Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
