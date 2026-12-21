param([Parameter(Mandatory)][string]$RunId, [Parameter(Mandatory)][string]$OutputName,
      [ValidateSet('fixture','bad','probe')][string]$Mode='fixture', [string]$Authorization='', [long]$Until=0)
$ErrorActionPreference='Stop'
if ($RunId -cnotmatch '\A[a-f0-9]{48}\z' -or $OutputName -cnotmatch '\Aout-[a-z0-9-]{1,40}\z') { throw 'Invalid request' }
$homeDir=[Environment]::GetFolderPath('UserProfile')
$root=Join-Path $homeDir '.mana\probe-witness-v1'
foreach ($dir in @((Join-Path $homeDir '.mana'),$root)) {
    [IO.Directory]::CreateDirectory($dir) | Out-Null
    if ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Link' }
}
$claim=Join-Path $root $RunId
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$script=Join-Path $PSScriptRoot 'specializer-witness.cjs'
function Pin($file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }
$intent="$RunId|$OutputName|$Mode|$Until|$(Pin $PSCommandPath)|$(Pin $script)|$(Pin $node)"
$expected=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($intent))).Replace('-','').ToLowerInvariant()
$now=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
if ($Mode -eq 'probe' -and ($Authorization -cne $expected -or $Until -le $now -or $Until -gt $now+240000)) { throw "Independent authorization required for $intent" }
# Directory creation via CreateDirectoryW is the one atomic admission operation.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WitnessJob {
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] public static extern bool CreateDirectoryW(string path, IntPtr security);
 [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr sa, string name);
 [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr j,int kind,byte[] info,int size);
 [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr j,IntPtr process);
 [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr j,int kind,[Out] byte[] info,int size,IntPtr n);
 [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
 public static IntPtr Start() {
   if(IntPtr.Size!=8) throw new Exception();
   var job=CreateJobObject(IntPtr.Zero,null);
   byte[] info=new byte[144]; info[17]=32; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
   if(!SetInformationJobObject(job,9,info,info.Length)) throw new Exception();
   return job;
 }
 public static long[] Members(IntPtr j) {
   byte[] b=new byte[1032];
   if(!QueryInformationJobObject(j,3,b,b.Length,IntPtr.Zero)) throw new Exception();
   int n=BitConverter.ToInt32(b,4);
   long[] result=new long[n];
   Buffer.BlockCopy(b,8,result,0,n*8); return result;
 }
}
"@
if (![WitnessJob]::CreateDirectoryW($claim,[IntPtr]::Zero)) { throw 'RUN_SPENT' }
$acl=New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
[IO.Directory]::SetAccessControl($claim,$acl)
$job=[WitnessJob]::Start()
$seen=[Collections.Generic.HashSet[long]]::new()
$p=New-Object Diagnostics.Process
$p.StartInfo.FileName=$node
$p.StartInfo.Arguments="--no-global-search-paths --no-addons ""$script"" ""$claim"" $OutputName $Mode"
$p.StartInfo.UseShellExecute=$false
$p.StartInfo.RedirectStandardInput=$true
$p.StartInfo.CreateNoWindow=$true
foreach ($key in @($p.StartInfo.EnvironmentVariables.Keys)) {
    if ($key -match '^(NODE_|MANA_)') { $p.StartInfo.EnvironmentVariables.Remove($key) }
}
$grant=Join-Path $claim 'grant.json'
try {
    if (!$p.Start() -or ![WitnessJob]::AssignProcessToJobObject($job,$p.Handle)) { throw 'Job denied' }
    [IO.File]::WriteAllText((Join-Path $claim 'admission.txt'),"$intent|$PID|$($p.Id)")
    $p.StandardInput.WriteLine($expected)
    $p.StandardInput.Close()
    $clock=[Diagnostics.Stopwatch]::StartNew()
    do {
        foreach ($member in [WitnessJob]::Members($job)) { [void]$seen.Add($member) }
        if ($clock.ElapsedMilliseconds -gt 190000) { throw 'Timeout' }
    } until ($p.WaitForExit(40))
    if (Test-Path -LiteralPath $grant) {
        $g=Get-Content -Raw -LiteralPath $grant | ConvertFrom-Json
        if ($g.release -ne $false -or $g.stop -ne $true) { throw 'Grant still open' }
    }
    if ([WitnessJob]::Members($job).Length -ne 0) { throw 'Descendants remain' }
    $receipt=Join-Path $claim 'receipt.json'
    $r=Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json
    if ($r.intent -cne $expected -or !$seen.Contains($r.helper) -or !$seen.Contains($r.broker) -or !$seen.Contains($r.guard) -or !$seen.Contains($r.probe) -or (Test-Path -LiteralPath $r.scratch)) { throw 'Tree or scratch mismatch' }
    $audit=Join-Path $claim 'audit.json'
    [IO.File]::WriteAllText($audit,(@{intent=$intent;receipt=(Pin $receipt);members=@($seen);active=0;exit=$p.ExitCode} | ConvertTo-Json -Compress))
    Write-Output "WITNESS_PIN $(Pin $audit)"
    exit $p.ExitCode
} finally {
    if (Test-Path -LiteralPath $grant) {
        # If the inner controller crashed, remove admission before tearing down its private job.
        try {
            $last=Get-Content -Raw -LiteralPath $grant | ConvertFrom-Json
            if ($last.stop -ne $true -or $last.release -ne $false) { [IO.File]::Move($grant,"$grant.revoked") }
        } finally { [void][WitnessJob]::CloseHandle($job) }
    } else { [void][WitnessJob]::CloseHandle($job) }
    $p.Dispose()
}
