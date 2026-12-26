using System;
using System.Diagnostics;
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

    public static void Serve()
    {
        string desktop = Guid.NewGuid().ToString("N");
        nint handle = CreateDesktop(desktop, 0, 0, 0, 0x1ff, 0);
        if (handle == 0 || !SetThreadDesktop(handle))
            throw new Exception("Cannot initialize isolated UI thread");
        Application.ThreadException += (_, _) => Environment.Exit(2);
        var form = new Form { Text = "Mana fixture", Width = 420 };
        var other = new Form { Text = "Mana alternate", Left = 500, StartPosition = FormStartPosition.Manual };
        other.Controls.Add(new TextBox());
        int clicks = 0, enters = 0, escapes = 0;
        var edit = new TextBox { Name = "input", AccessibleName = "Input", Width = 260 };
        edit.KeyDown += (_, e) => {
            if (e.KeyCode == Keys.Enter) enters++;
            if (e.KeyCode == Keys.Escape) escapes++;
            e.SuppressKeyPress = true;
        };
        var button = new Button { Name = "count", Text = "Count", Top = 45 };
        button.Click += (_, _) => clicks++;
        form.Controls.AddRange(new Control[] { edit, button,
            new TextBox { Top = 90, UseSystemPasswordChar = true, Text = "hidden-canary" },
            new TextBox { Top = 125, Name = "secret", Text = "private-canary" } });

        void ActivateForm(Form target)
        {
            target.WindowState = FormWindowState.Normal;
            target.Activate();
            target.Controls[0].Focus();
        }
        string Handle(string command)
        {
            if (command == "main") ActivateForm(form);
            else if (command == "alternate") ActivateForm(other);
            else if (command != "state") throw new Exception();
            return JsonSerializer.Serialize(new {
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
