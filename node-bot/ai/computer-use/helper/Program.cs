using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows.Automation;

static class Program
{
    record Entry(AutomationElement Element, int[] Id, string Name, string AutomationId, ControlType Type);
    static readonly Dictionary<string, Entry> refs = new();
    static nint root;
    static int visited;
    static bool depthTruncated;
    static readonly Regex sensitive = new(@"password|passcode|passphrase|one.?time|otp|2fa|cvv|cvc|card.?number|secret|token|credential|recovery.?key|seed.?phrase|master.?key|pin|security.?code|api.?key", RegexOptions.IgnoreCase);
    static bool Protected(AutomationElement e, AutomationElement.AutomationElementInformation info) =>
        e.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true) is not false ||
        sensitive.IsMatch(info.Name + " " + info.AutomationId + " " + info.HelpText);
    static string Short(string s) => s.Length <= 256 ? s : s[..256];

    static bool Focused(AutomationElement.AutomationElementInformation c) =>
        WindowGuard.Test ? c.NativeWindowHandle != 0 && Fixture.Focused == c.NativeWindowHandle : c.HasKeyboardFocus;

    // Request only the visited element. Never prefetch unfiltered descendants or text values.
    static CacheRequest SnapshotCache()
    {
        var cache = new CacheRequest { TreeScope = TreeScope.Element };
        foreach (var property in new[] {
            AutomationElement.ProcessIdProperty, AutomationElement.IsOffscreenProperty,
            AutomationElement.IsPasswordProperty, AutomationElement.NameProperty,
            AutomationElement.AutomationIdProperty, AutomationElement.HelpTextProperty,
            AutomationElement.BoundingRectangleProperty, AutomationElement.ControlTypeProperty,
            AutomationElement.IsEnabledProperty, AutomationElement.NativeWindowHandleProperty,
            AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsValuePatternAvailableProperty
        }) cache.Add(property);
        return cache;
    }
    static readonly CacheRequest snapshotCache = SnapshotCache();

    static void Walk(AutomationElement parent, int pid, List<object> rows, int depth)
    {
        if (visited >= 256) return;
        var walker = TreeWalker.ControlViewWalker;
        if (depth >= 12)
        {
            // A leaf at the boundary is complete. Probe only for an omitted child.
            depthTruncated |= walker.GetFirstChild(parent) != null;
            return;
        }
        for (var e = walker.GetFirstChild(parent, snapshotCache); e != null && visited < 256 && rows.Count < 80;
             e = walker.GetNextSibling(e, snapshotCache))
        {
            visited++;
            var c = e.Cached;
            if (c.ProcessId != pid || c.IsOffscreen ||
                e.GetCachedPropertyValue(AutomationElement.IsPasswordProperty, true) is not false ||
                sensitive.IsMatch(c.Name + " " + c.AutomationId + " " + c.HelpText)) continue;
            var b = c.BoundingRectangle;
            var type = c.ControlType.ProgrammaticName.Split('.').Last();
            if (!b.IsEmpty && type is not ("Pane" or "Group" or "TitleBar" or "MenuBar" or "ScrollBar"))
            {
                string id = Guid.NewGuid().ToString("N");
                refs.Add(id, new(e, e.GetRuntimeId(), c.Name, c.AutomationId, c.ControlType));
                string? value = e.GetCachedPropertyValue(AutomationElement.IsValuePatternAvailableProperty) is true &&
                    !Protected(e, e.Current) && e.TryGetCurrentPattern(ValuePattern.Pattern, out var v)
                    ? Short(((ValuePattern)v).Current.Value) : null;
                rows.Add(new { @ref = id, controlType = type, name = c.Name,
                    automationId = c.AutomationId, value,
                    bounds = new { x = b.X, y = b.Y, width = b.Width, height = b.Height },
                    isEnabled = c.IsEnabled, isOffscreen = c.IsOffscreen, focused = Focused(c) });
            }
            if (type is not ("TitleBar" or "MenuBar" or "ScrollBar")) Walk(e, pid, rows, depth + 1);
        }
    }

    static void Validate(Entry entry)
    {
        var target = WindowGuard.Check(root);
        var e = entry.Element;
        var c = e.Current;
        if (!entry.Id.SequenceEqual(e.GetRuntimeId()) || c.Name != entry.Name ||
            c.AutomationId != entry.AutomationId || c.ControlType != entry.Type ||
            !c.IsEnabled || c.IsOffscreen || c.BoundingRectangle.IsEmpty) throw new Exception();
        for (int i = 0; i < 14 && e != null; i++, e = TreeWalker.ControlViewWalker.GetParent(e))
        {
            var info = e.Current;
            if (info.ProcessId != target.Pid || Protected(e, info)) throw new Exception();
            if (info.NativeWindowHandle == root) { WindowGuard.Check(root); return; }
        }
        throw new Exception();
    }

    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern nint SendMessageTimeout(nint h, int msg, nint w, nint l, int flags, int timeout, out nint result);
    static void Key(Entry entry, string key, bool dry)
    {
        var c = entry.Element.Current;
        nint h = c.NativeWindowHandle;
        if (!Focused(c) || c.ControlType != ControlType.Edit || h == 0 ||
            WindowGuard.GetAncestor(h, 2) != root || WindowGuard.GetWindowThreadProcessId(h, out int pid) == 0 ||
            pid != WindowGuard.Check(root).Pid) throw new Exception();
        void Send(int message, nint w, nint l)
        {
            Validate(entry);
            if (!Focused(entry.Element.Current) || entry.Element.Current.NativeWindowHandle != h ||
                WindowGuard.GetAncestor(h, 2) != root) throw new Exception();
            if (!dry && SendMessageTimeout(h, message, w, l, 2, 500, out _) == 0) throw new Exception();
        }
        if (key == "Ctrl+A") Send(0xb1, 0, -1); // EM_SETSEL
        else
        {
            int vk = key switch { "Enter" => 13, "Escape" => 27, _ => throw new Exception() };
            Send(0x100, vk, 1);
            Send(0x101, vk, unchecked((int)0xc0000001));
        }
    }

    static object Run(string method, JsonElement p)
    {
        var timer = Stopwatch.StartNew();
        var phases = new Dictionary<string, double>();
        void Mark(string label) {
            phases[label] = timer.Elapsed.TotalMilliseconds;
            timer.Restart();
        }
        string Arg(string key) => p.GetProperty(key).GetString() ?? throw new Exception();
        bool dry = p.TryGetProperty("dryRun", out var flag) && flag.GetBoolean();
        if (method == "ping") return new { pid = Environment.ProcessId, fixture = WindowGuard.Test, fixturePid = WindowGuard.Test ? Fixture.Pid : 0 };
        if (WindowGuard.Test && method is ("fixture_depth" or "fixture_ids"))
            return Fixture.Configure(method);
        if (method == "fixture_repaint" && WindowGuard.Test) { Fixture.Repaint(); return Fixture.State(); }
        if (method == "fixture_drift" && WindowGuard.Test) { Fixture.Drift(); return Fixture.State(); }
        if (method == "fixture_state" && WindowGuard.Test) return Fixture.State();
        if (method is "list_windows" or "snapshot" or "focus_window") { refs.Clear(); Pixels.Clear(); }
        if (method == "list_windows") return WindowGuard.List();
        nint h = method == "snapshot" && !p.TryGetProperty("hwnd", out _) ? WindowGuard.Foreground : nint.Parse(Arg("hwnd"));
        if (method == "capture_window") return Pixels.Capture(h, dry);
        if (method == "snapshot")
        {
            root = h;
            var target = WindowGuard.Check(h);
            var rows = new List<object>();
            visited = 0;
            depthTruncated = false;
            Mark("validate");
            Walk(AutomationElement.FromHandle(h), target.Pid, rows, 0);
            Mark("walk");
            WindowGuard.Check(h);
            Mark("finish");
            return new { phases, hwnd = h.ToString(), elements = rows, truncated = depthTruncated || visited >= 256 || rows.Count >= 80 };
        }
        if (method == "focus_window")
        {
            WindowGuard.Check(h, false);
            Mark("validate");
            if (!dry) WindowGuard.Focus(h);
            Mark("dispatch");
        }
        else
        {
            bool point = method is "click_point" or "type_at_point";
            AutomationElement Resolve() => Pixels.Resolve(h, Arg("captureId"), p.GetProperty("x").GetInt32(), p.GetProperty("y").GetInt32());
            Entry entry;
            if (point)
            {
                int x = p.GetProperty("x").GetInt32(), y = p.GetProperty("y").GetInt32();
                string id = Arg("captureId");
                if (Pixels.Hit(h, id, x, y) == h)
                {
                    refs.Clear();
                    Mark("validate");
                    Pixels.Canvas(h, id, x, y, method == "type_at_point" ? Arg("text") : null, dry);
                    Mark("dispatch");
                    return new { ok = true, dryRun = dry, delivery = "client", phases };
                }
                var hit = Resolve();
                var c = hit.Current;
                root = h;
                refs.Clear();
                entry = new(hit, hit.GetRuntimeId(), c.Name, c.AutomationId, c.ControlType);
                if (method == "type_at_point" && c.ControlType != ControlType.Edit) throw new Exception();
            }
            else entry = h == root ? refs[Arg("ref")] : throw new Exception();
            Validate(entry);
            Mark("validate");
            var e = entry.Element;
            Action action;
            if ((method is "type" or "type_at_point") && e.TryGetCurrentPattern(ValuePattern.Pattern, out var v) &&
                v is ValuePattern value && !value.Current.IsReadOnly)
            {
                string text = Arg("text");
                if (text.Length > 4096 || text.Contains('\0')) throw new Exception();
                action = e.Current.NativeWindowHandle != 0 ? NativePatterns.Bind(e, root, text) : () => value.SetValue(text);
            }
            else if (method == "hotkey") action = () => Key(entry, Arg("key"), dry);
            else if (method is "toggle" or "select") action = NativePatterns.Bind(e, root, null, method);
            else if (method == "scroll")
            {
                var scroll = (ScrollPattern)e.GetCurrentPattern(ScrollPattern.Pattern);
                if (!scroll.Current.VerticallyScrollable) throw new Exception();
                var amount = Arg("direction") switch {
                    "up" => ScrollAmount.SmallDecrement, "down" => ScrollAmount.SmallIncrement, _ => throw new Exception()
                };
                action = NativePatterns.Bind(e, root, null, method, amount);
            }
            else if (method is not ("click" or "click_point")) throw new Exception();
            else if (e.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke)) action = e.Current.NativeWindowHandle != 0 ? NativePatterns.Bind(e, root, null) : ((InvokePattern)invoke).Invoke;
            else if (e.TryGetCurrentPattern(TogglePattern.Pattern, out var toggle)) action = ((TogglePattern)toggle).Toggle;
            else if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var select)) action = ((SelectionItemPattern)select).Select;
            else throw new Exception();
            Mark("pattern");
            Validate(entry);
            if (point && !entry.Id.SequenceEqual(Resolve().GetRuntimeId())) throw new Exception();
            if (point || !dry) Pixels.Clear();
            Mark("recheck");
            if (!dry || method == "hotkey") action();
            Mark("dispatch");
            WindowGuard.Check(h);
        }
        Mark("finish");
        return new { ok = true, dryRun = dry, phases };
    }

    static void Main(string[] args)
    {
        Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal;
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        if (args is ["--owned-window"]) { Fixture.Serve(); return; }
        if (Pixels.SetThreadDpiAwarenessContext(-4) == 0) return;
        Fixture.CompareFocus = args is ["--fixture-auto-focus"];
        WindowGuard.Test = Fixture.CompareFocus || args is ["--fixture"];
        if (WindowGuard.Test) { Fixture.Start(); WindowGuard.Allowed = Environment.ProcessPath!; }
        else if (args is ["--allow", var path] && Path.IsPathFullyQualified(path) &&
            path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
            !Regex.IsMatch(path, @"discord|keepass|bitwarden|1password|proton pass|consent\.exe|credential|logonui|winlogon|lockapp|lsass|runas\.exe|smartscreen|securityhealth|secedit|taskmgr", RegexOptions.IgnoreCase))
            WindowGuard.Allowed = Path.GetFullPath(path);
        else return;
        while (Console.ReadLine() is string line)
        {
            int? id = null;
            try
            {
                using var doc = JsonDocument.Parse(line);
                var request = doc.RootElement;
                id = request.GetProperty("id").GetInt32();
                if (request.GetProperty("jsonrpc").GetString() != "2.0") throw new Exception();
                var result = Run(request.GetProperty("method").GetString()!, request.GetProperty("params"));
                Console.WriteLine(JsonSerializer.Serialize(new { jsonrpc = "2.0", id, result }));
            }
            catch
            {
                Pixels.Clear();
                refs.Clear();
                Console.WriteLine(JsonSerializer.Serialize(new { jsonrpc = "2.0", id,
                    error = new { code = -32001, message = "Refused or unavailable target, ref or operation" } }));
            }
        }
        Environment.Exit(0);
    }
}
