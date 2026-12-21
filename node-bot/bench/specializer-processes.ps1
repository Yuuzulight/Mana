# Process-name snapshots only. No command interpreter input, telemetry cache or GPU queries.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine('READY')
while ([Console]::ReadLine() -eq 'sample') {
    $processes = [Diagnostics.Process]::GetProcesses()
    try {
        $names = foreach ($item in $processes) { $item.ProcessName + '.exe' }
        [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $names))
    } finally {
        foreach ($item in $processes) { $item.Dispose() }
    }
}
