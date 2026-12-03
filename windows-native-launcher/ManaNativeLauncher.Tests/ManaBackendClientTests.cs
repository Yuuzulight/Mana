using System;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

internal sealed class FakeHttpMessageHandler : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, HttpResponseMessage> responder;

    public FakeHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> responder)
    {
        this.responder = responder;
    }

    protected override Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request, CancellationToken cancellationToken)
    {
        return Task.FromResult(responder(request));
    }
}

public class ManaBackendClientTests
{
    [Fact]
    public async Task GetTtsOverrideAsync_ReturnsTheOverrideOrNull()
    {
        var setHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":true,\"override\":\"kokoro\"}", Encoding.UTF8, "application/json"),
        });
        var setClient = new ManaBackendClient(setHandler);
        Assert.Equal("kokoro", await setClient.GetTtsOverrideAsync());

        var nullHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":true,\"override\":null}", Encoding.UTF8, "application/json"),
        });
        var nullClient = new ManaBackendClient(nullHandler);
        Assert.Null(await nullClient.GetTtsOverrideAsync());
    }

    // #914: the tray's Character submenu and switching.
    [Fact]
    public async Task Characters_ListAndSwitchWithTheHandoffLine()
    {
        var requests = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            requests.Add($"{request.Method} {request.RequestUri!.AbsolutePath} {request.Content?.ReadAsStringAsync().GetAwaiter().GetResult()}");
            var json = request.Method == HttpMethod.Get
                ? "{\"active\":\"mana\",\"characters\":[{\"id\":\"mana\",\"name\":\"Mana\",\"live2dModel\":null},{\"id\":\"evil-mana\",\"name\":\"Evil Mana\",\"live2dModel\":null}],\"group\":{\"on\":true,\"partner\":\"evil-mana\",\"paused\":false}}"
                : "{\"character\":{\"id\":\"evil-mana\"},\"handoff\":\"Evil Mana here.\"}";
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        });
        var client = new ManaBackendClient(handler);

        var (active, characters, group) = await client.GetCharactersAsync();
        Assert.Equal("mana", active);
        Assert.Equal(new[] { ("mana", "Mana"), ("evil-mana", "Evil Mana") }, characters);
        Assert.Equal(new ManaGroupState(true, "evil-mana", false), group);
        Assert.Equal("Evil Mana here.", await client.SetCharacterAsync("evil-mana"));
        Assert.Equal("POST /characters/active {\"id\":\"evil-mana\"}", requests[^1]);
        // #914: group mode, from Settings > Memory > Group mode.
        await client.SetGroupAsync(false);
        Assert.Equal("POST /characters/group {\"on\":false}", requests[^1]);
        await client.SetGroupAsync(true, "evil-mana");
        Assert.Equal("POST /characters/group {\"on\":true,\"partner\":\"evil-mana\"}", requests[^1]);
    }

    // #1343: Tri-mode coding session status and control
    [Fact]
    public async Task CodingSession_StatusAndControls()
    {
        var requests = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            requests.Add($"{request.Method} {request.RequestUri!.PathAndQuery}");
            if (request.Method == HttpMethod.Get)
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"active\":true,\"isGaming\":false,\"game\":null}", Encoding.UTF8, "application/json"),
                };
            }
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetCodingSessionStatusAsync("test-session");
        Assert.True(status.Active);
        Assert.False(status.IsGaming);
        Assert.Null(status.Game);
        Assert.Equal("GET /coding-session/status?sessionId=test-session", requests[^1]);

        var started = await client.StartCodingSessionAsync("test-session");
        Assert.True(started);
        Assert.Equal("POST /coding-session/start", requests[^1]);

        var stopped = await client.StopCodingSessionAsync("test-session", "user_exit");
        Assert.True(stopped);
        Assert.Equal("POST /coding-session/stop", requests[^1]);
    }

    [Fact]
    public async Task SetTtsOverrideAsync_PostsTheProviderOrNull()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true,\"override\":\"fish\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetTtsOverrideAsync("fish");

        Assert.Equal("/tts/override", path);
        Assert.Contains("\"provider\":\"fish\"", body);
    }

    [Fact]
    public async Task SetTtsOverrideAsync_PostsNullToClear()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true,\"override\":null}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetTtsOverrideAsync(null);

        Assert.Contains("\"provider\":null", body);
    }

    [Fact]
    public async Task GetSkillDetailAsync_RequestsWithTouchFalseAndParsesTheFullBody()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.PathAndQuery;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"name":"weather-check","description":"Checks the weather","body":"function run() {}","category":"utility"}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var detail = await client.GetSkillDetailAsync("weather-check");

        Assert.Equal("/skills/weather-check?touch=false", path);
        Assert.Equal("weather-check", detail.Name);
        Assert.Equal("Checks the weather", detail.Description);
        Assert.Equal("function run() {}", detail.Body);
        Assert.Equal("utility", detail.Category);
    }

    [Fact]
    public async Task CreateSkillAsync_ReportsCreatedOrPendingWithScanFlags()
    {
        var createdHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.Created)
        {
            Content = new StringContent("{\"name\":\"weather-check\"}", Encoding.UTF8, "application/json"),
        });
        var createdClient = new ManaBackendClient(createdHandler);
        Assert.True((await createdClient.CreateSkillAsync("weather-check", "Checks the weather", "function run() {}", null)).Created);

        var pendingHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage((HttpStatusCode)202)
        {
            Content = new StringContent("{\"status\":\"pending\",\"requestId\":\"req-1\",\"flags\":[]}", Encoding.UTF8, "application/json"),
        });
        var pending = await new ManaBackendClient(pendingHandler).CreateSkillAsync("weather-check", "Checks the weather", "function run() {}", null);
        Assert.False(pending.Created);
        Assert.Equal("req-1", pending.PendingId);
        Assert.Empty(pending.Flags);

        // #688: a flagged skill must stay pending (the caller only auto-approves an empty Flags).
        var flaggedHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage((HttpStatusCode)202)
        {
            Content = new StringContent("{\"status\":\"pending\",\"requestId\":\"req-2\",\"flags\":[\"shell-exec\"]}", Encoding.UTF8, "application/json"),
        });
        var flagged = await new ManaBackendClient(flaggedHandler).CreateSkillAsync("x", "y", "rm -rf /", null);
        Assert.Equal(new[] { "shell-exec" }, flagged.Flags);

        // #688: a Guardian "not safe" verdict with a clean scan is flagged too, so it waits in Approvals.
        var guardianHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage((HttpStatusCode)202)
        {
            Content = new StringContent("{\"status\":\"pending\",\"requestId\":\"req-3\",\"flags\":[],\"guardian\":{\"safe\":false,\"reason\":\"\"}}", Encoding.UTF8, "application/json"),
        });
        var risky = await new ManaBackendClient(guardianHandler).CreateSkillAsync("x", "y", "z", null);
        Assert.False(risky.Created);
        Assert.Equal(new[] { "Guardian judged it risky" }, risky.Flags);
    }

    [Fact]
    public async Task CreateSkillAsync_PostsAllFields()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.CreateSkillAsync("weather-check", "Checks the weather", "function run() {}", "utility");

        Assert.Equal("/skills", path);
        Assert.Contains("\"name\":\"weather-check\"", body);
        Assert.Contains("\"category\":\"utility\"", body);
    }

    [Fact]
    public async Task UpdateSkillAsync_PatchesDescriptionBodyAndCategoryButNotName()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.UpdateSkillAsync("weather-check", "Updated description", "function run() { return 1; }", "utility");

        Assert.Equal("/skills/weather-check", path);
        Assert.Equal("PATCH", method);
        Assert.DoesNotContain("\"name\"", body);
        Assert.Contains("\"description\":\"Updated description\"", body);
        Assert.Contains("\"category\":\"utility\"", body);
    }

    [Fact]
    public async Task GetPerformanceStatusAsync_ParsesEveryField()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"ok":true,"uptimeSeconds":3725,"config":{"whisperThreads":4,"llamaThreads":8,"llamaMaxTokens":2048,"screenContextEnabled":true,"ttsProvider":"fish","chatModel":"Qwen3.5-4B-IQ4_XS.gguf (gaming model)"},"gaming":{"gamingAppRunning":false},"process":{"totalMemoryMb":512},"operations":{"reply_token_usage":{"lastTokens":123,"session":"default"}}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetPerformanceStatusAsync();

        Assert.Equal(512, status.TotalMemoryMb);
        Assert.Equal("fish", status.TtsProvider);
        Assert.False(status.GamingAppRunning);
        Assert.Equal(3725, status.UptimeSeconds);
        Assert.Equal(4, status.WhisperThreads);
        Assert.Equal(8, status.LlamaThreads);
        Assert.Equal(2048, status.LlamaMaxTokens);
        Assert.True(status.ScreenContextEnabled);
        Assert.Equal("Qwen3.5-4B-IQ4_XS.gguf (gaming model)", status.ChatModel);
        var operation = Assert.Single(status.Operations);
        Assert.Equal("reply_token_usage", operation.Key);
        Assert.Contains("\"lastTokens\":123", operation.Value);
    }

    [Fact]
    public async Task GetPerformanceStatusAsync_DefaultsOperationsToEmptyWhenMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"config":{"ttsProvider":"kokoro"},"gaming":{"gamingAppRunning":true},"process":{"totalMemoryMb":256}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetPerformanceStatusAsync();

        Assert.Empty(status.Operations);
        Assert.Null(status.ChatModel);
        Assert.Equal(0, status.UptimeSeconds);
        Assert.True(status.GamingAppRunning);
    }

    [Fact]
    public async Task GetPerformanceStatusAsync_TokenUsageIsNullWhenTheBackendOmitsIt()
    {
        // Issue #421 (backend): the backend omits "tokenUsage" entirely for
        // a local-only session (nothing to meter) -- must read as null, not
        // as a zeroed-out object, so a caller can tell "not applicable"
        // apart from "genuinely zero tokens so far".
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"config":{"ttsProvider":"fish"},"gaming":{"gamingAppRunning":false},"process":{"totalMemoryMb":256}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetPerformanceStatusAsync("session-1");

        Assert.Null(status.TokenUsage);
    }

    [Fact]
    public async Task GetPerformanceStatusAsync_ParsesTokenUsageWhenThePresentBackendIncludesIt()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"config":{"ttsProvider":"fish"},"gaming":{"gamingAppRunning":false},"process":{"totalMemoryMb":256},"tokenUsage":{"promptTokens":100,"completionTokens":50,"totalTokens":150,"calls":3,"warnThreshold":1000,"stopThreshold":5000,"warnExceeded":false,"stopExceeded":false}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetPerformanceStatusAsync("session-1");

        Assert.NotNull(status.TokenUsage);
        Assert.Equal(100, status.TokenUsage!.PromptTokens);
        Assert.Equal(50, status.TokenUsage.CompletionTokens);
        Assert.Equal(150, status.TokenUsage.TotalTokens);
        Assert.Equal(3, status.TokenUsage.Calls);
        Assert.Equal(1000, status.TokenUsage.WarnThreshold);
        Assert.Equal(5000, status.TokenUsage.StopThreshold);
        Assert.False(status.TokenUsage.WarnExceeded);
        Assert.False(status.TokenUsage.StopExceeded);
    }

    [Fact]
    public async Task GetPerformanceStatusAsync_SendsSessionIdAsAQueryParamOnlyWhenGiven()
    {
        Uri? capturedUri = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            capturedUri = request.RequestUri;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"config":{"ttsProvider":"fish"},"gaming":{"gamingAppRunning":false},"process":{"totalMemoryMb":256}}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.GetPerformanceStatusAsync("abc 123");
        Assert.Equal("/perf/status", capturedUri!.AbsolutePath);
        Assert.Equal("?sessionId=abc%20123", capturedUri.Query);

        await client.GetPerformanceStatusAsync();
        Assert.Equal("/perf/status", capturedUri!.AbsolutePath);
        Assert.Equal("", capturedUri.Query);
    }

    [Fact]
    public async Task GetPresetsAsync_ParsesThePresetArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"presets":[{"id":"p1","name":"Cheerful","instructions":"Be upbeat and encouraging."}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var presets = await client.GetPresetsAsync();

        var preset = Assert.Single(presets);
        Assert.Equal("p1", preset.Id);
        Assert.Equal("Cheerful", preset.Name);
        Assert.Equal("Be upbeat and encouraging.", preset.Instructions);
    }

    [Fact]
    public async Task GetPresetsAsync_ReturnsEmptyWhenThePresetsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var presets = await client.GetPresetsAsync();

        Assert.Empty(presets);
    }

    [Fact]
    public async Task CreatePresetAsync_PostsNameAndInstructions()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent("{\"id\":\"p1\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.CreatePresetAsync("Cheerful", "Be upbeat and encouraging.");

        Assert.Equal("/presets", path);
        Assert.Contains("\"name\":\"Cheerful\"", body);
        Assert.Contains("\"instructions\":\"Be upbeat and encouraging.\"", body);
    }

    [Fact]
    public async Task UpdatePresetAsync_PatchesNameAndInstructions()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"id\":\"p1\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.UpdatePresetAsync("p1", "Cheerful v2", "Be even more upbeat.");

        Assert.Equal("/presets/p1", path);
        Assert.Equal("PATCH", method);
        Assert.Contains("\"name\":\"Cheerful v2\"", body);
        Assert.Contains("\"instructions\":\"Be even more upbeat.\"", body);
    }

    [Fact]
    public async Task DeletePresetAsync_SendsDeleteToTheNamedPreset()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"deleted\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DeletePresetAsync("p1");

        Assert.Equal("/presets/p1", path);
        Assert.Equal("DELETE", method);
    }

    [Fact]
    public async Task GetVTubeStatusAsync_ParsesA200WhenConnected()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"enabled":true,"connected":true,"authenticated":true,"url":"ws://127.0.0.1:8001","state":{}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetVTubeStatusAsync();

        Assert.True(status.Enabled);
        Assert.True(status.Connected);
        Assert.True(status.Authenticated);
        Assert.Equal("ws://127.0.0.1:8001", status.Url);
    }

    [Fact]
    public async Task GetVTubeStatusAsync_ParsesA503WhenEnabledButUnreachableInsteadOfThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
        {
            Content = new StringContent(
                """{"enabled":true,"connected":false,"authenticated":false,"url":"ws://127.0.0.1:8001","error":"connection refused"}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetVTubeStatusAsync();

        Assert.True(status.Enabled);
        Assert.False(status.Connected);
        Assert.Equal("connection refused", status.Error);
    }

    [Fact]
    public async Task GetVTubeStatusAsync_ThrowsOn500()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new ManaBackendClient(handler);

        await Assert.ThrowsAsync<HttpRequestException>(() => client.GetVTubeStatusAsync());
    }

    [Fact]
    public async Task AuthenticateVTubeStudioAsync_PostsAndReturnsAuthenticated()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"authenticated\":true,\"tokenCreated\":false}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var authenticated = await client.AuthenticateVTubeStudioAsync();

        Assert.Equal("/vtube/auth", path);
        Assert.True(authenticated);
    }

    [Fact]
    public async Task GetVTubeHotkeysAsync_ParsesTheHotkeyArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"hotkeys":[{"hotkeyID":"abc-1","name":"Wave","type":"TriggerAnimation"}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var hotkeys = await client.GetVTubeHotkeysAsync();

        var hotkey = Assert.Single(hotkeys);
        Assert.Equal("abc-1", hotkey.Id);
        Assert.Equal("Wave", hotkey.Name);
    }

    [Fact]
    public async Task TriggerVTubeHotkeyAsync_PostsTheHotkeyId()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.TriggerVTubeHotkeyAsync("abc-1");

        Assert.Equal("/vtube/hotkey", path);
        Assert.Contains("\"hotkeyID\":\"abc-1\"", body);
    }

    [Fact]
    public async Task GetMcpServersAsync_ParsesServersAndSummarizesEachTransport()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"servers":[{"id":"s1","name":"weather","transport":{"kind":"stdio","command":"python","args":["server.py"]},"allowedTools":["get_forecast","get_alerts"],"registeredAt":"2026-01-01T00:00:00.000Z"},{"id":"s2","name":"remote","transport":{"kind":"http","url":"https://example.com/mcp"},"allowedTools":["search"]}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var servers = await client.GetMcpServersAsync();

        Assert.Equal(2, servers.Count);
        Assert.Equal("weather", servers[0].Name);
        Assert.Equal("stdio: python", servers[0].TransportSummary);
        Assert.Equal("get_forecast, get_alerts", servers[0].AllowedTools);
        Assert.Equal("http: https://example.com/mcp", servers[1].TransportSummary);
    }

    [Fact]
    public async Task GetMcpServersAsync_ReturnsEmptyWhenTheServersKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var servers = await client.GetMcpServersAsync();

        Assert.Empty(servers);
    }

    [Fact]
    public async Task RegisterMcpServerAsync_PostsAStdioTransportAndReturnsTheStatus()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"status\":\"pending\",\"requestId\":\"req-1\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var status = await client.RegisterMcpServerAsync("weather", "stdio", "python", new[] { "server.py" }, null, null, new[] { "get_forecast" });

        Assert.Equal("/mcp-clients/servers", path);
        Assert.Equal("pending", status);
        Assert.Contains("\"name\":\"weather\"", body);
        Assert.Contains("\"kind\":\"stdio\"", body);
        Assert.Contains("\"command\":\"python\"", body);
        Assert.Contains("\"allowedTools\":[\"get_forecast\"]", body);
    }

    [Fact]
    public async Task RegisterMcpServerAsync_PostsAnHttpTransport()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"status\":\"pending\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.RegisterMcpServerAsync("remote", "http", null, null, null, "https://example.com/mcp", new[] { "search" });

        Assert.Contains("\"kind\":\"http\"", body);
        Assert.Contains("\"url\":\"https://example.com/mcp\"", body);
    }

    [Fact]
    public async Task DeleteMcpServerAsync_SendsDeleteToTheNamedServer()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DeleteMcpServerAsync("s1");

        Assert.Equal("/mcp-clients/servers/s1", path);
        Assert.Equal("DELETE", method);
    }

    [Fact]
    public async Task GetHooksAsync_ParsesTheRuleArrayIncludingLastRun()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"rules":[{"id":"abc1","phase":"pre","action":"deny","toolName":"file_write","pathContains":".env","enabled":true},{"id":"def2","phase":"post","action":"run-command","toolName":"file_write","enabled":false,"lastRun":{"at":"2026-01-01T00:00:00.000Z","ok":false,"error":"boom"}}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var hooks = await client.GetHooksAsync();

        Assert.Equal(2, hooks.Count);
        Assert.Equal("abc1", hooks[0].Id);
        Assert.Equal("pre", hooks[0].Phase);
        Assert.Equal("deny", hooks[0].Action);
        Assert.Equal(".env", hooks[0].PathContains);
        Assert.True(hooks[0].Enabled);
        Assert.Null(hooks[0].LastRunOk);
        Assert.False(hooks[1].Enabled);
        Assert.False(hooks[1].LastRunOk);
    }

    [Fact]
    public async Task GetHooksAsync_ReturnsEmptyWhenTheRulesKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var hooks = await client.GetHooksAsync();

        Assert.Empty(hooks);
    }

    [Fact]
    public async Task CreateHookAsync_PostsAllFieldsAsJson()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent("{\"id\":\"abc1\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.CreateHookAsync("post", "run-command", "file_write", pathContains: "*.cs", command: "dotnet", args: new[] { "format" }, reason: "keep it tidy");

        Assert.Equal("/hooks", path);
        Assert.Contains("\"phase\":\"post\"", body);
        Assert.Contains("\"action\":\"run-command\"", body);
        Assert.Contains("\"toolName\":\"file_write\"", body);
        Assert.Contains("\"pathContains\":\"*.cs\"", body);
        Assert.Contains("\"command\":\"dotnet\"", body);
        Assert.Contains("\"args\":[\"format\"]", body);
        Assert.Contains("\"reason\":\"keep it tidy\"", body);
    }

    [Fact]
    public async Task SetHookEnabledAsync_PatchesTheEnabledField()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"enabled\":false}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetHookEnabledAsync("abc1", false);

        Assert.Equal("/hooks/abc1", path);
        Assert.Equal("PATCH", method);
        Assert.Contains("\"enabled\":false", body);
    }

    [Fact]
    public async Task DeleteHookAsync_SendsDeleteToTheNamedRule()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"deleted\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DeleteHookAsync("abc1");

        Assert.Equal("/hooks/abc1", path);
        Assert.Equal("DELETE", method);
    }

    [Fact]
    public async Task Constructor_SendsNoAuthorizationHeaderWhenNoAdminTokenIsGiven()
    {
        AuthenticationHeaderValue? authHeader = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            authHeader = request.Headers.Authorization;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"ok\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.ReplyAsync("hi");

        Assert.Null(authHeader);
    }

    [Fact]
    public async Task Constructor_SendsABearerAuthorizationHeaderWhenAnAdminTokenIsGiven()
    {
        AuthenticationHeaderValue? authHeader = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            authHeader = request.Headers.Authorization;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"ok\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler, adminToken: "topsecret");

        await client.ReplyAsync("hi");

        Assert.NotNull(authHeader);
        Assert.Equal("Bearer", authHeader!.Scheme);
        Assert.Equal("topsecret", authHeader.Parameter);
    }

    // #670: the per-run launcher key goes out as x-admin-token, alongside
    // (not instead of) the stored admin token's Bearer header.
    [Fact]
    public async Task Constructor_SendsTheLauncherKeyAsXAdminToken()
    {
        string? keyHeader = null;
        AuthenticationHeaderValue? authHeader = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            keyHeader = request.Headers.TryGetValues("X-Admin-Token", out var values) ? values.Single() : null;
            authHeader = request.Headers.Authorization;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"ok\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler, adminToken: "topsecret", launcherKey: "run-key");

        await client.ReplyAsync("hi");

        Assert.Equal("run-key", keyHeader);
        Assert.Equal("topsecret", authHeader!.Parameter);
    }

    // The tray and vision-capture WebSockets need the same key (default deny).
    [Fact]
    public void AuthHeaders_AreWhatTheWebSocketsSend()
    {
        var client = new ManaBackendClient(new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)), adminToken: "topsecret", launcherKey: "run-key");

        var headers = client.AuthHeaders().ToDictionary(h => h.Key, h => h.Value);

        Assert.Equal("run-key", headers["X-Admin-Token"]);
        Assert.Equal("Bearer topsecret", headers["Authorization"]);
        Assert.Empty(new ManaBackendClient(new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK))).AuthHeaders());
    }

    [Fact]
    public async Task Constructor_UsesTheGivenBaseUrlInsteadOfTheDefault()
    {
        Uri? requestUri = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            requestUri = request.RequestUri;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"ok\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler, baseUrl: "http://192.168.1.50:5005");

        await client.ReplyAsync("hi");

        Assert.Equal("192.168.1.50", requestUri!.Host);
    }

    [Fact]
    public async Task RequestPairingCodeAsync_PostsToPairRequestAndReturnsTheCode()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"code\":\"123456\",\"expiresAt\":1700000000000}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var (code, expiresAt) = await client.RequestPairingCodeAsync();

        Assert.Equal("/mobile/pair/request", path);
        Assert.Equal("123456", code);
        Assert.Equal(1700000000000L, expiresAt);
    }

    [Fact]
    public async Task GetMobileDevicesAsync_ParsesTheDeviceArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"devices":[{"id":"d1","name":"My Phone","tokenHash":"abc","createdAt":"2026-01-01T00:00:00.000Z","lastSeenAt":null,"revoked":false},{"id":"d2","name":"Old Phone","createdAt":"2025-01-01T00:00:00.000Z","lastSeenAt":"2025-06-01T00:00:00.000Z","revoked":true}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var devices = await client.GetMobileDevicesAsync();

        Assert.Equal(2, devices.Count);
        Assert.Equal("My Phone", devices[0].Name);
        Assert.Null(devices[0].LastSeenAt);
        Assert.False(devices[0].Revoked);
        Assert.Equal("2025-06-01T00:00:00.000Z", devices[1].LastSeenAt);
        Assert.True(devices[1].Revoked);
    }

    [Fact]
    public async Task RevokeMobileDeviceAsync_ReturnsTrueOnSuccessAndFalseOn404()
    {
        var okHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
        });
        var okClient = new ManaBackendClient(okHandler);
        Assert.True(await okClient.RevokeMobileDeviceAsync("d1"));

        var notFoundHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var notFoundClient = new ManaBackendClient(notFoundHandler);
        Assert.False(await notFoundClient.RevokeMobileDeviceAsync("missing"));
    }

    [Fact]
    public async Task RotateMobileDeviceTokenAsync_ReturnsTheNewTokenOrNullOn404()
    {
        string? path = null;
        var okHandler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"token\":\"new-token-value\"}", Encoding.UTF8, "application/json"),
            };
        });
        var okClient = new ManaBackendClient(okHandler);
        var token = await okClient.RotateMobileDeviceTokenAsync("d1");
        Assert.Equal("/mobile/devices/d1/rotate", path);
        Assert.Equal("new-token-value", token);

        var notFoundHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var notFoundClient = new ManaBackendClient(notFoundHandler);
        Assert.Null(await notFoundClient.RotateMobileDeviceTokenAsync("missing"));
    }

    [Fact]
    public async Task GetAccountsAsync_ParsesTheBareJsonArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """[{"userId":"u1","email":"admin@example.com","role":"admin"},{"userId":"u2","email":"friend@example.com","role":"user"}]""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var accounts = await client.GetAccountsAsync();

        Assert.Equal(2, accounts.Count);
        Assert.Equal("admin@example.com", accounts[0].Email);
        Assert.Equal("admin", accounts[0].Role);
        Assert.Equal("u2", accounts[1].UserId);
    }

    [Fact]
    public async Task GetAccountsAsync_ReturnsEmptyForAnEmptyArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("[]", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var accounts = await client.GetAccountsAsync();

        Assert.Empty(accounts);
    }

    [Fact]
    public async Task CreateAccountAsync_PostsEmailAndRoleAndReturnsTheApiKey()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = new StringContent(
                    """{"userId":"u3","email":"new@example.com","role":"user","apiKey":"mana_abc123","message":"Save your API key somewhere safe; it will not be shown again"}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var apiKey = await client.CreateAccountAsync("new@example.com", "user");

        Assert.Equal("/admin/accounts", path);
        Assert.Contains("\"email\":\"new@example.com\"", body);
        Assert.Contains("\"role\":\"user\"", body);
        Assert.Equal("mana_abc123", apiKey);
    }

    [Fact]
    public async Task DeleteAccountAsync_SendsDeleteToTheNamedUser()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DeleteAccountAsync("u1");

        Assert.Equal("/admin/accounts/u1", path);
        Assert.Equal("DELETE", method);
    }

    [Fact]
    public async Task TranscribeAsync_PostsToTranscribeOnlyAndReturnsTranscript()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"transcript\":\"hello mana\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var (transcript, heard, model, language) = await client.TranscribeAsync(new byte[] { 1, 2, 3 });

        Assert.Equal("/transcribe-only", path);
        Assert.Equal("hello mana", transcript);
        Assert.Null(heard);
        Assert.Null(model); // an older backend
        Assert.Null(language);
    }

    [Fact]
    public async Task TranscribeAsync_ReturnsWhatWhisperHeardBeforeAFix()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"transcript\":\"watch Gigi Murin\",\"heard\":\"watch GG Moon\",\"model\":\"ggml-small.en.bin\",\"language\":\"en\"}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        Assert.Equal(("watch Gigi Murin", "watch GG Moon", "ggml-small.en.bin", "en"), await client.TranscribeAsync(new byte[] { 1 }));
    }

    [Fact]
    public async Task MailCalendar_SavesReadsBackWithoutSecretsAndSurfacesErrors()
    {
        var requests = new List<(string Path, string? Body)>();
        var status = HttpStatusCode.OK;
        var handler = new FakeHttpMessageHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            requests.Add((path, request.Content?.ReadAsStringAsync().GetAwaiter().GetResult()));
            var json = path == "/mail-calendar/test"
                ? "{\"ok\":false,\"error\":\"email login failed\"}"
                : status == HttpStatusCode.OK
                    ? "{\"ok\":true,\"email\":{\"host\":\"imap.gmail.com\",\"port\":993,\"user\":\"me@gmail.com\",\"mailbox\":\"INBOX\",\"passwordSet\":true},\"calendar\":{\"host\":\"calendar.google.com\",\"user\":\"\",\"readOnly\":true,\"passwordSet\":false}}"
                    : "{\"ok\":false,\"error\":\"port must be a number like 993\"}";
            return new HttpResponseMessage(path == "/mail-calendar/test" ? HttpStatusCode.OK : status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        });
        var client = new ManaBackendClient(handler);

        var state = await client.UpdateMailCalendarAsync(new { kind = "email", host = "imap.gmail.com", user = "me@gmail.com", password = "app pass" });
        Assert.Equal(("/mail-calendar", "{\"kind\":\"email\",\"host\":\"imap.gmail.com\",\"user\":\"me@gmail.com\",\"password\":\"app pass\"}"), requests[0]);
        Assert.Equal(993, state.Email!.Port);
        Assert.True(state.Email.PasswordSet);
        Assert.True(state.Calendar!.ReadOnly);

        Assert.Equal((false, "email login failed"), await client.TestMailCalendarAsync("email"));
        Assert.Equal(("/mail-calendar/test", "{\"kind\":\"email\"}"), requests[1]);

        status = HttpStatusCode.BadRequest;
        var ex = await Assert.ThrowsAsync<HttpRequestException>(() => client.UpdateMailCalendarAsync(new { kind = "email", port = "abc" }));
        Assert.Equal("port must be a number like 993", ex.Message);
    }

    [Fact]
    public async Task UpdateSpeechAsync_PostsTheChangeAndSurfacesTheConfirmConflict()
    {
        string? body = null;
        var status = HttpStatusCode.OK;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(status)
            {
                Content = new StringContent(status == HttpStatusCode.OK
                    ? "{\"ok\":true,\"words\":[\"Gigi Murin\"],\"corrections\":{\"GG Moon\":\"Gigi Murin\"},\"language\":\"auto\",\"envLanguage\":null}"
                    : "{\"ok\":false,\"error\":\"\\\"Immortal\\\" may be an ordinary word\",\"needsConfirm\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var speech = await client.UpdateSpeechAsync(new { heard = "GG Moon", term = "Gigi Murin" });
        Assert.Equal("{\"heard\":\"GG Moon\",\"term\":\"Gigi Murin\"}", body);
        Assert.Equal(new[] { "Gigi Murin" }, speech.Words);
        Assert.Equal("Gigi Murin", speech.Corrections["GG Moon"]);
        Assert.Equal("auto", speech.Language);
        Assert.Null(speech.EnvLanguage);

        status = HttpStatusCode.Conflict;
        var ex = await Assert.ThrowsAsync<HttpRequestException>(() => client.UpdateSpeechAsync(new { heard = "Immortal", term = "Imouto" }));
        Assert.Equal(HttpStatusCode.Conflict, ex.StatusCode);
        Assert.Equal("\"Immortal\" may be an ordinary word", ex.Message);
    }

    [Fact]
    public async Task UpdateBriefingAsync_PostsTheSettingsAndSurfacesARefusal()
    {
        string? body = null;
        var status = HttpStatusCode.OK;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(status)
            {
                Content = new StringContent(status == HttpStatusCode.OK
                    ? "{\"ok\":true,\"enabled\":true,\"time\":\"07:30\",\"sections\":[\"news\"],\"topics\":\"GPUs\",\"games\":\"FFXIV\"}"
                    : "{\"ok\":false,\"error\":\"time must be HH:MM, e.g. 08:00\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var saved = await client.UpdateBriefingAsync(new ManaBriefingSettings { Time = "7:30", Sections = new() { "news" }, Topics = "GPUs", Games = "FFXIV" });
        Assert.Equal("{\"enabled\":true,\"time\":\"7:30\",\"sections\":[\"news\"],\"topics\":\"GPUs\",\"games\":\"FFXIV\"}", body);
        Assert.Equal("07:30", saved.Time);
        Assert.Equal(new[] { "news" }, saved.Sections);

        status = HttpStatusCode.BadRequest;
        var ex = await Assert.ThrowsAsync<HttpRequestException>(() => client.UpdateBriefingAsync(new ManaBriefingSettings { Time = "8am" }));
        Assert.Equal("time must be HH:MM, e.g. 08:00", ex.Message);
    }

    [Fact]
    public async Task ReplyAsync_SendsTextAsJsonAndReturnsReply()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"Hi there!\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var reply = await client.ReplyAsync("hello");

        Assert.Equal("/reply", path);
        Assert.Contains("\"text\":\"hello\"", body);
        Assert.Equal("Hi there!", reply);
    }

    [Fact]
    public async Task SynthesizeAsync_ReturnsRawResponseBytes()
    {
        var expectedBytes = new byte[] { 0x52, 0x49, 0x46, 0x46 };
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(expectedBytes),
            };
        });
        var client = new ManaBackendClient(handler);

        var bytes = await client.SynthesizeAsync("hello");

        Assert.Equal("/synthesize", path);
        Assert.Equal(expectedBytes, bytes);
    }

    [Fact]
    public async Task TranscribePartialAsync_PostsToTranscribePartial()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"transcript\":\"hello ma\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var transcript = await client.TranscribePartialAsync(new byte[] { 1, 2, 3 }, CancellationToken.None);

        Assert.Equal("/transcribe-partial", path);
        Assert.Equal("hello ma", transcript);
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData("http://127.0.0.1:5005", true)]
    [InlineData("http://localhost:5005", true)]
    [InlineData("http://192.168.1.20:5005", false)]
    [InlineData("https://mana.example.com", false)]
    public void IsLocalBackend_OnlyForLoopback(string? baseUrl, bool expected)
    {
        Assert.Equal(expected, new ManaBackendClient(new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)), baseUrl).IsLocalBackend);
    }

    [Fact]
    public async Task TranscribeAsync_ThrowsOnNonSuccessStatus()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new ManaBackendClient(handler);

        await Assert.ThrowsAsync<HttpRequestException>(() => client.TranscribeAsync(new byte[] { 1 }));
    }

    [Fact]
    public async Task ReplyStreamAsync_OmitsTheImageFieldWhenNoneIsGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi"))
        {
        }

        Assert.DoesNotContain("image", body);
    }

    [Fact]
    public async Task ReplyStreamAsync_IncludesTheImageFieldWhenGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", image: "data:image/jpeg;base64,AAAA"))
        {
        }

        Assert.Contains("\"image\":\"data:image/jpeg;base64,AAAA\"", body);
    }

    [Fact]
    public async Task ReplyStreamAsync_IncludesTheImagesArrayWhenGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", images: new[] { "frame-1", "frame-2" }))
        {
        }

        Assert.Contains("\"images\":[\"frame-1\",\"frame-2\"]", body);
        Assert.DoesNotContain("\"image\":", body);
    }

    [Fact]
    public async Task ReplyStreamAsync_PrefersImagesOverImageWhenBothAreGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", image: "single-frame", images: new[] { "frame-1" }))
        {
        }

        Assert.Contains("\"images\":[\"frame-1\"]", body);
        Assert.DoesNotContain("single-frame", body);
    }

    [Fact]
    public async Task ReplyStreamAsync_FallsBackToImageWhenImagesIsEmpty()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", image: "single-frame", images: System.Array.Empty<string>()))
        {
        }

        Assert.Contains("\"image\":\"single-frame\"", body);
        Assert.DoesNotContain("\"images\":", body);
    }

    [Fact]
    public async Task ReadScreenAsync_PostsTheImageAndReturnsText()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"text\":\"a browser window\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var text = await client.ReadScreenAsync("data:image/jpeg;base64,AAAA");

        Assert.Equal("/screen/read", path);
        Assert.Contains("\"image\":\"data:image/jpeg;base64,AAAA\"", body);
        Assert.Equal("a browser window", text);
    }

    // #681: fake idle source (a fixed 1500s) -> the exact route/body
    // node-bot's /internal/idle-report reads.
    [Fact]
    public async Task ReportIdleAsync_PostsIdleSecondsToTheIdleReportRoute()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}") };
        });
        var client = new ManaBackendClient(handler);

        Assert.False(await client.ReportIdleAsync(1500));

        Assert.Equal("/internal/idle-report", path);
        Assert.Equal("{\"idleSeconds\":1500}", body);
    }

    // #697 part 1: the route and body node-bot's foreground.js reads.
    [Fact]
    public async Task ReportForegroundAsync_PostsAppAndTitleToTheForegroundReportRoute()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}") };
        });

        await new ManaBackendClient(handler).ReportForegroundAsync("chrome.exe", "Docs");

        Assert.Equal("/internal/foreground-report", path);
        Assert.Equal("{\"app\":\"chrome.exe\",\"title\":\"Docs\"}", body);
    }

    // #661: idleTriggered:true (Dream Mode's consolidation just started)
    // is what turns the avatar's Dreaming state on.
    [Fact]
    public async Task ReportIdleAsync_ReturnsWhetherDreamModeWasTriggered()
    {
        var handler = new FakeHttpMessageHandler(_ =>
            new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true,\"idleTriggered\":true}") });

        Assert.True(await new ManaBackendClient(handler).ReportIdleAsync(1500));
    }

    [Fact]
    public async Task ReplyStreamAsync_IncludesScreenTextInTheRequestBody()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", screenText: "a chat window is open"))
        {
        }

        Assert.Contains("\"screenText\":\"a chat window is open\"", body);
    }

    [Fact]
    public async Task ReplyStreamAsync_PostsToReplyStreamAndYieldsEventsInOrder()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            var ndjson =
                "{\"type\":\"sentence\",\"text\":\"Hello there.\"}\n" +
                "{\"type\":\"sentence\",\"text\":\"How can I help?\"}\n" +
                "{\"type\":\"final\",\"reply\":\"Hello there. How can I help?\",\"changed\":false}\n";
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(ndjson, Encoding.UTF8, "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        var events = new System.Collections.Generic.List<ReplyStreamEvent>();
        await foreach (var evt in client.ReplyStreamAsync("hi"))
        {
            events.Add(evt);
        }

        Assert.Equal("/reply/stream", path);
        Assert.Contains("\"text\":\"hi\"", body);
        Assert.Equal(3, events.Count);
        Assert.Equal("sentence", events[0].Type);
        Assert.Equal("Hello there.", events[0].Text);
        Assert.Equal("sentence", events[1].Type);
        Assert.Equal("How can I help?", events[1].Text);
        Assert.Equal("final", events[2].Type);
        Assert.Equal("Hello there. How can I help?", events[2].Reply);
        Assert.False(events[2].Changed);
    }

    [Fact]
    public async Task ReplyStreamAsync_ParsesErrorOnFinalEvent()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                "{\"type\":\"final\",\"error\":\"no local vision model available\"}\n",
                Encoding.UTF8,
                "application/x-ndjson"),
        });
        var client = new ManaBackendClient(handler);

        var events = new System.Collections.Generic.List<ReplyStreamEvent>();
        await foreach (var evt in client.ReplyStreamAsync("hi"))
        {
            events.Add(evt);
        }

        Assert.Single(events);
        Assert.Equal("no local vision model available", events[0].Error);
    }

    [Fact]
    public async Task ReplyStreamAsync_ThrowsOnAMalformedLineInsteadOfHangingOrSwallowingIt()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                "{\"type\":\"sentence\",\"text\":\"One.\"}\nnot json\n",
                Encoding.UTF8,
                "application/x-ndjson"),
        });
        var client = new ManaBackendClient(handler);

        async Task ConsumeAsync()
        {
            await foreach (var _ in client.ReplyStreamAsync("hi"))
            {
                // draining the enumerable is what triggers the parse of the malformed line
            }
        }

        // Utf8JsonReader throws JsonReaderException specifically for a
        // syntax error like this -- it derives from JsonException, so
        // ThrowsAnyAsync (not the exact-type ThrowsAsync) is the correct
        // assertion for "some JSON parse failure surfaces to the caller".
        await Assert.ThrowsAnyAsync<System.Text.Json.JsonException>(ConsumeAsync);
    }

    [Fact]
    public async Task ReplyStreamAsync_SkipsBlankLines()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                "{\"type\":\"sentence\",\"text\":\"One.\"}\n\n{\"type\":\"final\",\"reply\":\"One.\",\"changed\":false}\n",
                Encoding.UTF8,
                "application/x-ndjson"),
        });
        var client = new ManaBackendClient(handler);

        var events = new System.Collections.Generic.List<ReplyStreamEvent>();
        await foreach (var evt in client.ReplyStreamAsync("hi"))
        {
            events.Add(evt);
        }

        Assert.Equal(2, events.Count);
    }

    [Fact]
    public async Task ClassifyBargeInAsync_PostsToClassifyAndReturnsCategory()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"success\":true,\"input_length\":5,\"category\":\"amend\",\"reason\":\"matched_amend_keyword\"}",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var category = await client.ClassifyBargeInAsync("the other");

        Assert.Equal("/barge-in/classify", path);
        Assert.Contains("\"text\":\"the other\"", body);
        Assert.Equal("amend", category);
    }

    [Fact]
    public async Task ClassifyBargeInAsync_FallsBackToUnclassifiedOnNonSuccessStatus()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new ManaBackendClient(handler);

        var category = await client.ClassifyBargeInAsync("whatever");

        Assert.Equal("unclassified", category);
    }

    [Fact]
    public async Task ClassifyBargeInAsync_FallsBackToUnclassifiedWhenTheRequestThrows()
    {
        var handler = new FakeHttpMessageHandler(_ => throw new HttpRequestException("connection refused"));
        var client = new ManaBackendClient(handler);

        var category = await client.ClassifyBargeInAsync("whatever");

        Assert.Equal("unclassified", category);
    }

    [Fact]
    public async Task ClassifyBargeInAsync_FallsBackToUnclassifiedWhenTheCategoryFieldIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var category = await client.ClassifyBargeInAsync("whatever");

        Assert.Equal("unclassified", category);
    }

    [Fact]
    public async Task ClassifyBargeInAsync_FallsBackToUnclassifiedOnATimeout()
    {
        // A slow/hung backend surfaces as TaskCanceledException (what
        // HttpClient's own timeout throws) -- this method's own doc
        // comment promises it never throws, and its only caller
        // (VoiceLoop.ProcessTurnAsync) has no try/catch of its own around
        // this specific call, unlike every other backend call there.
        var handler = new FakeHttpMessageHandler(_ => throw new TaskCanceledException("the request timed out"));
        var client = new ManaBackendClient(handler);

        var category = await client.ClassifyBargeInAsync("whatever");

        Assert.Equal("unclassified", category);
    }

    [Fact]
    public async Task ReplyStreamAsync_OmitsSessionIdWhenNoneIsGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi"))
        {
        }

        Assert.DoesNotContain("sessionId", body);
    }

    [Fact]
    public async Task ReplyStreamAsync_IncludesSessionIdWhenGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", "abc-123"))
        {
        }

        Assert.Contains("\"sessionId\":\"abc-123\"", body);
    }

    // #681: the active preset only reaches the backend via this field.
    [Theory]
    [InlineData("preset-1", true)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public async Task ReplyStreamAsync_SendsPresetIdOnlyWhenSet(string? presetId, bool expected)
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n",
                    Encoding.UTF8,
                    "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        await foreach (var _ in client.ReplyStreamAsync("hi", presetId: presetId))
        {
        }

        Assert.Equal(expected, body!.Contains("\"presetId\":\"preset-1\""));
        Assert.Equal(expected, body.Contains("presetId"));
    }

    [Fact]
    public async Task GetSessionsAsync_ParsesTheSessionArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"sessions":[{"sessionId":"s1","name":"Chat about FFXIV","updatedAt":"2026-03-15T12:00:00.000Z"},{"sessionId":"s2","updatedAt":"2026-03-14T12:00:00.000Z"}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var sessions = await client.GetSessionsAsync();

        Assert.Equal(2, sessions.Count);
        Assert.Equal("s1", sessions[0].SessionId);
        Assert.Equal("Chat about FFXIV", sessions[0].Name);
        Assert.Equal("s2", sessions[1].SessionId);
        Assert.Null(sessions[1].Name);
    }

    [Fact]
    public async Task GetSessionsAsync_ParsesGoal()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"sessions":[{"sessionId":"s1","goal":"finish the raid"},{"sessionId":"s2"}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var sessions = await client.GetSessionsAsync();

        Assert.Equal("finish the raid", sessions[0].Goal);
        Assert.Null(sessions[1].Goal);
    }

    [Fact]
    public async Task GetSessionsAsync_ReturnsEmptyWhenTheSessionsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var sessions = await client.GetSessionsAsync();

        Assert.Empty(sessions);
    }

    [Fact]
    public async Task SearchSessionIdsAsync_SendsTheEscapedQueryAndReturnsTheMatchingIds()
    {
        string? requested = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            requested = request.RequestUri!.PathAndQuery;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"sessions":[{"sessionId":"s2","name":"Raid night"}],"query":"deploy & fix"}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });

        var ids = await new ManaBackendClient(handler).SearchSessionIdsAsync("deploy & fix");

        Assert.Equal("/sessions?q=deploy%20%26%20fix", requested);
        Assert.Equal(new[] { "s2" }, ids);
    }

    [Fact]
    public async Task SearchSessionIdsAsync_IsEmptyWhenTheBackendIgnoresTheQuery()
    {
        // An older backend answers GET /sessions?q= with every session and no `query`.
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"sessions":[{"sessionId":"s1"},{"sessionId":"s2"}]}""", Encoding.UTF8, "application/json"),
        });

        Assert.Empty(await new ManaBackendClient(handler).SearchSessionIdsAsync("deploy"));
    }

    [Fact]
    public async Task RenameSessionAsync_PatchesTheNameAndReturnsTrue()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"sessionId\":\"s1\",\"name\":\"New Name\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var renamed = await client.RenameSessionAsync("s1", "New Name");

        Assert.True(renamed);
        Assert.Equal("/sessions/s1", path);
        Assert.Equal("PATCH", method);
        Assert.Contains("\"name\":\"New Name\"", body);
    }

    [Fact]
    public async Task RenameSessionAsync_ReturnsFalseOn404InsteadOfThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var client = new ManaBackendClient(handler);

        var renamed = await client.RenameSessionAsync("missing", "New Name");

        Assert.False(renamed);
    }

    [Fact]
    public async Task DeleteSessionAsync_ReturnsTrueOnSuccess()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"deleted\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var deleted = await client.DeleteSessionAsync("s1");

        Assert.True(deleted);
        Assert.Equal("/sessions/s1", path);
        Assert.Equal("DELETE", method);
    }

    [Fact]
    public async Task DeleteSessionAsync_ReturnsFalseOn404InsteadOfThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var client = new ManaBackendClient(handler);

        var deleted = await client.DeleteSessionAsync("missing");

        Assert.False(deleted);
    }

    [Fact]
    public async Task SetSessionGoalAsync_PatchesTheGoalAndReturnsTrue()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"sessionId\":\"s1\",\"goal\":\"ship the feature\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var updated = await client.SetSessionGoalAsync("s1", "ship the feature");

        Assert.True(updated);
        Assert.Equal("/sessions/s1", path);
        Assert.Equal("PATCH", method);
        Assert.Contains("\"goal\":\"ship the feature\"", body);
    }

    [Fact]
    public async Task SetSessionGoalAsync_ReturnsFalseOn404InsteadOfThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var client = new ManaBackendClient(handler);

        var updated = await client.SetSessionGoalAsync("missing", "goal");

        Assert.False(updated);
    }

    [Fact]
    public async Task GetSessionDetailAsync_ParsesSummaryGoalAndTurns()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/sessions/s1", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"sessionId":"s1","goal":"finish the raid","summary":"Talked about FFXIV.","turns":[{"at":"t1","user":"hi","assistant":"hello"},{"at":"t2","user":"bye","assistant":"goodbye"}]}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var detail = await client.GetSessionDetailAsync("s1");

        Assert.NotNull(detail);
        Assert.Equal("finish the raid", detail!.Goal);
        Assert.Equal("Talked about FFXIV.", detail.Summary);
        Assert.Equal(2, detail.TotalTurnCount);
        Assert.Equal(2, detail.RecentTurns.Count);
        Assert.Equal("hi", detail.RecentTurns[0].User);
        Assert.Equal("goodbye", detail.RecentTurns[1].Assistant);
    }

    [Fact]
    public async Task GetSessionDetailAsync_TrimsToTheMostRecentTurns()
    {
        var turns = string.Join(",", Enumerable.Range(0, 25).Select(i => $$"""{"at":"t{{i}}","user":"u{{i}}","assistant":"a{{i}}"}"""));
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent($$"""{"sessionId":"s1","turns":[{{turns}}]}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var detail = await client.GetSessionDetailAsync("s1", recentTurnLimit: 20);

        Assert.NotNull(detail);
        Assert.Equal(25, detail!.TotalTurnCount);
        Assert.Equal(20, detail.RecentTurns.Count);
        Assert.Equal("u5", detail.RecentTurns[0].User);
        Assert.Equal("u24", detail.RecentTurns[^1].User);
    }

    [Fact]
    public async Task GetSessionDetailAsync_ReturnsNullOn404()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var client = new ManaBackendClient(handler);

        var detail = await client.GetSessionDetailAsync("missing");

        Assert.Null(detail);
    }

    [Fact]
    public async Task GetPromptCompositionAsync_ParsesTheContextMeterFields()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/prompt-composition/s1", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"blocks":[{"name":"system-prompt","chars":1600,"estTokens":400,"tokens":412},{"name":"related-facts","chars":40,"estTokens":10}],"countedWith":"estimate","totalTokens":422,"promptTokens":3205,"contextSize":16384,"percentUsed":19.6}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var composition = await client.GetPromptCompositionAsync("s1");

        Assert.NotNull(composition);
        Assert.Equal(412, composition!.Blocks[0].Tokens); // tokenizer count wins
        Assert.Equal(10, composition.Blocks[1].Tokens);    // estimate when uncounted
        Assert.Equal("estimate", composition.CountedWith);
        Assert.Equal(3205, composition.PromptTokens);
        Assert.Equal(16384, composition.ContextSize);
        Assert.Equal(19.6, composition.PercentUsed);
        Assert.Null(composition.UnattributedTokens);
    }

    [Fact]
    public async Task GetPromptCompositionAsync_ReturnsNullOn404()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        var client = new ManaBackendClient(handler);

        Assert.Null(await client.GetPromptCompositionAsync("default"));
    }

    [Fact]
    public async Task RenameSessionAsync_ThrowsOnNonSuccessStatusOtherThan404()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new ManaBackendClient(handler);

        await Assert.ThrowsAsync<HttpRequestException>(() => client.RenameSessionAsync("s1", "New Name"));
    }

    [Fact]
    public async Task DeleteSessionAsync_ThrowsOnNonSuccessStatusOtherThan404()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new ManaBackendClient(handler);

        await Assert.ThrowsAsync<HttpRequestException>(() => client.DeleteSessionAsync("s1"));
    }

    [Fact]
    public async Task ExportSessionAsync_ReturnsTheRawJsonlText()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"from\":\"human\",\"value\":\"hi\"}\n", Encoding.UTF8, "application/x-ndjson"),
            };
        });
        var client = new ManaBackendClient(handler);

        var jsonl = await client.ExportSessionAsync("s1");

        Assert.Equal("/sessions/s1/export", path);
        Assert.Equal("{\"from\":\"human\",\"value\":\"hi\"}\n", jsonl);
    }

    [Fact]
    public async Task ExportSessionAsync_PassesFormatAndInclusionFlagsInQuery()
    {
        string? query = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            query = request.RequestUri!.Query;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("# Chat\n", Encoding.UTF8, "text/markdown"),
            };
        });
        var client = new ManaBackendClient(handler);

        var md = await client.ExportSessionAsync("s1", "markdown", includeTools: true, includeThoughts: true);

        Assert.Contains("format=markdown", query);
        Assert.Contains("tools=1", query);
        Assert.Contains("thoughts=1", query);
        Assert.Equal("# Chat\n", md);
    }

    [Fact]
    public async Task GetPluginsAsync_FlattensTheCategoryGroupingIntoOneList()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"ok":true,"plugins":{"integrations":[{"key":"ffxiv","name":"FFXIV Market","description":"Market data","enabled":true}],"tools":[{"key":"stocks","name":"Stocks","enabled":false}]}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var plugins = await client.GetPluginsAsync();

        Assert.Equal(2, plugins.Count);
        var ffxiv = plugins.Single(p => p.Key == "ffxiv");
        Assert.Equal("FFXIV Market", ffxiv.Name);
        Assert.True(ffxiv.Enabled);
        Assert.False(plugins.Single(p => p.Key == "stocks").Enabled);
    }

    [Fact]
    public async Task GetPluginsAsync_ReturnsEmptyWhenThePluginsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var plugins = await client.GetPluginsAsync();

        Assert.Empty(plugins);
    }

    [Fact]
    public async Task SetPluginEnabledAsync_PostsToTheKeySpecificEndpoint()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetPluginEnabledAsync("ffxiv", false);

        Assert.Equal("/plugins/ffxiv/enabled", path);
        Assert.Equal("POST", method);
        Assert.Contains("\"enabled\":false", body);
    }

    [Fact]
    public async Task GetMemoryFactsAsync_ParsesTheFactList()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"ok":true,"facts":[{"key":"favorite-color","text":"User likes blue","status":"active"},{"key":"name","text":"Yuuzu","status":"active","pinned":true,"trust":"tentative"}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var facts = await client.GetMemoryFactsAsync();

        Assert.Equal(2, facts.Count);
        var fact = facts[0];
        Assert.Equal("favorite-color", fact.Key);
        Assert.Equal("User likes blue", fact.Text);
        Assert.Equal("active", fact.Status);
        Assert.False(fact.Pinned);
        Assert.True(facts[1].Pinned);
        Assert.Equal("", fact.Trust);
        Assert.Equal("tentative", facts[1].Trust);
    }

    [Fact]
    public async Task SetMemoryFactPinnedAsync_PostsThePinnedFlag()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetMemoryFactPinnedAsync("name", true);

        Assert.Equal("/admin/memory/facts/name/pin", path);
        Assert.Equal("{\"pinned\":true}", body);
    }

    // #698: standing intents carry a trigger and can be paused.
    [Fact]
    public async Task MemoryFacts_ParseTheTriggerAndPostThePausedFlag()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content?.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"ok":true,"facts":[{"key":"raid","text":"raid is Thursday 9pm","status":"active","trigger":"my static","paused":true}]}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var facts = await client.GetMemoryFactsAsync();
        Assert.Equal("my static", facts[0].Trigger);
        Assert.True(facts[0].Paused);

        await client.SetMemoryFactPausedAsync("raid", false);
        Assert.Equal("/admin/memory/facts/raid/pause", path);
        Assert.Equal("{\"paused\":false}", body);
    }

    // #935: the vault row in Settings > Memory Facts.
    [Fact]
    public async Task MemoryVaultStatus_IsReadAndSyncNowPosts()
    {
        var requests = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            requests.Add($"{request.Method} {request.RequestUri!.AbsolutePath}");
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"vaultDir":"D:\\vault","writable":true,"notes":12,"mode":"polling","lastSyncAt":"2026-09-30T10:00:00.000Z","error":null,"skipped":[{"file":"Facts/x.md","reason":"empty note"}]}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetMemoryVaultStatusAsync();
        Assert.Equal(@"D:\vault", status.VaultDir);
        Assert.Equal("polling", status.Mode);
        Assert.Equal(12, status.Notes);
        Assert.Equal(DateTimeOffset.Parse("2026-09-30T10:00:00Z"), status.LastSyncAt);
        Assert.Equal("Facts/x.md", Assert.Single(status.Skipped).File);
        await client.SyncMemoryVaultAsync();
        Assert.Equal(new[] { "GET /admin/memory/vault", "POST /admin/memory/vault/sync" }, requests);

        Assert.Equal(
            "Vault: D:\\vault -- file watcher down, checking every 60 s, 12 notes, last sync 90 s ago.\nSkipped 1: Facts/x.md (empty note)",
            SettingsPanel.DescribeVault(status, DateTimeOffset.Parse("2026-09-30T10:01:30Z")));
        Assert.StartsWith("Obsidian vault sync is off.", SettingsPanel.DescribeVault(new ManaVaultStatus(), DateTimeOffset.Now));
    }

    // Q29: Settings' Edit sends a PATCH with the text, plus the trigger for a reminder.
    [Fact]
    public async Task UpdateMemoryFactAsync_PatchesTextAndOptionalTrigger()
    {
        var requests = new List<(string Method, string Path, string Body)>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            requests.Add((request.Method.Method, request.RequestUri!.AbsolutePath, request.Content!.ReadAsStringAsync().GetAwaiter().GetResult()));
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}") };
        });
        var client = new ManaBackendClient(handler);

        await client.UpdateMemoryFactAsync("raid reminder", "raid is Friday", "my FC");
        await client.UpdateMemoryFactAsync("gpu", "RTX 5090");

        Assert.Equal(("PATCH", "/admin/memory/facts/raid%20reminder", "{\"text\":\"raid is Friday\",\"trigger\":\"my FC\"}"), requests[0]);
        Assert.Equal("{\"text\":\"RTX 5090\"}", requests[1].Body);
    }

    [Fact]
    public async Task GetMemoryFactsAsync_ReturnsEmptyWhenTheFactsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var facts = await client.GetMemoryFactsAsync();

        Assert.Empty(facts);
    }

    [Fact]
    public async Task ArchiveMemoryFactAsync_PostsToTheArchiveEndpoint()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.ArchiveMemoryFactAsync("favorite-color");

        Assert.Equal("/admin/memory/facts/favorite-color/archive", path);
    }

    [Fact]
    public async Task CreateMemoryFactAsync_PostsKeyTextAndOptionalTrigger()
    {
        var seen = new List<(string Method, string Path, string Body)>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            seen.Add((request.Method.Method, request.RequestUri!.AbsolutePath, request.Content!.ReadAsStringAsync().Result));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.CreateMemoryFactAsync("pet", "I have a cat");
        await client.CreateMemoryFactAsync("raid", "raid is Friday", "my static");

        Assert.Equal(("POST", "/admin/memory/facts", "{\"key\":\"pet\",\"text\":\"I have a cat\"}"), seen[0]);
        Assert.Equal("{\"key\":\"raid\",\"text\":\"raid is Friday\",\"trigger\":\"my static\"}", seen[1].Body);
    }

    [Fact]
    public async Task DeleteMemoryFactAsync_SendsADeleteToTheFactEndpoint()
    {
        string? method = null;
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            method = request.Method.Method;
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DeleteMemoryFactAsync("favorite-color");

        Assert.Equal("DELETE", method);
        Assert.Equal("/admin/memory/facts/favorite-color", path);
    }

    [Fact]
    public async Task ConfirmMemoryFactAsync_PostsToTheConfirmEndpoint()
    {
        string? path = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.ConfirmMemoryFactAsync("favorite-color");

        Assert.Equal("/admin/memory/facts/favorite-color/confirm", path);
    }

    [Fact]
    public async Task GetSkillsAsync_ParsesTheSkillIndex()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"skills":[{"name":"weather-check","description":"Checks the weather","status":"active"}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var skills = await client.GetSkillsAsync();

        var skill = Assert.Single(skills);
        Assert.Equal("weather-check", skill.Name);
        Assert.Equal("Checks the weather", skill.Description);
        Assert.Equal("active", skill.Status);
    }

    [Fact]
    public async Task GetSkillsAsync_ReturnsEmptyWhenTheSkillsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var skills = await client.GetSkillsAsync();

        Assert.Empty(skills);
    }

    // #664/Q20/Q21: Import folder posts the path; the imported-skills setting
    // is read and saved through /skill-settings.
    [Fact]
    public async Task ImportSkillFolderAndImportedSkillUse_UseTheirRoutes()
    {
        var requests = new List<(string Method, string Path, string? Body)>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            requests.Add((request.Method.Method, request.RequestUri!.AbsolutePath, request.Content?.ReadAsStringAsync().GetAwaiter().GetResult()));
            if (request.RequestUri!.AbsolutePath == "/skills/import" && requests.Count > 1)
            {
                return new HttpResponseMessage(HttpStatusCode.BadRequest) { Content = new StringContent("""{"error":"SKILL.md is required"}""") };
            }
            return new HttpResponseMessage(request.Method == HttpMethod.Post ? HttpStatusCode.Accepted : HttpStatusCode.OK)
            {
                Content = new StringContent("""{"status":"pending","importedSkillUse":"each"}"""),
            };
        });
        var client = new ManaBackendClient(handler);

        Assert.Null(await client.ImportSkillAsync(@"C:\skills\pdf"));
        Assert.Equal("SKILL.md is required", await client.ImportSkillAsync(@"C:\empty"));
        Assert.Equal("each", await client.GetImportedSkillUseAsync());
        await client.SetImportedSkillUseAsync("free");

        Assert.Equal(("POST", "/skills/import"), (requests[0].Method, requests[0].Path));
        Assert.Contains("pdf", requests[0].Body);
        Assert.Equal(("GET", "/skill-settings"), (requests[2].Method, requests[2].Path));
        Assert.Equal(("PUT", "/skill-settings", """{"importedSkillUse":"free"}"""), requests[3]);
    }

    // #664: a link is sent as {url}, a path as {path}.
    [Fact]
    public async Task ImportSkillAsync_SendsALinkAsUrl()
    {
        var bodies = new System.Collections.Generic.List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            bodies.Add(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent("{}") };
        });
        var client = new ManaBackendClient(handler);

        await client.ImportSkillAsync("https://github.com/o/skills/tree/main/weather");
        await client.ImportSkillAsync(@"C:\skills\weather.zip");

        Assert.Equal("""{"url":"https://github.com/o/skills/tree/main/weather"}""", bodies[0]);
        Assert.StartsWith("""{"path":""", bodies[1]);
    }

    [Fact]
    public async Task DeleteSkillAsync_SendsDeleteToTheNamedSkill()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"deleted\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DeleteSkillAsync("weather-check");

        Assert.Equal("/skills/weather-check", path);
        Assert.Equal("DELETE", method);
    }

    [Fact]
    public async Task GetToolApprovalModeAsync_ParsesTheMode()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"mode":"smart"}""", Encoding.UTF8, "application/json"),
        });

        Assert.Equal("smart", await new ManaBackendClient(handler).GetToolApprovalModeAsync());
    }

    [Fact]
    public async Task SetToolApprovalModeAsync_PostsTheMode()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"mode":"ask"}""", Encoding.UTF8, "application/json"),
            };
        });

        await new ManaBackendClient(handler).SetToolApprovalModeAsync("ask");

        Assert.Equal("/approvals/tool-mode", path);
        Assert.Equal("""{"mode":"ask"}""", body);
    }

    [Fact]
    public async Task GetPendingApprovalsAsync_ParsesThePendingList()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"pending":[{"id":"req-1","actionType":"skill-write","summary":"Create skill \"weather-check\""}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var pending = await client.GetPendingApprovalsAsync();

        var approval = Assert.Single(pending);
        Assert.Equal("req-1", approval.Id);
        Assert.Equal("skill-write", approval.ActionType);
    }

    [Fact]
    public async Task GetPendingWritesAsync_ListsOnlyUndecidedAgentRequestsWithASummary()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"ok":true,"pending":[{"id":"hook-ask-1","payload":{"kind":"hook-ask","tool":"file_write","reason":"Ask before touching package.json"},"approved":false,"rejected":false},{"id":"snapshot-restore-2","payload":{"snapshotId":"s9","kind":"file","summary":"Restore src/a.js"},"approved":false,"rejected":false},{"id":"a1b2","payload":{"path":"src/b.js","mode":"overwrite"},"approved":false,"rejected":false},{"id":"c3d4","payload":{"path":"src/c.js","mode":"overwrite","adversarialReview":{"verdict":"refuted","failingCase":"an empty list crashes it"}},"approved":false,"rejected":false},{"id":"done","payload":{"path":"x.js"},"approved":true,"rejected":false},{"id":"broken","payload":null,"approved":false,"rejected":false}]}""",
                Encoding.UTF8,
                "application/json"),
        });

        var writes = await new ManaBackendClient(handler).GetPendingWritesAsync();

        Assert.Equal(
            [("hook-ask-1", "hook ask", "Ask before touching package.json (file_write)"), ("snapshot-restore-2", "agent restore", "Restore src/a.js"), ("a1b2", "agent write", "overwrite src/b.js"), ("c3d4", "agent write", "overwrite src/c.js -- Mana's review found a way this breaks: an empty list crashes it")],
            writes.Select(w => (w.Id, w.Kind, w.Summary)));
    }

    [Fact]
    public async Task DecidePendingWriteAsync_PostsApproveOrReject()
    {
        var paths = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            paths.Add(request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}") };
        });
        var client = new ManaBackendClient(handler);

        await client.DecidePendingWriteAsync("hook-ask-1", approve: true);
        await client.DecidePendingWriteAsync("a1b2", approve: false);

        Assert.Equal(["/admin/pending-writes/hook-ask-1/approve", "/admin/pending-writes/a1b2/reject"], paths);
    }

    [Fact]
    public async Task GetPendingApprovalsAsync_ReturnsEmptyWhenThePendingKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var pending = await client.GetPendingApprovalsAsync();

        Assert.Empty(pending);
    }

    [Fact]
    public async Task DecideApprovalAsync_PostsTheDecision()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"status\":\"approved\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.DecideApprovalAsync("req-1", "allow-once");

        Assert.Equal("/approvals/req-1/decide", path);
        Assert.Contains("\"decision\":\"allow-once\"", body);
    }
    [Fact]
    public async Task GetDoctorResultAsync_ParsesSummaryAndChecksOn200()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"ok":true,"summary":{"pass":2,"warn":0,"fail":0},"checks":[{"id":"node-runtime","label":"Node runtime","status":"pass","message":"Node v20 is available."}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.GetDoctorResultAsync();

        Assert.True(result.Ok);
        Assert.Equal(2, result.Pass);
        Assert.Equal(0, result.Warn);
        Assert.Equal(0, result.Fail);
        var check = Assert.Single(result.Checks);
        Assert.Equal("node-runtime", check.Id);
        Assert.Equal("Node runtime", check.Label);
        Assert.Equal("pass", check.Status);
        Assert.Equal("Node v20 is available.", check.Message);
    }

    [Fact]
    public async Task GetDoctorResultAsync_ParsesTheResultBodyOn503InsteadOfThrowing()
    {
        // node-bot's /doctor returns 503 (not 200) specifically when it
        // found real problems -- still a fully-shaped, parseable result,
        // not a transport failure this method should throw on.
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
        {
            Content = new StringContent(
                """{"ok":false,"summary":{"pass":1,"warn":0,"fail":1},"checks":[{"id":"x","label":"X","status":"fail","message":"broken"}]}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.GetDoctorResultAsync();

        Assert.False(result.Ok);
        Assert.Equal(1, result.Fail);
    }

    [Fact]
    public async Task GetDoctorResultAsync_DefaultsCountsToZeroWhenSummaryIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"ok":true,"checks":[]}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.GetDoctorResultAsync();

        Assert.Equal(0, result.Pass);
        Assert.Equal(0, result.Warn);
        Assert.Equal(0, result.Fail);
    }

    [Fact]
    public async Task GetDoctorResultAsync_DefaultsToEmptyChecksWhenChecksIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"ok":true,"summary":{"pass":0,"warn":0,"fail":0}}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.GetDoctorResultAsync();

        Assert.Empty(result.Checks);
    }

    [Fact]
    public async Task GetDoctorResultAsync_ThrowsOn500()
    {
        // Distinct from 503: a 500 means the doctor run itself errored,
        // not "problems found" -- there's no fully-shaped result to parse.
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        var client = new ManaBackendClient(handler);

        await Assert.ThrowsAsync<HttpRequestException>(() => client.GetDoctorResultAsync());
    }
    [Fact]
    public async Task ReplyAsync_OmitsModelProfileWhenNoneIsGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"ok\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.ReplyAsync("hi");

        Assert.DoesNotContain("modelProfile", body);
    }

    [Fact]
    public async Task ReplyAsync_IncludesModelProfileWhenGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"reply\":\"ok\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.ReplyAsync("hi", "quality");

        Assert.Contains("\"modelProfile\":\"quality\"", body);
    }

    [Fact]
    public async Task ReplyAsync_TaskEndsUpCanceledNotFaultedWhenTheTokenIsCancelled()
    {
        // The riskiest runtime behavior CompareModeForm's Cancel button
        // depends on: an already-cancelled token must produce a Task in
        // the Canceled state (so DescribeOutcome's IsCanceled check
        // fires), not Faulted (which would show "Failed: ..." instead of
        // "Cancelled." to the user).
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var handler = new FakeHttpMessageHandler(_ => throw new TaskCanceledException());
        var client = new ManaBackendClient(handler);

        var task = client.ReplyAsync("hi", cancellationToken: cts.Token);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);

        Assert.True(task.IsCanceled);
        Assert.False(task.IsFaulted);
    }

    [Fact]
    public async Task GetModelStatusAsync_ParsesBrainAndVisionFields()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"activeProfile":"default","profiles":{},"selectedModelPath":"C:\\models\\a.gguf","brain":{"type":"openai_compatible","baseUrl":"https://api.openai.com/v1","model":"gpt-4o","hasApiKey":true},"vision":{"modelPath":"C:\\models\\v.gguf","mmprojPath":"C:\\models\\mmproj.gguf"}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetModelStatusAsync();

        Assert.Equal(@"C:\models\a.gguf", status.SelectedModelPath);
        Assert.Equal("openai_compatible", status.BrainType);
        Assert.Equal("https://api.openai.com/v1", status.BrainBaseUrl);
        Assert.Equal("gpt-4o", status.BrainModel);
        Assert.True(status.BrainHasApiKey);
        Assert.Equal(@"C:\models\v.gguf", status.VisionModelPath);
        Assert.Equal(@"C:\models\mmproj.gguf", status.VisionMmprojPath);
    }

    [Fact]
    public async Task GetModelStatusAsync_DefaultsBrainTypeToLocalWhenBrainIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetModelStatusAsync();

        Assert.Equal("local", status.BrainType);
        Assert.False(status.BrainHasApiKey);
        Assert.Null(status.SelectedModelPath);
    }

    [Fact]
    public async Task SetActiveProfileAsync_PostsTheProfileName()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetActiveProfileAsync("quality");

        Assert.Equal("/models/active-profile", path);
        Assert.Contains("\"profile\":\"quality\"", body);
    }

    [Fact]
    public async Task ScanForModelsAsync_ParsesFoundFilesAndTruncated()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"found":[{"path":"C:\\models\\a.gguf","name":"a.gguf","sizeBytes":123456}],"truncated":true,"dirsVisited":100}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.ScanForModelsAsync();

        var file = Assert.Single(result.Files);
        Assert.Equal(@"C:\models\a.gguf", file.Path);
        Assert.Equal(123456, file.SizeBytes);
        Assert.Null(file.Fit);
        Assert.True(result.Truncated);
    }

    [Fact]
    public async Task ScanForModelsAsync_ParsesFitAndToleratesANullSize()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"found":[{"path":"C:\\models\\a.gguf","name":"a.gguf","sizeBytes":123456,"fit":"slow"},{"path":"C:\\models\\b.gguf","name":"b.gguf","sizeBytes":null,"fit":null}],"truncated":false}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.ScanForModelsAsync();

        Assert.Equal(2, result.Files.Count);
        Assert.Equal("slow", result.Files[0].Fit);
        Assert.Equal(0, result.Files[1].SizeBytes);
        Assert.Null(result.Files[1].Fit);
    }

    [Fact]
    public async Task GetModelStatusAsync_ParsesTheHardwareRecommendation()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"recommendation":{"profile":"quality","label":"Quality","reason":"Detected ~15.9GB GPU VRAM","detected":{"vramMb":16303,"ramMb":32768}}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetModelStatusAsync();

        Assert.Equal("quality", status.RecommendedProfile);
    }

    [Theory]
    [InlineData("fits", "Fits")]
    [InlineData("slow", "May be slow")]
    [InlineData("wont_fit", "Won't fit")]
    public void ModelFitPill_MapsEachBackendFitValueToItsLabel(string fit, string expected)
    {
        Assert.Equal(expected, SettingsPanel.ModelFitPill(fit)?.Text);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("something-new")]
    public void ModelFitPill_DrawsNoPillForAnUnknownFit(string? fit)
    {
        Assert.Null(SettingsPanel.ModelFitPill(fit));
    }

    [Fact]
    public async Task GetLlamaBuildStatusAsync_ParsesCurrentBuildJobAndRollback()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"current":{"dir":"D:\\tools\\llama\\llama-b100-bin-win-cuda-12.4-x64","build":100,"variant":"bin-win-cuda-12.4-x64"},"currentError":null,"previous":"D:\\tools\\llama\\llama-b200-bin-win-cuda-12.4-x64","pendingVerification":false,"lastRollback":{"from":"D:\\tools\\llama\\llama-b200-bin-win-cuda-12.4-x64","to":"x","reason":"exited during startup","at":"t"},"job":{"state":"done","tag":"b200","step":"Switched to b200","error":null}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetLlamaBuildStatusAsync();

        Assert.Equal(100, status.CurrentBuild);
        Assert.Equal("bin-win-cuda-12.4-x64", status.CurrentVariant);
        Assert.NotNull(status.Previous);
        Assert.Equal("exited during startup", status.LastRollbackReason);
        Assert.Equal("done", status.JobState);
        Assert.Null(status.JobError);
    }

    [Fact]
    public async Task StartLlamaBuildUpdateAsync_SurfacesTheDigestMissingCodeAndSendsTheConfirmFlag()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Conflict)
            {
                Content = new StringContent("""{"error":"b200 has no published SHA-256 digest","code":"digest_missing"}""", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var result = await client.StartLlamaBuildUpdateAsync(allowMissingDigest: false);

        Assert.False(result.Ok);
        Assert.Equal("digest_missing", result.Code);
        Assert.Contains("no published SHA-256", result.Error);
        Assert.Contains("\"allowMissingDigest\":false", body);
    }

    [Fact]
    public async Task CheckLlamaBuildUpdateAsync_ParsesLatestAndAvailability()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"current":{"build":100},"latest":{"tag":"b200","digestAvailable":true},"updateAvailable":true}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var check = await client.CheckLlamaBuildUpdateAsync();

        Assert.Null(check.Error);
        Assert.Equal("b200", check.LatestTag);
        Assert.True(check.UpdateAvailable);
        Assert.True(check.DigestAvailable);
    }

    [Fact]
    public void DescribeLlamaBuild_ShowsTheMostRelevantEvent()
    {
        var baseStatus = new ManaLlamaBuildStatus { CurrentBuild = 100, CurrentVariant = "bin-win-cuda-12.4-x64" };
        Assert.Equal("Current build: b100 (bin-win-cuda-12.4-x64)", SettingsPanel.DescribeLlamaBuild(baseStatus));

        var running = new ManaLlamaBuildStatus { CurrentBuild = 100, CurrentVariant = "v", JobState = "running", JobTag = "b200", JobStep = "Downloading x.zip", LastRollbackFrom = @"D:\old" };
        Assert.EndsWith("Updating to b200: Downloading x.zip...", SettingsPanel.DescribeLlamaBuild(running));

        // An automatic rollback outranks the (earlier) finished update it undid.
        var rolledBack = new ManaLlamaBuildStatus { CurrentBuild = 100, CurrentVariant = "v", JobState = "done", JobTag = "b200", LastRollbackFrom = @"D:\tools\llama\llama-b200-x", LastRollbackReason = "crashed" };
        Assert.EndsWith("Rolled back automatically: llama-b200-x failed to start (crashed).", SettingsPanel.DescribeLlamaBuild(rolledBack));

        var unknown = new ManaLlamaBuildStatus { CurrentError = "Can't tell which build is active." };
        Assert.Equal("Current build: unknown. Can't tell which build is active.", SettingsPanel.DescribeLlamaBuild(unknown));
    }

    [Fact]
    public async Task SetModelPathAsync_PostsTheGivenPathOrNull()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetModelPathAsync(null);

        Assert.Contains("\"modelPath\":null", body);
    }

    [Fact]
    public async Task SetBrainSettingsAsync_PostsAllFields()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetBrainSettingsAsync("openai_compatible", "https://api.openai.com/v1", "sk-abc", "gpt-4o");

        Assert.Equal("/models/brain-provider", path);
        Assert.Contains("\"type\":\"openai_compatible\"", body);
        Assert.Contains("\"apiKey\":\"sk-abc\"", body);
    }

    [Fact]
    public async Task SetBrainSettingsAsync_OmitsApiKeyAsNullWhenNotGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetBrainSettingsAsync("local", "http://127.0.0.1:11434/v1", null, "");

        Assert.Contains("\"apiKey\":null", body);
    }

    [Fact]
    public async Task GetBrainProvidersAsync_ParsesTheBareArray()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """[{"id":"openai","label":"OpenAI","baseUrl":"https://api.openai.com/v1","needsKey":true},{"id":"ollama","label":"Ollama (local)","baseUrl":"http://127.0.0.1:11434/v1","needsKey":false}]""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var presets = await client.GetBrainProvidersAsync();

        Assert.Equal(2, presets.Count);
        Assert.Equal("OpenAI", presets[0].Label);
        Assert.True(presets[0].NeedsKey);
        Assert.False(presets[1].NeedsKey);
    }

    [Fact]
    public async Task TestBrainConnectionAsync_ParsesOkAndError()
    {
        var okHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json"),
        });
        var okClient = new ManaBackendClient(okHandler);
        var (ok, _) = await okClient.TestBrainConnectionAsync("http://127.0.0.1:11434/v1", null);
        Assert.True(ok);

        var failHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"ok\":false,\"error\":\"connection refused\"}", Encoding.UTF8, "application/json"),
        });
        var failClient = new ManaBackendClient(failHandler);
        var (failOk, error) = await failClient.TestBrainConnectionAsync("http://127.0.0.1:9/v1", null);
        Assert.False(failOk);
        Assert.Equal("connection refused", error);
    }

    [Fact]
    public async Task GetModelStatusAsync_ParsesLoadIntoVram()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"loadIntoVram":true}""", Encoding.UTF8, "application/json"),
        });
        Assert.True((await new ManaBackendClient(handler).GetModelStatusAsync()).LoadIntoVram);

        var missing = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        Assert.False((await new ManaBackendClient(missing).GetModelStatusAsync()).LoadIntoVram);
    }

    [Fact]
    public async Task SetLoadIntoVramAsync_PostsTheFlag()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetLoadIntoVramAsync(false);

        Assert.Equal("/models/load-into-vram", path);
        Assert.Equal("""{"loadIntoVram":false}""", body);
    }

    [Fact]
    public async Task SetVisionSettingsAsync_PostsBothPaths()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.SetVisionSettingsAsync("C:\\models\\v.gguf", "");

        Assert.Equal("/models/vision-path", path);
        Assert.Contains(@"""modelPath"":""C:\\models\\v.gguf""", body);
        Assert.Contains("\"mmprojPath\":\"\"", body);
    }

    [Fact]
    public async Task GetModelStatusAsync_ParsesActiveProfileAndProfiles()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """{"activeProfile":"default","profiles":{"default":{"label":"Default","available":true,"selectedModel":"C:\\models\\a.gguf"},"quality":{"label":"Quality","available":false}}}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetModelStatusAsync();

        Assert.Equal("default", status.ActiveProfile);
        Assert.Equal(2, status.Profiles.Count);
        Assert.Equal("Default", status.Profiles["default"].Label);
        Assert.True(status.Profiles["default"].Available);
        Assert.Equal(@"C:\models\a.gguf", status.Profiles["default"].SelectedModel);
        Assert.False(status.Profiles["quality"].Available);
        Assert.Null(status.Profiles["quality"].SelectedModel);
    }

    [Fact]
    public async Task GetModelStatusAsync_ReturnsEmptyProfilesWhenTheKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var status = await client.GetModelStatusAsync();

        Assert.Null(status.ActiveProfile);
        Assert.Empty(status.Profiles);
    }

    [Fact]
    public async Task GetProposalsAsync_ParsesTheProposalArray()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/editors/workspace/proposals", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"proposals":[{"id":"p1","status":"pending","relativePath":"src/main.js","summary":"refactor","hunkCount":2,"createdAt":"2026-03-15T12:00:00.000Z"}]}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var proposals = await client.GetProposalsAsync();

        Assert.Single(proposals);
        Assert.Equal("p1", proposals[0].Id);
        Assert.Equal("pending", proposals[0].Status);
        Assert.Equal(2, proposals[0].HunkCount);
    }

    [Fact]
    public async Task GetProposalsAsync_ReturnsEmptyWhenTheProposalsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var proposals = await client.GetProposalsAsync();

        Assert.Empty(proposals);
    }

    [Fact]
    public async Task GetProposalDetailAsync_ParsesHunksWithTheirLines()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/editors/workspace/proposals/p1", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """
                    {
                      "proposal": {
                        "id": "p1",
                        "status": "pending",
                        "relativePath": "src/main.js",
                        "summary": "refactor",
                        "hunks": [
                          {"id": "hunk-0", "oldStart": 1, "oldLines": 2, "newStart": 1, "newLines": 3, "lines": [" a", "-b", "+b2", "+c"]}
                        ]
                      }
                    }
                    """,
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var detail = await client.GetProposalDetailAsync("p1");

        Assert.NotNull(detail);
        Assert.Equal("p1", detail!.Id);
        Assert.Single(detail.Hunks);
        Assert.Equal("hunk-0", detail.Hunks[0].Id);
        Assert.Equal(1, detail.Hunks[0].OldStart);
        Assert.Equal(new[] { " a", "-b", "+b2", "+c" }, detail.Hunks[0].Lines);
    }

    // Q16 (#622): a refuted edit carries its failing case, and approving it
    // sends confirmRefuted only when the user said yes.
    [Fact]
    public async Task Proposals_ReadTheRefutedCaseAndSendConfirmRefutedOnlyWhenAsked()
    {
        var bodies = new List<string>();
        var handler = new FakeHttpMessageHandler(request =>
        {
            if (request.Method == HttpMethod.Get)
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"proposal":{"id":"p1","status":"pending","relativePath":"a.js","hunks":[],"adversarialReview":{"verdict":"refuted","failingCase":"n = 0","reason":""}}}""",
                        Encoding.UTF8,
                        "application/json"),
                };
            }
            bodies.Add(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("""{"proposal":{"id":"p1"}}""") };
        });
        var client = new ManaBackendClient(handler);

        Assert.Equal("n = 0", (await client.GetProposalDetailAsync("p1"))!.RefutedCase);
        await client.ApproveProposalAsync("p1", new[] { "hunk-0" });
        await client.ApproveProposalAsync("p1", new[] { "hunk-0" }, confirmRefuted: true);

        Assert.DoesNotContain("confirmRefuted", bodies[0]);
        Assert.Contains("\"confirmRefuted\":true", bodies[1]);
    }

    [Fact]
    public async Task GetProposalDetailAsync_ReturnsNullOn404()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound)
        {
            Content = new StringContent("""{"proposal":null,"error":"edit proposal not found"}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var detail = await client.GetProposalDetailAsync("missing");

        Assert.Null(detail);
    }

    [Fact]
    public async Task ApproveProposalAsync_PostsAcceptedHunkIdsAndReturnsApprovedOnSuccess()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"proposal":{"id":"p1","status":"applied"}}""", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var result = await client.ApproveProposalAsync("p1", new[] { "hunk-0", "hunk-1" });

        Assert.Equal("/editors/workspace/proposals/p1/approve", path);
        Assert.Contains("\"acceptedHunkIds\":[\"hunk-0\",\"hunk-1\"]", body);
        Assert.True(result.Approved);
    }

    [Fact]
    public async Task ApproveProposalAsync_ReturnsTheErrorOn400WithoutThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.BadRequest)
        {
            Content = new StringContent("""{"proposal":null,"error":"edit proposal is not pending"}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.ApproveProposalAsync("p1", new[] { "hunk-0" });

        Assert.False(result.Approved);
        Assert.Equal("edit proposal is not pending", result.Error);
    }

    [Fact]
    public async Task GetEditSnapshotsAsync_ParsesTheSnapshotArray()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/editors/workspace/snapshots", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"snapshots":[{"id":"s1","relativePath":"src/main.js","summary":"edited main.js","appliedAt":"2026-03-15T12:00:00.000Z"}]}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var snapshots = await client.GetEditSnapshotsAsync();

        Assert.Single(snapshots);
        Assert.Equal("s1", snapshots[0].Id);
        Assert.Equal("src/main.js", snapshots[0].RelativePath);
        Assert.Equal("edited main.js", snapshots[0].Summary);
    }

    [Fact]
    public async Task GetEditSnapshotsAsync_ReturnsEmptyWhenTheSnapshotsKeyIsMissing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var snapshots = await client.GetEditSnapshotsAsync();

        Assert.Empty(snapshots);
    }

    [Fact]
    public async Task RestoreEditSnapshotAsync_PostsConfirmStaleAndReturnsRestoredOnSuccess()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"restored":{"id":"s1","relativePath":"src/main.js","restoredAt":"now"}}""", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var result = await client.RestoreEditSnapshotAsync("s1");

        Assert.Equal("/editors/workspace/snapshots/s1/restore", path);
        Assert.Contains("\"confirmStale\":false", body);
        Assert.True(result.Restored);
        Assert.False(result.Stale);
    }

    [Fact]
    public async Task RestoreEditSnapshotAsync_ReturnsStaleOn409WithoutThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.Conflict)
        {
            Content = new StringContent(
                """{"restored":null,"stale":{"id":"s1","newerSnapshotId":"s2","newerAppliedAt":"2026-03-15T13:00:00.000Z"},"error":"snapshot is stale"}""",
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.RestoreEditSnapshotAsync("s1");

        Assert.False(result.Restored);
        Assert.True(result.Stale);
        Assert.Equal("2026-03-15T13:00:00.000Z", result.NewerAppliedAt);
        Assert.Equal("snapshot is stale", result.Error);
    }

    [Fact]
    public async Task RestoreEditSnapshotAsync_ReturnsTheErrorOn400WithoutThrowing()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.BadRequest)
        {
            Content = new StringContent("""{"restored":null,"error":"workspace file does not exist"}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var result = await client.RestoreEditSnapshotAsync("s1");

        Assert.False(result.Restored);
        Assert.False(result.Stale);
        Assert.Equal("workspace file does not exist", result.Error);
    }

    [Fact]
    public async Task RestoreEditSnapshotAsync_SendsConfirmStaleTrueWhenRequested()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"restored":{"id":"s1"}}""", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.RestoreEditSnapshotAsync("s1", confirmStale: true);

        Assert.Contains("\"confirmStale\":true", body);
    }

    [Fact]
    public async Task GetBrowserAutomationActivityAsync_ParsesTheLogAndScreenshot()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/browser-automation/activity", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """
                    {
                      "log": [{"action":"navigate","status":"ok","summary":"Navigating to https://example.com","at":"2026-01-01T00:00:00.000Z"}],
                      "screenshot": {"base64":"base64-jpeg-data","at":"2026-01-01T00:00:00.000Z"}
                    }
                    """,
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var activity = await client.GetBrowserAutomationActivityAsync();

        Assert.Single(activity.Log);
        Assert.Equal("navigate", activity.Log[0].Action);
        Assert.Equal("Navigating to https://example.com", activity.Log[0].Summary);
        Assert.Equal("base64-jpeg-data", activity.ScreenshotBase64);
    }

    [Fact]
    public async Task GetBrowserAutomationActivityAsync_ReturnsEmptyLogAndNullScreenshotBeforeAnythingHasHappened()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"log":[],"screenshot":null}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var activity = await client.GetBrowserAutomationActivityAsync();

        Assert.Empty(activity.Log);
        Assert.Null(activity.ScreenshotBase64);
    }

    [Fact]
    public async Task StreamBrowserAutomationActivityAsync_ParsesServerSentEvents()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/browser-automation/activity/stream", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    "data: {\"log\":[{\"action\":\"click\",\"status\":\"ok\",\"summary\":\"Clicked Continue\",\"at\":\"t2\"}],\"screenshot\":{\"base64\":\"live-frame\"},\"takeOver\":{\"active\":false},\"annotation\":{\"at\":\"t2\",\"selector\":\"#continue\",\"role\":\"button\",\"name\":\"Continue\",\"markup\":\"<button>Continue</button>\",\"rect\":{\"x\":1,\"y\":2,\"width\":3,\"height\":4,\"fallback\":true}}}\n\n",
                    Encoding.UTF8,
                    "text/event-stream"),
            };
        });
        var client = new ManaBackendClient(handler);
        var received = new List<ManaBrowserAutomationActivity>();

        await client.StreamBrowserAutomationActivityAsync(activity =>
        {
            received.Add(activity);
            return Task.CompletedTask;
        }, CancellationToken.None);

        Assert.Single(received);
        Assert.Equal("live-frame", received[0].ScreenshotBase64);
        Assert.False(received[0].TakenOver);
        Assert.Equal("Clicked Continue", received[0].Log.Single().Summary);
        Assert.Equal("Continue", received[0].Annotation?.Name);
        Assert.True(received[0].Annotation?.Fallback);
    }

    [Fact]
    public async Task StartResearchAsync_PostsTheQuestionAndReturnsTheJobId()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Accepted)
            {
                Content = new StringContent("{\"jobId\":\"job-1\",\"status\":\"running\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var jobId = await client.StartResearchAsync("what is FFXIV?");

        Assert.Equal("/research/start", path);
        Assert.Contains("\"question\":\"what is FFXIV?\"", body);
        Assert.DoesNotContain("sessionId", body);
        Assert.Equal("job-1", jobId);
    }

    [Fact]
    public async Task StartResearchAsync_IncludesSessionIdWhenGiven()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.Accepted)
            {
                Content = new StringContent("{\"jobId\":\"job-1\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.StartResearchAsync("question", sessionId: "s1");

        Assert.Contains("\"sessionId\":\"s1\"", body);
    }

    [Fact]
    public async Task StartResearchAsync_ThrowsWithTheServerDetailOnFailure()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
        {
            Content = new StringContent("Deep research is not configured", Encoding.UTF8, "text/plain"),
        });
        var client = new ManaBackendClient(handler);

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => client.StartResearchAsync("question"));
        Assert.Equal("Deep research is not configured", ex.Message);
    }

    [Fact]
    public async Task GetResearchJobAsync_ParsesARunningJobsProgressLabel()
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            Assert.Equal("/research/job-1", request.RequestUri!.AbsolutePath);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"status":"running","progress":{"step":"searching","label":"Searching the web..."}}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var job = await client.GetResearchJobAsync("job-1");

        Assert.Equal("running", job.Status);
        Assert.Equal("Searching the web...", job.ProgressLabel);
        Assert.Null(job.Result);
        Assert.Null(job.Error);
    }

    [Fact]
    public async Task GetResearchJobAsync_ParsesAFinishedJobsFullResult()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(
                """
                {
                  "status": "done",
                  "result": {
                    "report": "The findings.",
                    "sources": [{"index": 1, "title": "A Source", "url": "https://example.com", "readFailed": false}],
                    "subQueries": ["q1", "q2"],
                    "bounds": {"hitTimeLimit": true, "hitSourceLimit": false, "sourcesUsed": 4, "maxSources": 10, "elapsedMs": 30000}
                  }
                }
                """,
                Encoding.UTF8,
                "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var job = await client.GetResearchJobAsync("job-1");

        Assert.Equal("done", job.Status);
        Assert.NotNull(job.Result);
        Assert.Equal("The findings.", job.Result!.Report);
        Assert.Single(job.Result.Sources);
        Assert.Equal("A Source", job.Result.Sources[0].Title);
        Assert.Equal(new[] { "q1", "q2" }, job.Result.SubQueries);
        Assert.True(job.Result.Bounds!.HitTimeLimit);
        Assert.Equal(30000, job.Result.Bounds.ElapsedMs);
    }

    [Fact]
    public async Task GetResearchJobAsync_ParsesAnErroredJob()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"status":"error","error":"llama-server exploded"}""", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var job = await client.GetResearchJobAsync("job-1");

        Assert.Equal("error", job.Status);
        Assert.Equal("llama-server exploded", job.Error);
        Assert.Null(job.Result);
    }

    [Fact]
    public async Task CancelResearchJobAsync_PostsToTheCancelEndpoint()
    {
        string? path = null;
        string? method = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"status\":\"running\",\"cancelRequested\":true}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.CancelResearchJobAsync("job-1");

        Assert.Equal("/research/job-1/cancel", path);
        Assert.Equal("POST", method);
    }

    // #1336: Privacy and data management tests
    [Fact]
    public async Task ExportAllDataAsync_GetsExportZipBytes()
    {
        string? path = null;
        string? method = null;
        var fakeZip = new byte[] { 0x50, 0x4b, 0x03, 0x04, 0x01, 0x02 };
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(fakeZip),
            };
            response.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/zip");
            return response;
        });
        var client = new ManaBackendClient(handler);

        var result = await client.ExportAllDataAsync();

        Assert.Equal("/privacy/export-all", path);
        Assert.Equal("GET", method);
        Assert.Equal(fakeZip, result);
    }

    [Fact]
    public async Task DeleteAllDataAsync_PostsConfirmation()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true,\"deleted\":[\"chats\",\"memory\",\"vault\",\"voice\",\"cache-logs\"]}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var ok = await client.DeleteAllDataAsync("delete-everything");

        Assert.Equal("/privacy/delete-all", path);
        Assert.Equal("POST", method);
        Assert.Contains("delete-everything", body);
        Assert.True(ok);
    }

    [Fact]
    public async Task DeleteDataCategoryAsync_PostsCategoryAndConfirmation()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ok\":true,\"deleted\":[\"voice\"]}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var ok = await client.DeleteDataCategoryAsync("voice", "delete-voice");

        Assert.Equal("/privacy/delete/voice", path);
        Assert.Equal("POST", method);
        Assert.Contains("delete-voice", body);
        Assert.True(ok);
    }

    [Fact]
    public async Task InstallPluginAsync_PostsSourceTypeAndUrlOrPath_AndParsesResult()
    {
        string? path = null;
        string? method = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            method = request.Method.Method;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"success":true,"name":"cool-plugin","version":"1.2.0","description":"Handy add-on","path":"/plugins/cool-plugin"}""",
                    Encoding.UTF8,
                    "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        var result = await client.InstallPluginAsync("github", "https://github.com/owner/cool-plugin");

        Assert.Equal("/plugins/store/install", path);
        Assert.Equal("POST", method);
        Assert.Contains("\"sourceType\":\"github\"", body);
        Assert.Contains("https://github.com/owner/cool-plugin", body);
        Assert.True(result.Success);
        Assert.Equal("cool-plugin", result.Name);
        Assert.Equal("1.2.0", result.Version);
        Assert.Equal("Handy add-on", result.Description);
    }

    [Fact]
    public async Task InstallPluginAsync_ThrowsServerErrorMessage_OnFailure()
    {
        var handler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError)
        {
            Content = new StringContent("{\"error\":\"Install failed: invalid manifest\"}", Encoding.UTF8, "application/json"),
        });
        var client = new ManaBackendClient(handler);

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => client.InstallPluginAsync("local", @"C:\Users\me\bad-plugin"));

        Assert.Contains("invalid manifest", ex.Message);
    }

    [Fact]
    public async Task UninstallPluginAsync_PostsPluginName()
    {
        string? path = null;
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            path = request.RequestUri!.AbsolutePath;
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"success\":true,\"name\":\"cool-plugin\"}", Encoding.UTF8, "application/json"),
            };
        });
        var client = new ManaBackendClient(handler);

        await client.UninstallPluginAsync("cool-plugin");

        Assert.Equal("/plugins/store/uninstall", path);
        Assert.Contains("cool-plugin", body);
    }
}
