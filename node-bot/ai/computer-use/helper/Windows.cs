using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

static class WindowGuard
{
    delegate bool Visitor(nint h, nint data);
    [DllImport("user32")] static extern bool EnumWindows(Visitor visit, nint data);
    [DllImport("user32")] static extern bool IsWindowVisible(nint h);
    [DllImport("user32")] static extern nint GetForegroundWindow();
    [DllImport("user32")] static extern bool SetForegroundWindow(nint h);
    [DllImport("user32")] static extern bool IsIconic(nint h);
    [DllImport("user32")] static extern bool ShowWindowAsync(nint h, int command);
    [DllImport("user32")] internal static extern nint GetAncestor(nint h, int flag);
    [DllImport("user32")] internal static extern int GetWindowThreadProcessId(nint h, out int pid);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(nint h, StringBuilder s, int size);
    [DllImport("user32")] static extern bool GetWindowRect(nint h, out System.Drawing.Rectangle rect);
    [DllImport("advapi32")] static extern bool OpenProcessToken(nint process, int access, out SafeAccessTokenHandle token);
    [DllImport("advapi32")] static extern bool GetTokenInformation(SafeAccessTokenHandle token, int info, out int value, int size, out int length);
    internal static bool Test;
    internal static string Allowed = "";
    internal static nint Foreground => Test ? Fixture.Active : GetForegroundWindow();
    internal record Target(nint Handle, int Pid, int Thread, long Start, string Title);
    static readonly Dictionary<nint, Target> listed = new();
    static readonly Regex blocked = new(@"discord|incognito|inprivate|private browsing|windows security|user account control|enter your credentials|administrator approval|bitlocker|windows hello|sign in to windows|security warning|password|passphrase|one.time|secret|credential", RegexOptions.IgnoreCase);

    static Target Inspect(nint h)
    {
        var thread = GetWindowThreadProcessId(h, out int pid);
        if (thread == 0 || !IsWindowVisible(h) || GetAncestor(h, 2) != h || (Test && !Fixture.Owns(h, pid)))
            throw new Exception();
        using var process = Process.GetProcessById(pid);
        if (!Test && !string.Equals(process.ProcessName, Path.GetFileNameWithoutExtension(Allowed), StringComparison.OrdinalIgnoreCase))
            throw new Exception();
        if (!string.Equals(process.MainModule?.FileName, Allowed, StringComparison.OrdinalIgnoreCase))
            throw new Exception();
        if (!Test)
        {
            if (!OpenProcessToken(process.Handle, 8, out var token)) throw new Exception();
            using (token)
                if (!GetTokenInformation(token, 20, out int elevated, 4, out _) || elevated != 0)
                    throw new Exception();
        }
        var title = new StringBuilder(1024);
        if (GetWindowText(h, title, title.Capacity) >= 1023 || blocked.IsMatch(title.ToString()))
            throw new Exception();
        return new(h, pid, thread, process.StartTime.Ticks, title.ToString());
    }

    internal static Target Check(nint h, bool foreground = true)
    {
        if (!listed.TryGetValue(h, out var target) || Inspect(h) != target ||
            (foreground && (Foreground != h || IsIconic(h)))) throw new Exception();
        return target;
    }

    internal static object List()
    {
        listed.Clear();
        var rows = new List<object>();
        bool AddWindow(nint h, nint unused) {
            try
            {
                var t = Inspect(h);
                if (!GetWindowRect(h, out var r)) return true;
                listed.Add(h, t);
                rows.Add(new { hwnd = h.ToString(), pid = t.Pid, title = t.Title,
                    processName = Path.GetFileName(Allowed),
                    bounds = new { x = r.X, y = r.Y, width = r.Width - r.X, height = r.Height - r.Y } });
            }
            catch { /* Unavailable and disallowed windows are omitted. */ }
            return true;
        }
        if (Test) foreach (var h in Fixture.Handles) AddWindow(h, 0);
        else if (!EnumWindows(AddWindow, 0)) throw new Exception();
        return rows;
    }

    internal static void Focus(nint h)
    {
        Check(h, false);
        if (Test) Fixture.Activate(h);
        else
        {
            if (IsIconic(h)) ShowWindowAsync(h, 9);
            Check(h, false);
            if (!SetForegroundWindow(h)) throw new Exception();
        }
        Check(h);
    }
}
