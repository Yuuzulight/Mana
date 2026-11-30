// #1333: OS GUI automation driver.
// Reads foreground window info + UI Automation accessibility tree on Windows
// (or forwards over visionCaptureBridge when connected with ?desktop=1), and
// executes cursor moves, clicks, key presses, typing, scrolls, and drags with
// live Esc / human-input interruption checks.
const { execFile } = require("node:child_process");

const READ_SCREEN_PS = String.raw`
$ErrorActionPreference = 'Stop'
$payload = if ($env:MANA_GUI_PAYLOAD) { $env:MANA_GUI_PAYLOAD | ConvertFrom-Json } else { [pscustomobject]@{} }
$maxElements = if ($payload.maxElements) { [int]$payload.maxElements } else { 80 }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ManaWinScreen {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, out int TokenInformation, int TokenInformationLength, out int ReturnLength);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);
}
"@
$hwnd = [ManaWinScreen]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][ManaWinScreen]::GetWindowText($hwnd, $sb, $sb.Capacity)
$title = $sb.ToString()
$pidOut = 0
[void][ManaWinScreen]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
$appName = ""
$isElevated = $false
try {
  $proc = Get-Process -Id $pidOut -ErrorAction Stop
  $appName = if ($proc.MainModule) { [System.IO.Path]::GetFileName($proc.MainModule.FileName) } else { "$($proc.ProcessName).exe" }
  $tok = [IntPtr]::Zero
  if ([ManaWinScreen]::OpenProcessToken($proc.Handle, 0x0008, [ref]$tok)) {
    $elev = 0; $ret = 0
    if ([ManaWinScreen]::GetTokenInformation($tok, 20, [ref]$elev, 4, [ref]$ret)) { $isElevated = ($elev -ne 0) }
    [void][ManaWinScreen]::CloseHandle($tok)
  }
} catch {
  if (-not $appName -and $pidOut -gt 0) {
    try { $appName = "$((Get-Process -Id $pidOut).ProcessName).exe" } catch {}
  }
}
$elements = @()
$hasPasswordFocus = $false
try {
  $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($focused -and $focused.Current.IsPassword) { $hasPasswordFocus = $true }
  $root = if ($hwnd -ne [IntPtr]::Zero) { [System.Windows.Automation.AutomationElement]::FromHandle($hwnd) } else { $null }
  if ($root) {
    $cond = New-Object System.Windows.Automation.OrCondition(
      (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsControlElementProperty, $true)),
      (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty, $true))
    )
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    $idx = 0
    for ($i = 0; $i -lt $all.Count -and $elements.Count -lt $maxElements; $i++) {
      $el = $all.Item($i)
      $cur = $el.Current
      $rect = $cur.BoundingRectangle
      if ($rect.IsEmpty -or $rect.Width -le 1 -or $rect.Height -le 1) { continue }
      $ctrlType = $cur.ControlType.ProgrammaticName -replace '^ControlType\.', ''
      if ($ctrlType -in @('Pane', 'Custom', 'Group', 'Image', 'Separator') -and [string]::IsNullOrWhiteSpace($cur.Name)) { continue }
      $idx++
      $elements += [ordered]@{
        ref = "u$idx"
        role = $ctrlType
        name = ([string]$cur.Name).Trim()
        automationId = ([string]$cur.AutomationId).Trim()
        isPassword = [bool]$cur.IsPassword
        enabled = [bool]$cur.IsEnabled
        bounds = [ordered]@{
          x = [int][Math]::Round($rect.X)
          y = [int][Math]::Round($rect.Y)
          width = [int][Math]::Round($rect.Width)
          height = [int][Math]::Round($rect.Height)
        }
      }
    }
  }
} catch {}
[ordered]@{
  app = $appName
  title = $title
  pid = $pidOut
  isElevated = $isElevated
  isSecureDesktop = ($hwnd -eq [IntPtr]::Zero -and $title -eq '')
  hasPasswordFocus = $hasPasswordFocus
  elements = $elements
} | ConvertTo-Json -Depth 5 -Compress
`;

