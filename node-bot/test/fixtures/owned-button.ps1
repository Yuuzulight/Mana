# Own both handles in this process. Never show or activate the form.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FixtureButton {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  public static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
}
"@
$form = New-Object System.Windows.Forms.Form
$button = New-Object System.Windows.Forms.Button
$button.Text = 'Increment'
$form.Controls.Add($button)
$script:count = 0
$button.Add_Click({ $script:count++ })
$window = $form.Handle
$control = $button.Handle
$id = "owned-$PID-$window-$control"
try {
  [Console]::WriteLine($id)
  while ($null -ne ($line = [Console]::ReadLine())) {
    if ($line -eq 'quit') { break }
    if ($window -ne $form.Handle -or $control -ne $button.Handle -or $form.Visible) { throw 'Window changed' }
    if ($line -eq "press $id Increment") {
      [void][FixtureButton]::SendMessage($window, 0x111, [IntPtr]::Zero, $control)
    } elseif ($line -ne "state $id") { throw 'Unbound request' }
    [Console]::WriteLine((@{
      id=$id; count=$script:count; name=$button.Text; enabled=$button.Enabled; app='OwnedFixture'
    } | ConvertTo-Json -Compress))
  }
} finally { $form.Dispose() }
