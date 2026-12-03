using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Mana.NativeLauncher;

// #646 / #703: what Mana and any parallel coding-hub team pieces are doing
// right now -- each active run/piece with elapsed time, Stop, and (for team
// pieces) Redirect. Borderless, always on top, polls GET /agent/activity
// every second, anchored top-right without taking focus.
internal sealed class AgentActivityPanel : Form
{
    private const int PollIntervalMs = 1000;
    private const int PanelWidth = 360;
    private const int RowHeight = 56;
    private const int MaxVisibleRows = 5;

    private readonly ManaBackendClient backendClient;
    private readonly Func<string, string, string?> promptGuidance;
    private readonly System.Windows.Forms.Timer pollTimer;
    private readonly FlowLayoutPanel rosterPanel = new();
    private readonly Dictionary<string, ActivityRow> rowsByKey = new(StringComparer.Ordinal);
    private readonly List<ActivityRow> orderedRows = new();
    private readonly Font rowFont;

    private bool polling;

    internal sealed class ActivityRow : Panel
    {
        public string RowKey { get; }
        public Label StatusLabel { get; } = new();
        public Button StopButton { get; } = new();
        public Button RedirectButton { get; } = new();
        public FlowLayoutPanel ButtonHost { get; } = new();
        public ManaAgentRun Run { get; set; }
        public bool StopPending { get; set; }

        public ActivityRow(string rowKey, ManaAgentRun run, Font font)
        {
            RowKey = rowKey;
            Run = run;

            Height = RowHeight;
            Width = PanelWidth;
            Margin = new Padding(0, 0, 0, 1);
            Padding = new Padding(8, 6, 6, 6);
            BackColor = DarkTheme.Panel;

            StatusLabel.Dock = DockStyle.Fill;
            StatusLabel.ForeColor = DarkTheme.Text;
            StatusLabel.Font = font;
            StatusLabel.AutoEllipsis = true;
            StatusLabel.AccessibleName = UiLocalization.Get("AgentActivity_RowStatusAccessible");
            StatusLabel.AccessibleRole = AccessibleRole.StatusBar;

            StopButton.Width = 58;
            StopButton.Height = 28;
            StopButton.Margin = new Padding(4, 6, 0, 0);
            StopButton.TabStop = true;
            StopButton.Text = UiLocalization.Get("AgentActivity_Stop");
            DarkTheme.ApplyButton(StopButton);

            RedirectButton.Width = 72;
            RedirectButton.Height = 28;
            RedirectButton.Margin = new Padding(4, 6, 0, 0);
            RedirectButton.TabStop = true;
            RedirectButton.Text = UiLocalization.Get("AgentActivity_Redirect");
            DarkTheme.ApplyButton(RedirectButton);

            ButtonHost.Dock = DockStyle.Right;
            ButtonHost.FlowDirection = FlowDirection.RightToLeft;
            ButtonHost.WrapContents = false;
            ButtonHost.AutoSize = false;
            ButtonHost.BackColor = DarkTheme.Panel;
            ButtonHost.Controls.Add(StopButton);
            ButtonHost.Controls.Add(RedirectButton);

            Controls.Add(StatusLabel);
            Controls.Add(ButtonHost);
        }
    }