const ACT_PS = String.raw`
$ErrorActionPreference = 'Stop'
$payload = $env:MANA_GUI_PAYLOAD | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ManaWinInput {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char ch);
}
"@
function Get-LastInputTick {
  $lii = New-Object ManaWinInput+LASTINPUTINFO
  $lii.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($lii)
  [void][ManaWinInput]::GetLastInputInfo([ref]$lii)
  return [uint32]$lii.dwTime
}
function Test-UserInterrupt([uint32]$baselineTick, [int]$expectedX, [int]$expectedY) {
  if (([ManaWinInput]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0) { return 'escape_key' }
  $pt = New-Object ManaWinInput+POINT
  [void][ManaWinInput]::GetCursorPos([ref]$pt)
  if ($expectedX -ge 0 -and ([Math]::Abs($pt.X - $expectedX) -gt 6 -or [Math]::Abs($pt.Y - $expectedY) -gt 6)) {
    return 'user_input'
  }
  $nowTick = Get-LastInputTick
  if ($baselineTick -gt 0 -and $nowTick -gt $baselineTick) { return 'user_input' }
  return $null
}
function Move-Visible([int]$tx, [int]$ty, [int]$steps) {
  $cur = New-Object ManaWinInput+POINT
  [void][ManaWinInput]::GetCursorPos([ref]$cur)
  $sx = $cur.X; $sy = $cur.Y
  if ($steps -lt 2) { $steps = 2 }
  for ($i = 1; $i -le $steps; $i++) {
    $nx = [int][Math]::Round($sx + (($tx - $sx) * ($i / [double]$steps)))
    $ny = [int][Math]::Round($sy + (($ty - $sy) * ($i / [double]$steps)))
    $tickBefore = Get-LastInputTick
    [void][ManaWinInput]::SetCursorPos($nx, $ny)
    Start-Sleep -Milliseconds 12
    if (([ManaWinInput]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0) {
      return 'escape_key'
    }
    $after = New-Object ManaWinInput+POINT
    [void][ManaWinInput]::GetCursorPos([ref]$after)
    if ([Math]::Abs($after.X - $nx) -gt 12 -or [Math]::Abs($after.Y - $ny) -gt 12) {
      return 'user_input'
    }
  }
  return $null
}
function Escape-SendKeys([string]$raw) {
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $raw.ToCharArray()) {
    if ($ch -in @('+', '^', '%', '~', '(', ')', '[', ']', '{', '}')) {
      [void]$sb.Append('{').Append($ch).Append('}')
    } elseif ($ch -eq [char]13) {
      continue
    } elseif ($ch -eq [char]10) {
      [void]$sb.Append('{ENTER}')
    } else {
      [void]$sb.Append($ch)
    }
  }
  return $sb.ToString()
}
function Map-SendKey([string]$key) {
  $parts = $key.Split('+') | ForEach-Object { $_.Trim().ToLowerInvariant() }
  $base = $parts[-1]
  $mods = if ($parts.Length -gt 1) { $parts[0..($parts.Length - 2)] } else { @() }
  $prefix = ''
  foreach ($m in $mods) {
    if ($m -in @('ctrl', 'control')) { $prefix += '^' }
    elseif ($m -eq 'alt') { $prefix += '%' }
    elseif ($m -eq 'shift') { $prefix += '+' }
  }
  $map = @{
    'enter'='{ENTER}'; 'return'='{ENTER}'; 'tab'='{TAB}'; 'esc'='{ESC}'; 'escape'='{ESC}';
    'backspace'='{BACKSPACE}'; 'delete'='{DELETE}'; 'del'='{DELETE}'; 'space'=' ';
    'up'='{UP}'; 'down'='{DOWN}'; 'left'='{LEFT}'; 'right'='{RIGHT}';
    'home'='{HOME}'; 'end'='{END}'; 'pageup'='{PGUP}'; 'pagedown'='{PGDN}';
    'f1'='{F1}'; 'f2'='{F2}'; 'f3'='{F3}'; 'f4'='{F4}'; 'f5'='{F5}';
  }
  $keyToken = if ($map.ContainsKey($base)) { $map[$base] } else { Escape-SendKeys $base }
  return "$prefix$keyToken"
}
# SendKeys has no Windows key, so combos with one are pressed as raw virtual
# keys. Names match WIN_KEY_NAMES in desktop-control-guard.js.
$WinKeyNames = @('win', 'windows', 'lwin', 'rwin', 'meta', 'super', 'cmd')
function Test-WinCombo([string]$key) {
  foreach ($p in $key.Split('+')) { if ($WinKeyNames -contains $p.Trim().ToLowerInvariant()) { return $true } }
  return $false
}
function Send-VkCombo([string]$key) {
  $named = @{
    'ctrl'=0x11; 'control'=0x11; 'alt'=0x12; 'shift'=0x10;
    'enter'=0x0D; 'return'=0x0D; 'tab'=0x09; 'esc'=0x1B; 'escape'=0x1B; 'space'=0x20;
    'backspace'=0x08; 'delete'=0x2E; 'del'=0x2E; 'up'=0x26; 'down'=0x28; 'left'=0x25; 'right'=0x27;
    'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pagedown'=0x22; 'printscreen'=0x2C; 'prtsc'=0x2C
  }
  # Resolve every key first so a bad name can't leave the Windows key held down.
  $vks = @()
  foreach ($raw in $key.Split('+')) {
    $p = $raw.Trim().ToLowerInvariant()
    if (-not $p) { continue }
    if ($WinKeyNames -contains $p) { $vks += 0x5B }
    elseif ($named.ContainsKey($p)) { $vks += $named[$p] }
    elseif ($p -match '^f([1-9]|1[0-2])$') { $vks += (0x6F + [int]$Matches[1]) }
    elseif ($p.Length -eq 1) {
      $scan = [ManaWinInput]::VkKeyScan([char]$p)
      if ($scan -eq -1) { throw "Unknown key '$p'" }
      $vks += ($scan -band 0xFF)
    }
    else { throw "Unknown key '$p'" }
  }
  try {
    foreach ($vk in $vks) { [ManaWinInput]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero) }
    Start-Sleep -Milliseconds 30
  } finally {
    for ($i = $vks.Count - 1; $i -ge 0; $i--) { [ManaWinInput]::keybd_event([byte]$vks[$i], 0, 2, [UIntPtr]::Zero) }
  }
}

$act = [string]$payload.action
$ptOut = New-Object ManaWinInput+POINT
[void][ManaWinInput]::GetCursorPos([ref]$ptOut)
$cursorResult = @{ x = $ptOut.X; y = $ptOut.Y }
$interrupted = $null

if ($act -eq 'move' -or $act -eq 'click' -or $act -eq 'scroll') {
  if ($null -ne $payload.x -and $null -ne $payload.y) {
    $interrupted = Move-Visible ([int]$payload.x) ([int]$payload.y) 8
    $cursorResult = @{ x = [int]$payload.x; y = [int]$payload.y }
  }
  if (-not $interrupted -and $act -eq 'click') {
    $isRight = ([string]$payload.button -eq 'right')
    $down = if ($isRight) { 0x0008 } else { 0x0002 }
    $up = if ($isRight) { 0x0010 } else { 0x0004 }
    $count = if ($payload.double -eq $true -and -not $isRight) { 2 } else { 1 }
    for ($c = 0; $c -lt $count; $c++) {
      [ManaWinInput]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 15
      [ManaWinInput]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      if ($c -eq 0 -and $count -gt 1) { Start-Sleep -Milliseconds 40 }
    }
  } elseif (-not $interrupted -and $act -eq 'scroll') {
    $dy = [int]$payload.dy
    if ($dy -ne 0) {
      [ManaWinInput]::mouse_event(0x0800, 0, 0, $dy, [UIntPtr]::Zero)
    }
  }
} elseif ($act -eq 'drag') {
  $interrupted = Move-Visible ([int]$payload.fromX) ([int]$payload.fromY) 6
  if (-not $interrupted) {
    [ManaWinInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 25
    $interrupted = Move-Visible ([int]$payload.toX) ([int]$payload.toY) 10
    [ManaWinInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    $cursorResult = @{ x = [int]$payload.toX; y = [int]$payload.toY }
  }
} elseif ($act -eq 'type') {
  if (([ManaWinInput]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0) {
    $interrupted = 'escape_key'
  } else {
    $seq = Escape-SendKeys ([string]$payload.text)
    if ($seq) { [System.Windows.Forms.SendKeys]::SendWait($seq) }
    if ($payload.submit -eq $true) { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
  }
} elseif ($act -eq 'key') {
  if (([ManaWinInput]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0) {
    $interrupted = 'escape_key'
  } else {
    if (Test-WinCombo ([string]$payload.key)) {
      Send-VkCombo ([string]$payload.key)
    } else {
      $mapped = Map-SendKey ([string]$payload.key)
      [System.Windows.Forms.SendKeys]::SendWait($mapped)
    }
  }
}

if ($interrupted) {
  @{ status = 'paused'; interrupted = $true; reason = $interrupted; cursor = $cursorResult } | ConvertTo-Json -Compress
} else {
  @{ status = 'ok'; interrupted = $false; cursor = $cursorResult } | ConvertTo-Json -Compress
}
`;

