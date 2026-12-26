using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// Dedicated non-input desktop. Never call SwitchDesktop or fall back to Default.
static class Fixture
{
    [DllImport("user32", CharSet = CharSet.Unicode)]
    static extern nint CreateDesktop(string name, nint device, nint mode, int flags, int access, nint security);
    [DllImport("user32")] static extern bool SetThreadDesktop(nint desktop);
    static Form form = null!, other = null!;
    static TextBox edit = null!;
    static int clicks, enters, escapes;
    public static nint Window => form.Handle;
    public static nint Active => WindowGuard.GetAncestor(Focused, 2);
    [DllImport("user32")] static extern nint GetFocus();
    public static nint Focused => (nint)form.Invoke(GetFocus)!;
    public static void Drift() => Activate((nint)form.Invoke(() => other.Handle)!);
    public static object State() => form.Invoke(() => new {
        clicks, enters, escapes, text = edit.Text, selected = edit.SelectedText,
        active = Active.ToString(), focused = edit.Focused
    })!;
    public static void Activate(nint h) => form.Invoke(() => {
        if (h != Window && h != other.Handle) throw new Exception();
        var target = h == Window ? form : other;
        target.WindowState = FormWindowState.Normal;
        target.Activate();
        target.Controls[0].Focus();
    });
    public static void Start()
    {
        var desktop = CreateDesktop("Mana-" + Guid.NewGuid(), 0, 0, 0, 0x1ff, 0);
        if (desktop == 0 || !SetThreadDesktop(desktop)) throw new Exception("Desktop isolation unavailable");
        using var ready = new ManualResetEventSlim();
        var thread = new Thread(() => {
            if (!SetThreadDesktop(desktop)) throw new Exception("UI desktop unavailable");
            Application.ThreadException += (_, args) => { Console.Error.WriteLine(args.Exception); Environment.Exit(2); };
            form = new Form { Text = "Mana fixture", Width = 420 };
            other = new Form { Text = "Mana alternate", Left = 500, StartPosition = FormStartPosition.Manual };
            other.Controls.Add(new TextBox());
            edit = new TextBox { Name = "input", AccessibleName = "Input", Width = 260 };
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
            form.Shown += (_, _) => { other.Show(); Activate(Window); ready.Set(); };
            Application.Run(form);
        }) { IsBackground = true };
        thread.Start();
        if (!ready.Wait(5000)) throw new Exception("Fixture unavailable");
    }
}
