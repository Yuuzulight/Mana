using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

// #1154: Settings > Approvals lists the remembered always/never answers
// (her per-site browser permissions among them) and forgets one. #1191:
// its "Git and GitHub" section, one choice per tier. STA, never shown.
[Collection("DarkTheme palette")] // builds SettingsPanels: see SettingsPanelLayoutTests
public class RememberedApprovalsTests
{
    private const string Remembered = """
        {"remembered":[{"key":"browser-site:shop.test","answer":"always"},{"key":"browser-site:bad.test","answer":"never"},{"key":"memory-write","answer":"always"}]}
        """;

    private static ManaBackendClient Backend(List<string> requests, bool off = false) =>
        new(new FakeHttpMessageHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content?.ReadAsStringAsync().Result;
            requests.Add(body is null ? $"{request.Method} {path}" : $"{request.Method} {path} {body}");
            var json = path switch
            {
                "/approvals/remembered" => Remembered,
                "/approvals/remembered/forget" => """{"forgotten":true}""",
                "/approvals/req-1/decide" => """{"status":"denied"}""",
                "/approvals/tool-mode" => off ? """{"mode":"off"}""" : """{"mode":"ask"}""",
                "/approvals/git-mode" when off => """{"modes":{"local":"once","github":"ask","danger":"off"}}""",
                "/approvals/git-mode" => """{"modes":{"local":"once","github":"ask","danger":"ask"}}""",
                "/folio-update" => """{"enabled":false,"tried":{}}""",
                "/folio-update/run" => """{"status":"waiting","sha":"abc","pr":71}""",
                _ => null,
            };
            return json is null
                ? new HttpResponseMessage(HttpStatusCode.NotFound)
                : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        }));

    [Fact]
    public async Task Client_ReadsAndForgetsRememberedAnswers_AndSendsNever()
    {
        var requests = new List<string>();
        var client = Backend(requests);
        var remembered = await client.GetRememberedApprovalsAsync();
        Assert.Equal(["Browser: shop.test", "Browser: bad.test", "memory-write"], remembered.Select(r => r.Label));
        Assert.Equal(["always", "never", "always"], remembered.Select(r => r.Answer));

        await client.ForgetApprovalAsync("browser-site:bad.test");
        await client.DecideApprovalAsync("req-1", "never");
        Assert.Contains("""POST /approvals/remembered/forget {"key":"browser-site:bad.test"}""", requests);
        Assert.Contains("""POST /approvals/req-1/decide {"decision":"never"}""", requests);
    }

    [Fact]
    public void Settings_ListsRememberedAnswers_AndForgetsTheSelectedOne()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            var requests = new List<string>();
            using var panel = new SettingsPanel(Backend(requests), new BackendLogBuffer(), confirmApprovalOff: _ => throw new InvalidOperationException("Unexpected confirmation"));
            Pump(panel.RefreshRememberedAsync());
            var list = panel.RememberedList;
            Assert.Equal(["Always: Browser: shop.test", "Never: Browser: bad.test", "Always: memory-write"],
                list.Items.Cast<ListViewItem>().Select(i => i.Text));
            Assert.Contains(WaitingPanel.ApprovalChoices, c => c.Decision == "never"); // a request can be answered "never"

            _ = list.Handle; // SelectedItems needs the native list
            list.Items[1].Selected = true;
            _ = list.SelectedActions.Single(a => a.Name.StartsWith("Forget", StringComparison.Ordinal)).Run();
            Pump(() => requests.Count(r => r == "GET /approvals/remembered") == 2);
            Assert.Contains("""POST /approvals/remembered/forget {"key":"browser-site:bad.test"}""", requests);
        });
    }

    [Fact]
    public async Task Client_ReadsAndSavesGitApprovalModesPerTier()
    {
        var requests = new List<string>();
        var client = Backend(requests);
        var modes = await client.GetGitApprovalModesAsync();
        Assert.Equal("once", modes["local"]);
        Assert.Equal("ask", modes["danger"]);
        await client.SetGitApprovalModeAsync("danger", "off");
        Assert.Contains("""POST /approvals/git-mode {"tier":"danger","mode":"off"}""", requests);
        Assert.Equal("Git local changes: d:/mana", new ManaRememberedApproval { Key = "git-local:d:/mana" }.Label);
        Assert.Equal("Git repo: d:/other", new ManaRememberedApproval { Key = "git-repo:d:/other" }.Label);
    }

    [Theory]
    [InlineData(true, true)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(false, false)]
    public void Settings_OnlyCommittedOffPrompts_AndOnlyConfirmationSaves(bool tool, bool accept)
    {
        ToolPanelHostTests.RunSta(() =>
        {
            var requests = new List<string>();
            var prompts = new List<string>();
            using var panel = new SettingsPanel(Backend(requests), new BackendLogBuffer(),
                confirmApprovalOff: risk => { prompts.Add(risk); return accept; });
            Pump(panel.RefreshToolApprovalModeAsync());
            Pump(panel.RefreshGitApprovalModesAsync());
            ComboBox Combo(string name) => All<ComboBox>(panel).Single(c => c.AccessibleName == name);
            Assert.Equal("Ask once, then allow", Combo("Local changes").SelectedItem);
            Assert.Equal("Ask every time", Combo("GitHub writes").SelectedItem);
            var box = Combo(tool ? "Ask before tool calls" : "Merging and force-pushing");
            var before = tool ? 1 : 0;
            Assert.Equal(before, box.SelectedIndex);
            Assert.Empty(panel.GitDangerWarning.Text);

            box.SelectedIndex = 2;
            Assert.Empty(prompts);
            Assert.DoesNotContain(requests, r => r.StartsWith("POST ", StringComparison.Ordinal));
            typeof(ComboBox).GetMethod("OnSelectionChangeCommitted", BindingFlags.NonPublic | BindingFlags.Instance)!
                .Invoke(box, [EventArgs.Empty]);
            Assert.Contains(tool ? "run commands" : "force-push", Assert.Single(prompts));
            Assert.Equal(accept ? 2 : before, box.SelectedIndex);
            if (accept)
            {
                Pump(() => requests.Any(r => r.StartsWith("POST ", StringComparison.Ordinal)));
                Assert.Equal(tool ? """POST /approvals/tool-mode {"mode":"off"}"""
                                  : """POST /approvals/git-mode {"tier":"danger","mode":"off"}""",
                    Assert.Single(requests, r => r.StartsWith("POST ", StringComparison.Ordinal)));
            }
            else
            {
                Assert.DoesNotContain(requests, r => r.StartsWith("POST ", StringComparison.Ordinal));
            }
            if (!tool && accept) Assert.StartsWith("Warning:", panel.GitDangerWarning.Text);
            else Assert.Empty(panel.GitDangerWarning.Text);
        });
    }

    [Fact]
    public void Settings_LoadingOffNeverPromptsOrSaves()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            var requests = new List<string>();
            var prompts = 0;
            using var panel = new SettingsPanel(Backend(requests, off: true), new BackendLogBuffer(),
                confirmApprovalOff: _ => { prompts++; return false; });
            Pump(panel.RefreshToolApprovalModeAsync());
            Pump(panel.RefreshGitApprovalModesAsync());
            foreach (var name in new[] { "Ask before tool calls", "Merging and force-pushing" })
                Assert.Equal(2, All<ComboBox>(panel).Single(c => c.AccessibleName == name).SelectedIndex);
            Assert.StartsWith("Warning:", panel.GitDangerWarning.Text);
            Assert.Equal(0, prompts);
            Assert.DoesNotContain(requests, r => r.StartsWith("POST ", StringComparison.Ordinal));
        });
    }

    // #1265: "Keep Folio up to date" next to them, and "Check now".
    [Fact]
    public void Settings_KeepFolioUpToDate_LoadsSavesAndChecksNow()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            var requests = new List<string>();
            using var panel = new SettingsPanel(Backend(requests), new BackendLogBuffer(), confirmApprovalOff: _ => throw new InvalidOperationException("Unexpected confirmation"));
            Pump(panel.RefreshGitApprovalModesAsync());
            var keep = All<CheckBox>(panel).Single(c => c.AccessibleName == "Keep Folio up to date");
            Assert.False(keep.Checked);

            keep.GetType().GetMethod("OnClick", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(keep, [EventArgs.Empty]);
            Pump(() => requests.Any(r => r.StartsWith("POST /folio-update ", StringComparison.Ordinal)));
            Assert.Contains("""POST /folio-update {"enabled":true}""", requests);

            var check = All<Button>(panel).Single(b => b.AccessibleName == "Check Folio now");
            check.GetType().GetMethod("OnClick", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(check, [EventArgs.Empty]);
            var result = All<Label>(panel).Single(l => l.AccessibleName == "Folio check result");
            Pump(() => result.Text == "Folio update #71 is still open.");
        });
    }

    private static IEnumerable<T> All<T>(Control root) where T : Control =>
        root.Controls.Cast<Control>().SelectMany(c => (c is T t ? new[] { t } : Enumerable.Empty<T>()).Concat(All<T>(c)));

    private static void Pump(Task task) => Pump(() => task.IsCompleted);

    private static void Pump(Func<bool> done)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (!done())
        {
            Assert.True(DateTime.UtcNow < deadline, "timed out");
            Application.DoEvents();
            Thread.Sleep(1);
        }
    }
}
