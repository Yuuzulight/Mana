# Windows x64, Node 20+. Exercise real staging with tiny fixture installers.
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ("mana-stage-" + [guid]::NewGuid())
$desktop = Join-Path $root 'mana-desktop'
$release = Join-Path $desktop 'src-tauri\target\x86_64-pc-windows-msvc\release'
$out = Join-Path $root 'out'
function Invoke-WebRequest { throw 'Test requires local x64 Node 20+' }
function Compress-Archive($Path, $DestinationPath, $CompressionLevel) {
    Set-Content -LiteralPath $DestinationPath -Value 'portable fixture'
}
try {
    New-Item -ItemType Directory -Force -Path "$root\scripts", "$desktop\node_modules", "$root\node-bot\node_modules", "$root\plugins", "$release\bundle\nsis", "$release\bundle\msi", $out | Out-Null
    Copy-Item "$PSScriptRoot\build-v2-release.ps1" "$root\scripts"
    Set-Content "$release\mana-desktop.exe" 'fixture'
    Set-Content "$release\bundle\nsis\Mana_1.9.0_x64-setup.exe" 'old'
    Set-Content "$out\Mana-1.9.0-portable-windows-x64.zip" 'old'
    $preserved = @{}
    foreach ($file in 'keep.txt', 'Mana_backup.exe') {
        Set-Content "$out\$file" "unrelated $file"
        $preserved[$file] = (Get-FileHash "$out\$file").Hash
    }
    foreach ($version in '2.0.0', '2.0.0-rc.2') {
        @{ version = $version } | ConvertTo-Json | Set-Content "$desktop\package.json"
        $exe = "Mana_${version}_x64-setup.exe"
        $expected = @($exe, "$exe.sig", "Mana-$version-win-x64-portable.zip")
        Set-Content "$release\bundle\nsis\$exe" $version
        Set-Content "$release\bundle\nsis\$exe.sig" "sig $version"
        if ($version -eq '2.0.0') {
            $msi = 'Mana_2.0.0_x64_en-US.msi'
            Set-Content "$release\bundle\msi\$msi" 'stable'
            Set-Content "$release\bundle\msi\$msi.sig" 'stable signature'
            $expected += @($msi, "$msi.sig")
        }
        & "$root\scripts\build-v2-release.ps1" -SkipTauriBuild -OutDir $out
        $files = @(Get-ChildItem $out -File -Name)
        if (Compare-Object ($expected + @($preserved.Keys) + 'SHA256SUMS.txt') $files) { throw "Unexpected output $files" }
        foreach ($file in $preserved.Keys) {
            if ((Get-FileHash "$out\$file").Hash -ne $preserved[$file]) { throw "Changed $file during $version" }
        }
        # Exact manifest equality also excludes every preserved file.
        $lines = foreach ($name in $expected) {
            $hash = (Get-FileHash "$out\$name" -Algorithm SHA256).Hash.ToLowerInvariant()
            "$hash  $name"
        }
        if (Compare-Object $lines (Get-Content "$out\SHA256SUMS.txt")) { throw "Incorrect hashes for $version" }
        Write-Host "PASS $version ($($lines.Count) artifacts)"
    }
} finally {
    if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
