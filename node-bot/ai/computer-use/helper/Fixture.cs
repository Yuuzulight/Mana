using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Windows.Forms;

// A child process owns a new non-input desktop. Never switch or fall back to Default.
static class Fixture
{
    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern nint CreateDesktop(string name, nint device, nint mode, int flags, int access, nint security);
    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern nint OpenDesktop(string name, int flags, bool inherit, int access);
    [DllImport("user32")] static extern bool SetThreadDesktop(nint desktop);
    [DllImport("user32")] static extern nint GetFocus();
    public static bool CompareFocus;
    static Process child = null!;
    static nint main, alternate;
    public static nint[] Handles => new[] { main, alternate };
    public static int Pid => child.Id;
    public static bool Owns(nint h, int pid) =>
        pid == Pid && !child.HasExited && (h == main || h == alternate);
    static JsonElement Receive() => JsonSerializer.Deserialize<JsonElement>(
        child.StandardOutput.ReadLine() ?? throw new Exception("Fixture exited"));
    static JsonElement Request(string command)
    {
        child.StandardInput.WriteLine(command);
        return Receive();
    }
    public static JsonElement State() => Request("state");
    public static nint Active => nint.Parse(State().GetProperty("active").GetString()!);
    public static nint Focused => nint.Parse(State().GetProperty("focus").GetString()!);
    public static JsonElement Configure(string command) => Request(command);
    public static void Repaint() => Request("repaint");
    public static void Drift() => Activate(alternate);
    public static void Activate(nint h)
    {
        if (!Owns(h, Pid)) throw new Exception();
        Request(h == main ? "main" : "alternate");
    }
    public static void Start()
    {
        child = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, "--owned-window") {
            UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true,
            CreateNoWindow = true
        })!;
        var hello = Receive();
        if (hello.GetProperty("pid").GetInt32() != Pid) throw new Exception();
        string name = hello.GetProperty("desktop").GetString()!;
        if (!Guid.TryParseExact(name, "N", out _)) throw new Exception();
        nint desktop = OpenDesktop(name, 0, false, 0x1ff);
        if (desktop == 0 || !SetThreadDesktop(desktop)) throw new Exception("Desktop isolation unavailable");
        main = nint.Parse(hello.GetProperty("main").GetString()!);
        alternate = nint.Parse(hello.GetProperty("alternate").GetString()!);
        if (main == 0 || alternate == 0 || main == alternate) throw new Exception();
    }

    // No child controls or UIA providers for either painted region.
    sealed class Canvas : Form
    {
        readonly Rectangle counter = new(12, 12, 140, 36), field = new(12, 60, 240, 36);
        Point? down;
        bool editing;
        public int Count;
        public string Typed = "";
        public int Messages;
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.FillRectangle(Brushes.LightBlue, counter);
            e.Graphics.FillRectangle(Brushes.White, field);
            e.Graphics.DrawString("Count " + Count, Font, Brushes.Black, counter);
            e.Graphics.DrawString(Typed, Font, Brushes.Black, field);
        }
        protected override void WndProc(ref Message m)
        {
            if (m.Msg is 0x201 or 0x202)
            {
                Messages++;
                var pt = new Point((int)m.LParam);
                if (m.Msg == 0x201) down = pt;
                else
                {
                    editing = down == pt && field.Contains(pt);
                    if (down == pt && counter.Contains(pt)) Count++;
                    down = null;
                    Invalidate();
                }
                return;
            }
            if (m.Msg == 0x102)
            {
                Messages++;
                if (editing) Typed += (char)m.WParam;
                Invalidate();
                return;
            }
            base.WndProc(ref m);
        }
    }

    public static void Serve()
    {
        string desktop = Guid.NewGuid().ToString("N");
        nint handle = CreateDesktop(desktop, 0, 0, 0, 0x1ff, 0);
        if (handle == 0 || !SetThreadDesktop(handle))
            throw new Exception("Cannot initialize isolated UI thread");
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.ThreadException += (_, _) => Environment.Exit(2);
        var form = new Form { Text = "Mana fixture", Width = 420 };
        var other = new Canvas { FormBorderStyle = FormBorderStyle.None, Text = "Mana alternate", Left = 500, StartPosition = FormStartPosition.Manual };

        int clicks = 0, enters = 0, escapes = 0;
        var edit = new TextBox { Name = "input", AccessibleName = "Input", Width = 260 };
        edit.KeyDown += (_, e) => {
            if (e.KeyCode == Keys.Enter) enters++;
            if (e.KeyCode == Keys.Escape) escapes++;
            e.SuppressKeyPress = true;
        };
        var button = new Button { Name = "count", Text = "Count", Top = 45 };
        button.Click += (_, _) => clicks++;
        var check = new CheckBox { Name = "check", Text = "Enable", Left = 110, Top = 45 };
        var list = new ListBox { Name = "items", Left = 190, Top = 90, Height = 90 };
        for (int i = 0; i < 32; i++) list.Items.Add("Row " + i);
        form.Controls.AddRange(new Control[] { edit, button, check, list,
            new TextBox { Top = 90, UseSystemPasswordChar = true, Text = "hidden-canary" },
            new TextBox { Top = 125, Name = "secret", Text = "private-canary" } });

        int firstClicks = 0, secondClicks = 0;
        void AddIdentifiers()
        {
            string prefix = new string('x', 256);
            var first = new Button { Name = prefix + "A", AccessibleName = new string('y', 256) + "A", Top = 190 };
            var second = new Button { Name = prefix + "B", AccessibleName = new string('y', 256) + "B", Top = 190, Left = 100 };
            first.Click += (_, _) => firstClicks++;
            second.Click += (_, _) => secondClicks++;
            form.Controls.AddRange(new Control[] { first, second });
        }
        void AddDepth()
        {
            Control parent = form;
            for (int level = 1; level <= 12; level++)
            {
                var panel = new Panel { AccessibleName = "Level " + level, Width = 150, Height = 40,
                    Top = level == 1 ? 190 : 0 };
                parent.Controls.Add(panel);
                parent = panel;
            }
            parent.Controls.Add(new Button { Name = "beyondDepth", Text = "Deep" });
        }

        void ActivateForm(Form target)
        {
            target.WindowState = FormWindowState.Normal;
            target.Activate();
            if (target == form) edit.Focus();
            else target.Focus();
        }
        string Handle(string command)
        {
            if (command == "main") ActivateForm(form);
            else if (command == "alternate") ActivateForm(other);
            else if (command == "fixture_ids") AddIdentifiers();
            else if (command == "fixture_depth") AddDepth();
            else if (command == "repaint") other.BackColor = Color.Tan;
            else if (command != "state") throw new Exception();
            var canvas = other.PointToScreen(Point.Empty);
            var origin = form.PointToScreen(System.Drawing.Point.Empty);
            int width = form.ClientSize.Width, height = form.ClientSize.Height;
            return JsonSerializer.Serialize(new {
                canvasClicks = other.Count, canvasText = other.Typed, messages = other.Messages,
                canvasBounds = new { x = canvas.X, y = canvas.Y, width = other.ClientSize.Width, height = other.ClientSize.Height },
                canvasDpi = other.DeviceDpi,
                firstClicks, secondClicks,
                canvasChildren = other.Controls.Count,
                width, height, bounds = new { x = origin.X, y = origin.Y, width, height }, dpi = form.DeviceDpi,
                enabled = check.Checked, index = list.SelectedIndex, top = list.TopIndex,
                clicks, enters, escapes, text = edit.Text, selected = edit.SelectedText,
                active = WindowGuard.GetAncestor(GetFocus(), 2).ToString(), focus = GetFocus().ToString(),
                focused = edit.Focused
            });
        }
        form.Shown += (_, _) => {
            other.Show();
            ActivateForm(form);
            Console.WriteLine(JsonSerializer.Serialize(new {
                pid = Environment.ProcessId, desktop, main = form.Handle.ToString(), alternate = other.Handle.ToString()
            }));
            // Keep the UI thread pumping even when the controller is waiting on UIA.
            new Thread(() => {
                while (Console.ReadLine() is string line)
                    Console.WriteLine((string)form.Invoke(() => Handle(line))!);
                Environment.Exit(0); // controller pipe EOF, including abrupt cancellation
            }) { IsBackground = true }.Start();
        };
        Application.Run(form);
    }
}
