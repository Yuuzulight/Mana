#Requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Directory)

$ErrorActionPreference = 'Stop'
$Directory = (New-Item -ItemType Directory -Path $Directory -Force).FullName

function Get-VerifiedAsset([string]$Url, [string]$Name, [string]$Sha256) {
    $asset = Join-Path $Directory $Name
    Write-Host "Fetching pinned Windows smoke dependency $Name."
    Invoke-WebRequest -Uri $Url -OutFile $asset -ConnectionTimeoutSeconds 15 `
        -OperationTimeoutSeconds 120 -MaximumRetryCount 2 -RetryIntervalSec 3
    if ((Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash -ne $Sha256) {
        throw "SHA-256 mismatch for $Name."
    }
    return $asset
}

# Same Whisper.cpp CPU build as Mana's Windows setup catalog. FFmpeg is from
# the Gyan Windows builds linked by ffmpeg.org. Pin the model's HF revision too.
$whisperZip = Get-VerifiedAsset `
    'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip' `
    'whisper-bin-x64.zip' 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'
$ffmpegZip = Get-VerifiedAsset `
    'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip' `
    'ffmpeg-9.1-essentials_build.zip' 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
$model = Get-VerifiedAsset `
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en.bin' `
    'ggml-tiny.en.bin' '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f'

$whisperDirectory = Join-Path $Directory 'whisper'
$ffmpegDirectory = Join-Path $Directory 'ffmpeg'
Expand-Archive -LiteralPath $whisperZip -DestinationPath $whisperDirectory
Expand-Archive -LiteralPath $ffmpegZip -DestinationPath $ffmpegDirectory
$whisper = @(Get-ChildItem -LiteralPath $whisperDirectory -Filter 'whisper-cli.exe' -Recurse -File)
$ffmpeg = @(Get-ChildItem -LiteralPath $ffmpegDirectory -Filter 'ffmpeg.exe' -Recurse -File)
if ($whisper.Count -ne 1 -or $ffmpeg.Count -ne 1) { throw 'Unexpected layout in the pinned smoke archives.' }
$ffprobe = Join-Path $ffmpeg[0].DirectoryName 'ffprobe.exe'
if (!(Test-Path -LiteralPath $ffprobe -PathType Leaf)) { throw 'The pinned FFmpeg archive is missing ffprobe.exe.' }

@{
    WHISPER_BIN = $whisper[0].FullName
    WHISPER_MODEL = $model
    WHISPER_LANGUAGE = 'en'
    MANA_FFMPEG_PATH = $ffmpeg[0].FullName
    MANA_FFPROBE_PATH = $ffprobe
}