    public AgentActivityPanel(
        ManaBackendClient backendClient,
        Func<string, string, string?>? promptGuidance = null)
    {
        this.backendClient = backendClient;
        this.promptGuidance = promptGuidance ?? PromptGuidanceDialog;
        rowFont = DarkTheme.CreateScaledFont("Segoe UI", 8.5F);

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = DarkTheme.Panel;
        DarkTheme.Track(this); // #688: recoloured on a live theme switch
        Width = PanelWidth;
        Height = RowHeight;
        Visible = false;

        rosterPanel.Dock = DockStyle.Fill;
        rosterPanel.FlowDirection = FlowDirection.TopDown;
        rosterPanel.WrapContents = false;
        rosterPanel.AutoScroll = true;
        rosterPanel.BackColor = DarkTheme.Panel;
        rosterPanel.AccessibleName = UiLocalization.Get("AgentActivity_WindowTitle");
        Controls.Add(rosterPanel);

        Text = UiLocalization.Get("AgentActivity_WindowTitle");
        AccessibilityHelpers.ApplyFormAccessibility(this, closeOnEscape: false);

        // Same constructor-time handle as BrowserAutomationPanel -- the
        // timer can tick before the form is ever shown.
        _ = Handle;
        PositionAtTopRight();

        pollTimer = new System.Windows.Forms.Timer { Interval = PollIntervalMs };
        pollTimer.Tick += async (_, _) => await PollAsync();
        pollTimer.Start();
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            const int wsExToolWindow = 0x80;
            const int wsExNoActivate = 0x08000000;
            var cp = base.CreateParams;
            cp.ExStyle |= wsExToolWindow | wsExNoActivate;
            return cp;
        }
    }

    internal int RowCount => orderedRows.Count;

    internal IReadOnlyList<ActivityRow> Rows => orderedRows;

    private void PositionAtTopRight()
    {
        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
        Location = new Point(area.Right - Width - 16, area.Top + 16);
    }

    private static string? PromptGuidanceDialog(string title, string label)
    {
        using var dialog = new TextPromptDialog(title, label, "");
        return dialog.ShowDialog() == DialogResult.OK ? dialog.Value : null;
    }

    private static string RowKeyFor(ManaAgentRun run) =>
        run.IsTeamPiece
            ? $"team:{run.TeamId}:{run.PieceId}"
            : $"run:{run.Id}";

    private async Task PollAsync()
    {
        // A slow backend mustn't pile up a request per tick.
        if (polling)
        {
            return;
        }
        polling = true;
        IReadOnlyList<ManaAgentRun> runs;
        try
        {
            runs = await backendClient.GetAgentActivityAsync();
        }
        catch
        {
            // Ambient and best-effort, like BrowserAutomationPanel.
            runs = Array.Empty<ManaAgentRun>();
        }
        finally
        {
            polling = false;
        }

        if (IsDisposed)
        {
            return;
        }

        ApplyRuns(runs);
    }

    internal void ApplyRuns(IReadOnlyList<ManaAgentRun> runs)
    {
        if (IsDisposed)
        {
            return;
        }

        if (runs.Count == 0)
        {
            foreach (var existing in orderedRows)
            {
                rosterPanel.Controls.Remove(existing);
                existing.Dispose();
            }
            rowsByKey.Clear();
            orderedRows.Clear();
            Visible = false;
            return;
        }

        var nextKeys = new HashSet<string>(StringComparer.Ordinal);
        var nextOrdered = new List<ActivityRow>(runs.Count);
        var rowWidth = runs.Count > MaxVisibleRows
            ? PanelWidth - SystemInformation.VerticalScrollBarWidth
            : PanelWidth;

        rosterPanel.SuspendLayout();
        try
        {
            foreach (var run in runs)
            {
                var key = RowKeyFor(run);
                if (!nextKeys.Add(key))
                {
                    continue;
                }

                if (!rowsByKey.TryGetValue(key, out var row))
                {
                    row = new ActivityRow(key, run, rowFont);
                    row.StopButton.Click += async (_, _) => await StopRowAsync(row);
                    row.RedirectButton.Click += async (_, _) => await RedirectRowAsync(row);
                    rowsByKey[key] = row;
                    rosterPanel.Controls.Add(row);
                }
                else
                {
                    row.Run = run;
                }

                UpdateRowControls(row, run, rowWidth);
                nextOrdered.Add(row);
            }

            foreach (var staleKey in rowsByKey.Keys.Where(k => !nextKeys.Contains(k)).ToList())
            {
                var stale = rowsByKey[staleKey];
                rowsByKey.Remove(staleKey);
                rosterPanel.Controls.Remove(stale);
                stale.Dispose();
            }

            orderedRows.Clear();
            orderedRows.AddRange(nextOrdered);
            for (var i = 0; i < orderedRows.Count; i++)
            {
                rosterPanel.Controls.SetChildIndex(orderedRows[i], i);
            }
        }
        finally
        {
            rosterPanel.ResumeLayout();
        }

        var visibleRows = Math.Min(MaxVisibleRows, orderedRows.Count);
        Height = Math.Max(RowHeight, visibleRows * (RowHeight + 1));
        PositionAtTopRight();
        Visible = true;
    }

    private static void UpdateRowControls(ActivityRow row, ManaAgentRun run, int rowWidth)
    {
        row.Width = rowWidth;
        row.BackColor = DarkTheme.Panel;
        row.ButtonHost.BackColor = DarkTheme.Panel;
        row.StatusLabel.ForeColor = DarkTheme.Text;
        row.StatusLabel.Text = Describe(run);

        var displayLabel = run.IsTeamPiece
            ? (string.IsNullOrWhiteSpace(run.Title) ? run.PieceId! : run.Title!)
            : run.Id;

        row.StopButton.Text = UiLocalization.Get("AgentActivity_Stop");
        row.StopButton.AccessibleName = run.IsTeamPiece
            ? UiLocalization.Format("AgentActivity_StopPieceAccessibleFormat", displayLabel)
            : UiLocalization.Get("AgentActivity_StopAccessible");
        row.StopButton.Enabled = !run.Stopping && !row.StopPending;

        row.RedirectButton.Visible = run.IsTeamPiece;
        row.RedirectButton.Text = UiLocalization.Get("AgentActivity_Redirect");
        row.RedirectButton.AccessibleName =
            UiLocalization.Format("AgentActivity_RedirectPieceAccessibleFormat", displayLabel);
        row.RedirectButton.Enabled = run.IsTeamPiece && !run.Stopping && !row.StopPending;

        row.ButtonHost.Width = run.IsTeamPiece ? 142 : 66;
    }

    internal async Task TriggerStopAsync(int index)
    {
        if (index < 0 || index >= orderedRows.Count)
        {
            return;
        }
        await StopRowAsync(orderedRows[index]);
    }

    internal async Task TriggerRedirectAsync(int index)
    {
        if (index < 0 || index >= orderedRows.Count)
        {
            return;
        }
        await RedirectRowAsync(orderedRows[index]);
    }

    private async Task StopRowAsync(ActivityRow row)
    {
        var run = row.Run;
        row.StopPending = true;
        row.StopButton.Enabled = false;
        row.RedirectButton.Enabled = false;
        try
        {
            if (run.IsTeamPiece)
            {
                await backendClient.StopTeamPieceAsync(run.TeamId!, run.PieceId!);
            }
            else if (!string.IsNullOrWhiteSpace(run.Id))
            {
                await backendClient.StopAgentRunAsync(run.Id);
            }
        }
        catch
        {
            row.StopPending = false;
            if (!IsDisposed && !row.IsDisposed)
            {
                row.StopButton.Enabled = !row.Run.Stopping;
                row.RedirectButton.Enabled = row.Run.IsTeamPiece && !row.Run.Stopping;
            }
        }
    }

    private async Task RedirectRowAsync(ActivityRow row)
    {
        var run = row.Run;
        if (!run.IsTeamPiece)
        {
            return;
        }

        var pieceLabel = string.IsNullOrWhiteSpace(run.Title) ? run.PieceId! : run.Title!;
        var guidance = promptGuidance(
            UiLocalization.Get("AgentActivity_RedirectTitle"),
            UiLocalization.Format("AgentActivity_RedirectPromptFormat", pieceLabel));
        if (string.IsNullOrWhiteSpace(guidance))
        {
            return;
        }

        row.RedirectButton.Enabled = false;
        try
        {
            await backendClient.RedirectTeamPieceAsync(run.TeamId!, run.PieceId!, guidance.Trim());
        }
        catch
        {
            // Ambient panel: keep best-effort behavior on network errors.
        }
        finally
        {
            if (!IsDisposed && !row.IsDisposed)
            {
                row.RedirectButton.Enabled = row.Run.IsTeamPiece && !row.Run.Stopping && !row.StopPending;
            }
        }
    }

    internal static string Describe(ManaAgentRun run)
    {
        if (run.IsTeamPiece)
        {
            var label = string.IsNullOrWhiteSpace(run.Title) ? run.PieceId! : run.Title!;
            var agent = string.IsNullOrWhiteSpace(run.AgentId) ? "" : $" [{run.AgentId}]";
            var state = run.Stopping
                ? UiLocalization.Get("AgentActivity_Stopping")
                : !string.IsNullOrWhiteSpace(run.Status)
                    ? run.Status!
                    : run.Tool is not null
                        ? $"Running {run.Tool}"
                        : "Working";
            var detail = run.Tool is not null
                ? $"{state} ({FormatElapsed(run.ToolElapsedMs ?? run.ElapsedMs)})"
                : $"{state} · {FormatElapsed(run.ElapsedMs)}";
            return $"{label}{agent}{Environment.NewLine}{detail}";
        }

        var now = run.Stopping
            ? UiLocalization.Get("AgentActivity_Stopping")
            : run.Tool is not null
                ? $"Running {run.Tool} ({FormatElapsed(run.ToolElapsedMs ?? 0)})"
                : $"Thinking (last: {run.LastTool})";
        var calls = run.ToolCount == 1 ? "1 tool call" : $"{run.ToolCount} tool calls";
        return $"{now}{Environment.NewLine}{FormatElapsed(run.ElapsedMs)} so far, {calls}";
    }

    private static string FormatElapsed(long ms) =>
        ms < 60_000 ? $"{ms / 1000}s" : $"{ms / 60_000}m {ms / 1000 % 60:00}s";

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            pollTimer.Dispose();
            rowFont.Dispose();
            foreach (var row in orderedRows)
            {
                row.Dispose();
            }
            orderedRows.Clear();
            rowsByKey.Clear();
        }
        base.Dispose(disposing);
    }
}
