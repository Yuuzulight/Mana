using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

// #703: team-mode metadata parsing, per-piece stop/redirect API calls, and
// AgentActivityPanel's multi-piece roster UI.
public class CodingHubTeamPanelTests
{
    [Fact]
    public async Task GetAgentActivityAsync_ParsesTeamPieceMetadata()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """
                {"runs":[
                  {"id":"11","elapsedMs":12000,"tool":"coding_hub:local","toolElapsedMs":4000,"toolCount":1,"lastTool":null,"stopping":false,"teamId":"team-abc","pieceId":"piece-1","title":"Fix parser","agentId":"local","status":"running"},
                  {"id":"12","elapsedMs":8000,"tool":"coding_hub:claude-code","toolElapsedMs":8000,"toolCount":1,"lastTool":null,"stopping":false,"teamId":"team-abc","pieceId":"piece-2","title":"Update docs","agentId":"claude-code","status":"running"},
                  {"id":"13","elapsedMs":2000,"tool":"web_search","toolElapsedMs":2000,"toolCount":1,"lastTool":null,"stopping":false}
                ]}
                """,
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var runs = await client.GetAgentActivityAsync();

        Assert.Equal(3, runs.Count);
        Assert.True(runs[0].IsTeamPiece);
        Assert.Equal("team-abc", runs[0].TeamId);
        Assert.Equal("piece-1", runs[0].PieceId);
        Assert.Equal("Fix parser", runs[0].Title);
        Assert.Equal("local", runs[0].AgentId);
        Assert.Equal("running", runs[0].Status);

        Assert.True(runs[1].IsTeamPiece);
        Assert.Equal("claude-code", runs[1].AgentId);

        Assert.False(runs[2].IsTeamPiece);
        Assert.Null(runs[2].TeamId);
        Assert.Null(runs[2].PieceId);
    }

    [Fact]
    public async Task StopAndRedirectTeamPieceAsync_PostExpectedRoutesAndPayloads()
    {
        var calls = new List<(string Method, string Path, string Body)>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            var body = request.Content is null ? "" : request.Content.ReadAsStringAsync().Result;
            calls.Add((request.Method.Method, request.RequestUri!.AbsolutePath, body));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"ok":true}""", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.StopTeamPieceAsync("team-abc", "piece-1");
        await client.RedirectTeamPieceAsync("team-abc", "piece-2", "Focus on edge cases");

        Assert.Equal(2, calls.Count);
        Assert.Equal(("POST", "/coding-hub/teams/team-abc/pieces/piece-1/stop", "{}"), calls[0]);
        Assert.Equal(("POST", "/coding-hub/teams/team-abc/pieces/piece-2/redirect", """{"guidance":"Focus on edge cases"}"""), calls[1]);
    }

    [Fact]
    public void AgentActivityPanel_RendersMultiPieceRoster_WithStopAndRedirectControls()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            UiLocalization.ApplyLanguage("en");
            DarkTheme.ApplyPreset("violet", null);

            var requests = new List<(string Path, string Body)>();
            var handler = new FakeHttpMessageHandler(request =>
            {
                var body = request.Content is null ? "" : request.Content.ReadAsStringAsync().Result;
                requests.Add((request.RequestUri!.AbsolutePath, body));
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"ok":true}""", Encoding.UTF8, "application/json"),
                };
            });
            var client = new ManaBackendClient(handler);

            using var panel = new AgentActivityPanel(
                client,
                promptGuidance: (_, _) => "Keep diff minimal");

            var runs = new[]
            {
                new ManaAgentRun { Id = "1", ElapsedMs = 15_000, Tool = "coding_hub:local", ToolElapsedMs = 5_000, ToolCount = 1, TeamId = "team-1", PieceId = "p1", Title = "Fix parser", AgentId = "local", Status = "running" },
                new ManaAgentRun { Id = "2", ElapsedMs = 9_000, Tool = "coding_hub:claude-code", ToolElapsedMs = 9_000, ToolCount = 1, TeamId = "team-1", PieceId = "p2", Title = "Update tests", AgentId = "claude-code", Status = "running" },
                new ManaAgentRun { Id = "3", ElapsedMs = 4_000, Tool = "coding_hub:codex", ToolElapsedMs = 4_000, ToolCount = 1, TeamId = "team-1", PieceId = "p3", Title = "Update docs", AgentId = "codex", Status = "running" },
            };

            panel.ApplyRuns(runs);

            Assert.True(panel.Visible);
            Assert.Equal(3, panel.RowCount);
            Assert.Contains("Fix parser", panel.Rows[0].StatusLabel.Text);
            Assert.Contains("local", panel.Rows[0].StatusLabel.Text);
            Assert.Contains("Update tests", panel.Rows[1].StatusLabel.Text);
            Assert.Contains("claude-code", panel.Rows[1].StatusLabel.Text);

            foreach (var row in panel.Rows)
            {
                Assert.False(string.IsNullOrWhiteSpace(row.StatusLabel.AccessibleName));
                Assert.False(string.IsNullOrWhiteSpace(row.StopButton.AccessibleName));
                Assert.False(string.IsNullOrWhiteSpace(row.RedirectButton.AccessibleName));
                Assert.True(row.StopButton.TabStop);
                Assert.True(row.RedirectButton.TabStop);
                Assert.True(row.RedirectButton.Visible);
            }

            panel.TriggerStopAsync(0).GetAwaiter().GetResult();
            panel.TriggerRedirectAsync(1).GetAwaiter().GetResult();

            Assert.Contains(requests, r => r.Path == "/coding-hub/teams/team-1/pieces/p1/stop");
            Assert.Contains(requests, r => r.Path == "/coding-hub/teams/team-1/pieces/p2/redirect" && r.Body.Contains("Keep diff minimal"));

            panel.ApplyRuns(Array.Empty<ManaAgentRun>());
            Assert.False(panel.Visible);
            Assert.Equal(0, panel.RowCount);
        });
    }
}
