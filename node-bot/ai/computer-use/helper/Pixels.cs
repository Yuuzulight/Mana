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

    record Frame(WindowGuard.Target Target, int x, int y, int width, int height, uint dpi);
    static Frame? frame;
    static string? token;
    internal static void Clear() { frame = null; token = null; }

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
        frame = f;
        token = Guid.NewGuid().ToString("N");
        return new { hwnd = h.ToString(), bounds, f.dpi, captureId = token, png = Convert.ToBase64String(stream.ToArray()) };
    }

    internal static AutomationElement Resolve(nint h, string id, int x, int y)
    {
        var f = frame ?? throw new Exception();
        if (token != id || f != Measure(h) || x < 0 || y < 0 || x >= f.width || y >= f.height)
            throw new Exception();
        var child = ChildWindowFromPointEx(h, new Point(x,y), 1);
        if (child == 0 || child == h || WindowGuard.GetAncestor(child, 2) != h ||
            WindowGuard.GetWindowThreadProcessId(child, out int pid) == 0 || pid != f.Target.Pid)
            throw new Exception();
        var element = AutomationElement.FromHandle(child);
        var c = element.Current;
        if (c.NativeWindowHandle != child || !c.BoundingRectangle.Contains(f.x+x, f.y+y))
            throw new Exception();
        return element;
    }
}
