using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Windows.Forms;
using System.Windows.Forms.Automation;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

// #1334: verifies WCAG AA contrast across all 6 theme presets, Windows
// TextScaleFactor scaling, screen reader live announcements, and
// accessible names / tab stops across every window and chat-rail panel.
[Collection("DarkTheme palette")]
public class AccessibilityPassTests
{
    private static ManaBackendClient OfflineClient() =>
        new(new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)));

    [Theory]
    [InlineData("violet")]
    [InlineData("neutral")]
    [InlineData("light")]
    [InlineData("highContrast")]
    [InlineData("mana")]
    [InlineData("manaNight")]
    public void ThemePreset_PassesWcagAaContrastOnPrimarySurfaces(string presetId)
    {
        DarkTheme.ApplyPreset(presetId, null);

        // Primary body text on Background, Panel, Panel2, and both chat bubbles >= 4.5:1
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Text, DarkTheme.Background) >= 4.5, $"{presetId}: Text on Background");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Text, DarkTheme.Panel) >= 4.5, $"{presetId}: Text on Panel");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Text, DarkTheme.Panel2) >= 4.5, $"{presetId}: Text on Panel2");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Text, DarkTheme.UserBubble) >= 4.5, $"{presetId}: Text on UserBubble");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Text, DarkTheme.ManaBubble) >= 4.5, $"{presetId}: Text on ManaBubble");

        // Muted text on Background, Panel, and Panel2 >= 4.5:1
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Muted, DarkTheme.Background) >= 4.5, $"{presetId}: Muted on Background");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Muted, DarkTheme.Panel) >= 4.5, $"{presetId}: Muted on Panel");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Muted, DarkTheme.Panel2) >= 4.5, $"{presetId}: Muted on Panel2");

        // Accent on Panel, OnAccent on Accent, and semantic colors (CodeText, Green, Warn) on Panel >= 4.5:1
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Accent, DarkTheme.Panel) >= 4.5, $"{presetId}: Accent on Panel");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.OnAccent, DarkTheme.Accent) >= 4.5, $"{presetId}: OnAccent on Accent");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.CodeText, DarkTheme.Panel) >= 4.5, $"{presetId}: CodeText on Panel");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.CodeText, DarkTheme.Panel2) >= 4.5, $"{presetId}: CodeText on Panel2");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Green, DarkTheme.Panel) >= 4.5, $"{presetId}: Green on Panel");
        Assert.True(DarkTheme.ContrastRatio(DarkTheme.Warn, DarkTheme.Panel) >= 4.5, $"{presetId}: Warn on Panel");
    }

    [Fact]
    public void TextScaleFactor_ClampsRangeAndScalesFormFonts()
    {
        try
        {
            DarkTheme.SetTextScaleFactorForTesting(0.5f);
            Assert.Equal(1.0f, DarkTheme.TextScaleFactor);
            Assert.Equal(10f, DarkTheme.ScaledFontSize(10f));

            DarkTheme.SetTextScaleFactorForTesting(3.5f);
            Assert.Equal(2.25f, DarkTheme.TextScaleFactor);
            Assert.Equal(22.5f, DarkTheme.ScaledFontSize(10f));

            DarkTheme.SetTextScaleFactorForTesting(1.5f);
            Assert.Equal(1.5f, DarkTheme.TextScaleFactor);
            Assert.Equal(15f, DarkTheme.ScaledFontSize(10f));

            using var scaledFont = DarkTheme.CreateScaledFont("Segoe UI", 10f, FontStyle.Bold);
            Assert.Equal(15f, scaledFont.SizeInPoints, precision: 2);
            Assert.Equal(FontStyle.Bold, scaledFont.Style);

            ToolPanelHostTests.RunSta(() =>
            {
                DarkTheme.ApplyPreset("mana", null);
                using var form = new Form();
                var basePt = form.Font.SizeInPoints;
                DarkTheme.ApplyForm(form);
                Assert.True(form.Font.SizeInPoints > basePt, $"Expected scaled font > {basePt}, got {form.Font.SizeInPoints}");
            });
        }
        finally
        {
            DarkTheme.SetTextScaleFactorForTesting(null);
        }
    }

    [Fact]
    public void ScreenReaderAnnouncer_SuppressesConsecutiveDuplicatesAndAllowsDistinctMessages()
    {
        ScreenReaderAnnouncer.ResetForTesting();
        var heard = new List<(string Text, AutomationNotificationKind Kind)>();
        void Handler(string text, AutomationNotificationKind kind) => heard.Add((text, kind));
        ScreenReaderAnnouncer.Announced += Handler;
        try
        {
            ScreenReaderAnnouncer.Announce(null, "Mana: Listening", AutomationNotificationKind.ActionCompleted);
            ScreenReaderAnnouncer.Announce(null, "Mana: Listening", AutomationNotificationKind.ActionCompleted);
            ScreenReaderAnnouncer.Announce(null, "Mana: Thinking", AutomationNotificationKind.ActionCompleted);
            ScreenReaderAnnouncer.Announce(null, "Mana: Listening", AutomationNotificationKind.ActionCompleted);
            ScreenReaderAnnouncer.Announce(null, "   ", AutomationNotificationKind.ActionCompleted);

            Assert.Equal(
                new[]
                {
                    ("Mana: Listening", AutomationNotificationKind.ActionCompleted),
                    ("Mana: Thinking", AutomationNotificationKind.ActionCompleted),
                    ("Mana: Listening", AutomationNotificationKind.ActionCompleted),
                },
                heard);
        }
        finally
        {
            ScreenReaderAnnouncer.Announced -= Handler;
            ScreenReaderAnnouncer.ResetForTesting();
        }
    }

    [Fact]
    public void ChatView_AnnouncesCompletedManaRepliesWithoutStreamingSpam()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            ScreenReaderAnnouncer.ResetForTesting();
            var heard = new List<(string Text, AutomationNotificationKind Kind)>();
            void Handler(string text, AutomationNotificationKind kind) => heard.Add((text, kind));
            ScreenReaderAnnouncer.Announced += Handler;
            try
            {
                DarkTheme.ApplyPreset("violet", null);
                using var view = new ChatView { Dock = DockStyle.None, Size = new Size(640, 480) };
                view.CreateControl();

                view.AppendUserMessage("hello");
                view.AppendReplySentence("First sentence.");
                view.AppendReplySentence("Second sentence.");
                // Streaming sentences alone must not announce yet.
                Assert.Empty(heard);

                // Completing the reply announces once.
                view.ReportReply("First sentence. Second sentence.");
                view.ReplyFinished();
                Assert.Single(heard);
                Assert.Equal(AutomationNotificationKind.ItemAdded, heard[0].Kind);
                Assert.Contains("First sentence. Second sentence.", heard[0].Text);

                // AppendManaMessage announces once immediately.
                view.AppendManaMessage("Build finished.");
                Assert.Equal(2, heard.Count);
                Assert.Contains("Build finished.", heard[1].Text);
            }
            finally
            {
                ScreenReaderAnnouncer.Announced -= Handler;
                ScreenReaderAnnouncer.ResetForTesting();
            }
        });
    }

    [Fact]
    public void AllWindowsAndPanels_HaveAccessibleNamesAndTabStopsOnInteractiveControls()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            DarkTheme.ApplyPreset("violet", null);
            var client = OfflineClient();

            var windows = new Func<Form>[]
            {
                () => new ApiKeyRevealDialog("user@example.com", "mana-key-123"),
                () => new MobileTokenRevealDialog("Pixel", "tok-123"),
                () => new CreateAccountDialog(),
                () => new ExportChatDialog(),
                () => new HookRuleDialog(),
                () => new InstallPluginDialog(),
                () => new McpServerDialog(),
                () => new PresetDialog("New Preset"),
                () => new ProjectDialog(client),
                () => new SkillEditorDialog("New Skill", isNew: true),
                () => new TextPromptDialog("Set Goal", "Goal:", "Ship #1334"),
                () => new ArtifactViewerForm(),
                () => new CompareModeForm(client),
                () => new DoctorPanelForm(client),
                () => new FirstRunWizardForm(Environment.CurrentDirectory, client),
                () => new MemoryGraphForm(client),
                () => new ProposalsForm(client),
                () => new ResearchForm(client, () => null),
                () => new SelfWorkForm(client),
                () => new SessionMemoryForm("s1", null),
                () => new SnapshotsForm(client),
                () => new StartupOverlayForm("Starting Mana", "Please wait", new[] { ("core", "Backend") }),
                () => new TaskTranscriptForm(client, new ManaBackgroundTask { Id = "t1", Title = "Task" }, () => false),
                () => new TrainingLinesForm(client),
                () => new VTubeStudioForm(client),
                () => new QuickEntryForm(_ => System.Threading.Tasks.Task.FromResult(true)),
                () => new MiniMessageBoxForm(_ => System.Threading.Tasks.Task.CompletedTask, () => null),
                () => new AgentActivityPanel(client),
                () => new BrowserAutomationPanel(client),
                () => new SettingsDialog(new SettingsPanel(client, new BackendLogBuffer())),
            };

            foreach (var factory in windows)
            {
                using var form = factory();
                Assert.False(string.IsNullOrWhiteSpace(form.AccessibleName), $"{form.GetType().Name} missing form AccessibleName");
                AssertInteractiveControlsAccessible(form, form.GetType().Name);
            }

            using var artifactsStore = new ArtifactViewerForm();
            var panels = new Func<Control>[]
            {
                () => new ArtifactsPanel(artifactsStore, () => null),
                () => new BackgroundTasksPanel(client),
                () => new BrowserTool(client),
                () => new DocsPanel(Environment.CurrentDirectory),
                () => new MyShellPanel(Environment.CurrentDirectory, null),
                () => new ReaderView(client, () => { }),
                () => new TerminalTool(client, Environment.CurrentDirectory),
                () => new WaitingPanel((_, _) => System.Threading.Tasks.Task.FromResult<string?>(null), _ => { }, () => { }),
            };

            foreach (var factory in panels)
            {
                using var panel = factory();
                AssertInteractiveControlsAccessible(panel, panel.GetType().Name);
            }
        });
    }

    private static void AssertInteractiveControlsAccessible(Control root, string ownerName)
    {
        foreach (var control in GetAllDescendants(root))
        {
            if (control is ButtonBase or TextBoxBase or ComboBox or NumericUpDown or TrackBar or ListView or ListBox or TreeView or LinkLabel)
            {
                Assert.False(string.IsNullOrWhiteSpace(control.AccessibleName),
                    $"{ownerName}: {control.GetType().Name} ('{control.Text}') is missing AccessibleName");
                if (control is not RadioButton)
                {
                    Assert.True(control.TabStop,
                        $"{ownerName}: {control.GetType().Name} ('{control.AccessibleName}') has TabStop == false");
                }
            }
        }
    }

    private static IEnumerable<Control> GetAllDescendants(Control root)
    {
        foreach (Control child in root.Controls)
        {
            yield return child;
            foreach (var descendant in GetAllDescendants(child))
            {
                yield return descendant;
            }
        }
    }
}
