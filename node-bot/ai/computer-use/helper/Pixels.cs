using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;

static class Pixels
{
    [DllImport("user32")] static extern bool GetClientRect(nint h, out Rectangle rect);
    [DllImport("user32")] static extern bool ClientToScreen(nint h, ref Point p);
    [DllImport("user32")] static extern uint GetDpiForWindow(nint h);
    [DllImport("user32")] static extern bool PrintWindow(nint h, nint dc, uint flags);
    [DllImport("user32")] static extern nint ChildWindowFromPointEx(nint h, Point p, uint flags);
    [DllImport("user32")] internal static extern nint SetThreadDpiAwarenessContext(nint context);

    [DllImport("user32")] static extern nint GetWindow(nint h, int command);
    [DllImport("user32")] static extern bool IsWindowEnabled(nint h);
    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern nint SendMessageTimeout(nint h, int msg, nint w, nint l, int flags, int timeout, out nint result);
    [StructLayout(LayoutKind.Sequential)]
    struct ThreadInfo
    {
        public int size, flags;
        public nint active, focus, capture, menu, move, caret;
        public Rectangle caretRect;
    }
    [DllImport("user32")] static extern bool GetGUIThreadInfo(int thread, ref ThreadInfo info);

    record Frame(WindowGuard.Target Target, int x, int y, int width, int height, uint dpi);
    static Frame? frame;
    static string? token;
    static long captured;
    static byte[]? content;
    internal static void Clear() { frame = null; token = null; content = null; }

    static Frame Measure(nint h)
    {
        var target = WindowGuard.Check(h);
        Point origin = default;
        uint dpi = GetDpiForWindow(h);
        if (dpi == 0 || !ClientToScreen(h, ref origin) || !GetClientRect(h, out var r) ||
            r.X != 0 || r.Y != 0 || r.Width <= 0 || r.Height <= 0 ||
            (long)r.Width * r.Height > 8388608) throw new Exception();
        return new(target, origin.X, origin.Y, r.Width, r.Height, dpi);
    }

    internal static object Capture(nint h, bool dry)
    {
        Clear();
        var f = Measure(h);
        var bounds = new { f.x, f.y, f.width, f.height };
        if (dry) return new { dryRun = true, bounds, f.dpi };
        var png = Render(h, f);
        frame = f;
        captured = Environment.TickCount64;
        token = Guid.NewGuid().ToString("N");
        content = png;
        return new { hwnd = h.ToString(), bounds, f.dpi, captureId = token, png = Convert.ToBase64String(png) };
    }

    static byte[] Render(nint h, Frame f)
    {
        using var bitmap = new Bitmap(f.width, f.height, PixelFormat.Format24bppRgb);
        using (var graphics = Graphics.FromImage(bitmap))
        {
            var dc = graphics.GetHdc();
            try { if (!PrintWindow(h, dc, 1)) throw new Exception(); } // PW_CLIENTONLY
            finally { graphics.ReleaseHdc(dc); }
        }
        using var stream = new MemoryStream();
        bitmap.Save(stream, ImageFormat.Png);
        if (stream.Length > 8388608 || Measure(h) != f) throw new Exception();
        return stream.ToArray();
    }

    internal static nint Hit(nint h, string id, int x, int y)
    {
        var f = frame ?? throw new Exception();
        if (Environment.TickCount64 - captured > 10000 || token != id || f != Measure(h) || x < 0 || y < 0 || x >= f.width || y >= f.height)
            throw new Exception();
        var child = ChildWindowFromPointEx(h, new Point(x,y), 1);
        if (child == 0 || !IsWindowEnabled(h) || !IsWindowEnabled(child) || WindowGuard.GetAncestor(child, 2) != h ||
            WindowGuard.GetWindowThreadProcessId(child, out int pid) == 0 || pid != f.Target.Pid)
            throw new Exception();
        return child;
    }

    // Only bare top-level clients. Never redirect failed child/UIA operations here.
    internal static void Canvas(nint h, string id, int x, int y, string? text, bool dry)
    {
        if (x > short.MaxValue || y > short.MaxValue || text is { Length: 0 or > 256 } ||
            (text != null && Array.Exists(text.ToCharArray(), c => char.IsControl(c) || char.IsSurrogate(c))))
            throw new Exception();
        // Geometry alone cannot detect a changed painted target.
        if (GetWindow(h, 5) != 0 || !Render(h, frame!).AsSpan().SequenceEqual(content))
            throw new Exception();
        var deadline = Environment.TickCount64 + 3000;
        void Deliver(int message, int w, int l)
        {
            var info = new ThreadInfo { size = Marshal.SizeOf<ThreadInfo>() };
            if (Hit(h, id, x, y) != h || GetWindow(h, 5) != 0 ||
                !GetGUIThreadInfo(frame!.Target.Thread, ref info) || info.active != h ||
                info.focus != h || info.menu != 0 || info.move != 0 ||
                (info.capture != 0 && info.capture != h)) throw new Exception();
            int remaining = (int)(deadline - Environment.TickCount64);
            if (remaining <= 0 || (!dry && SendMessageTimeout(h, message, w, l, 0x23,
                Math.Min(remaining, 250), out _) == 0)) throw new Exception();
        }
        int location = x | (y << 16);
        Deliver(0x201, 1, location); // WM_LBUTTONDOWN
        Deliver(0x202, 0, location); // WM_LBUTTONUP
        if (!dry && text != null)
            foreach (char c in text) Deliver(0x102, c, 1); // WM_CHAR
        WindowGuard.Check(h);
        Clear();
    }

    internal static AutomationElement Resolve(nint h, string id, int x, int y)
    {
        var child = Hit(h, id, x, y);
        if (child == h) throw new Exception();
        var f = frame!;
        var element = AutomationElement.FromHandle(child);
        var c = element.Current;
        if (c.NativeWindowHandle != child || !c.BoundingRectangle.Contains(f.x+x, f.y+y))
            throw new Exception();
        return element;
    }
}