function createDesktopControlDriver({
  bridge = null,
  platform = process.platform,
  execFileFn = execFile,
  timeoutMs = 8000,
} = {}) {
  function isAvailable() {
    return Boolean(bridge?.hasDesktop?.() || platform === "win32");
  }

  function runPowerShell(script, payload, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(new Error(signal.reason?.message || "Desktop action aborted"));
      }
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const child = execFileFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          env: { ...process.env, MANA_GUI_PAYLOAD: JSON.stringify(payload || {}) },
        },
        (error, stdout, stderr) => {
          signal?.removeEventListener?.("abort", onAbort);
          if (error) {
            const msg = String(stderr || error.message || "").trim();
            return reject(new Error(msg || "Windows GUI automation helper failed"));
          }
          const raw = String(stdout || "").trim();
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch {
            reject(new Error(`Invalid JSON from GUI helper: ${raw.slice(0, 160)}`));
          }
        },
      );
      const onAbort = () => {
        try {
          child?.kill?.();
        } catch {}
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  async function readScreen({ maxElements = 80, signal } = {}) {
    if (bridge?.hasDesktop?.()) {
      return bridge.requestDesktop("gui_read_screen", { maxElements });
    }
    if (platform !== "win32") {
      throw new Error("Desktop GUI automation requires Windows or a connected desktop client");
    }
    return runPowerShell(READ_SCREEN_PS, { maxElements }, { signal });
  }

  async function runAction(action, params = {}, { signal } = {}) {
    if (bridge?.hasDesktop?.()) {
      return bridge.requestDesktop(`gui_${action}`, params);
    }
    if (platform !== "win32") {
      throw new Error("Desktop GUI automation requires Windows or a connected desktop client");
    }
    return runPowerShell(ACT_PS, { action, ...params }, { signal });
  }

  return {
    isAvailable,
    readScreen,
    moveCursor: (opts) => runAction("move", opts, opts),
    click: (opts) => runAction("click", opts, opts),
    typeText: (opts) => runAction("type", opts, opts),
    pressKey: (opts) => runAction("key", opts, opts),
    scroll: (opts) => runAction("scroll", opts, opts),
    drag: (opts) => runAction("drag", opts, opts),
  };
}

module.exports = {
  createDesktopControlDriver,
};
