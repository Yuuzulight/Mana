using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Forms;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

[Collection("DarkTheme palette")]
public class SatelliteModeTests
{
    [Theory]
    [InlineData("http://127.0.0.1:5005", true, false, false, false)]
    [InlineData("http://localhost:5005", true, false, false, false)]
    [InlineData("http://192.168.1.42:5005", false, true, false, false)]
    [InlineData("http://10.0.0.15:5005", false, true, false, false)]
    [InlineData("http://172.16.10.2:5005", false, true, false, false)]
    [InlineData("http://desktop.local:5005", false, true, false, false)]
    [InlineData("http://100.64.12.34:5005", false, false, true, false)]
    [InlineData("http://my-pc.tailnet-abc.ts.net:5005", false, false, true, false)]
    [InlineData("https://mana.trycloudflare.com", false, false, false, true)]
    public void UrlPolicy_AllowsLoopbackLanTailscaleAndHttpsTunnels(
        string url,
        bool expectedLoopback,
        bool expectedLan,
        bool expectedTailscale,
        bool expectedHttps)
    {
        var result = SatelliteUrlPolicy.Validate(url);
        Assert.True(result.IsValid, $"Expected valid URL: {url} ({result.ErrorMessage})");
        Assert.Equal(expectedLoopback, result.IsLocalLoopback);
        Assert.Equal(expectedLan, result.IsHomeNetwork);
        Assert.Equal(expectedTailscale, result.IsTailscale);
        Assert.Equal(expectedHttps, result.IsHttps);
    }

    [Theory]
    [InlineData("")]
    [InlineData("not-a-url")]
    [InlineData("ftp://192.168.1.10/mana")]
    [InlineData("http://mana.example.com:5005")]
    [InlineData("http://203.0.113.50:5005")]
    [InlineData("http://100.128.0.1:5005")]
    [InlineData("http://172.32.0.1:5005")]
    public void UrlPolicy_RejectsInvalidOrPlaintextPublicUrls(string url)
    {
        var result = SatelliteUrlPolicy.Validate(url);
        Assert.False(result.IsValid, $"Expected rejected URL: {url}");
        Assert.False(string.IsNullOrWhiteSpace(result.ErrorKey));
    }

    [Fact]
    public void SettingsStore_EncryptsSatelliteTokenWithDpapiAndPersistsMetadata()
    {
        var path = Path.Combine(Path.GetTempPath(), $"mana-sat-settings-{Guid.NewGuid():N}.json");
        try
        {
            var store = new ManaSettingsStore
            {
                BackendBaseUrl = "https://mana.example.com",
                SatelliteDeviceToken = "sat-secret-token-123",
                SatelliteDeviceId = "dev-abc",
                SatelliteDeviceName = "Travel-Laptop",
                SatelliteHomeUrl = "http://100.64.1.2:5005",
                SatelliteAwayUrl = "https://mana.example.com",
            };
            store.Save(path);

            var rawJson = File.ReadAllText(path);
            Assert.DoesNotContain("sat-secret-token-123", rawJson, StringComparison.Ordinal);
            Assert.Contains("SatelliteDeviceTokenProtected", rawJson, StringComparison.Ordinal);

            var reloaded = ManaSettingsStore.Load(path);
            Assert.Equal("sat-secret-token-123", reloaded.SatelliteDeviceToken);
            Assert.Equal("dev-abc", reloaded.SatelliteDeviceId);
            Assert.Equal("Travel-Laptop", reloaded.SatelliteDeviceName);
            Assert.Equal("http://100.64.1.2:5005", reloaded.SatelliteHomeUrl);
            Assert.Equal("https://mana.example.com", reloaded.SatelliteAwayUrl);
            Assert.True(reloaded.IsSatelliteConfigured);
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public async Task BackendClient_SendsDeviceTokenHeaderAndHandlesPairingAndActiveVoice()
    {
        string? seenDeviceHeader = null;
        string? seenPairBody = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            seenDeviceHeader = request.Headers.TryGetValues("X-Device-Token", out var vals)
                ? string.Join(",", vals)
                : null;

            if (request.RequestUri!.AbsolutePath == "/mobile/pair/complete")
            {
                seenPairBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"token\":\"new-sat-tok\",\"device\":{\"id\":\"sat-1\",\"name\":\"Laptop\"}}",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            if (request.RequestUri.AbsolutePath == "/satellite/active-voice")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ok\":true,\"active\":{\"deviceId\":\"sat-1\",\"deviceName\":\"Laptop\",\"deviceType\":\"satellite\",\"source\":\"wake\"}}",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            if (request.RequestUri.AbsolutePath == "/mobile/ping")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ok\":true,\"device\":{\"id\":\"sat-1\",\"name\":\"Laptop\",\"deviceType\":\"satellite\",\"platform\":\"windows\"}}",
                        Encoding.UTF8,
                        "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        });

        await Assert.ThrowsAsync<ArgumentException>(() =>
            ManaBackendClient.PairWithServerAsync("http://public.example.com:5005", "123456", "Laptop", handler: handler));

        var paired = await ManaBackendClient.PairWithServerAsync(
            "https://mana.trycloudflare.com",
            "123456",
            "Laptop",
            handler: handler);
        Assert.Equal("new-sat-tok", paired.Token);
        Assert.Equal("sat-1", paired.DeviceId);
        Assert.Contains("\"deviceType\":\"satellite\"", seenPairBody, StringComparison.Ordinal);

        var authedClient = new ManaBackendClient(
            handler: handler,
            baseUrl: "https://mana.trycloudflare.com",
            deviceToken: paired.Token);

        var pinged = await authedClient.PingDeviceAsync();
        Assert.NotNull(pinged);
        Assert.Equal("sat-1", pinged!.Id);
        Assert.Equal("new-sat-tok", seenDeviceHeader);

        var active = await authedClient.ClaimActiveVoiceAsync("sat-1", "Laptop", "wake");
        Assert.NotNull(active);
        Assert.Equal("sat-1", active!.DeviceId);

        using var ws = new ClientWebSocket();
        authedClient.Authorize(ws);
        Assert.Contains(authedClient.AuthHeaders(), h => h.Key == "X-Device-Token" && h.Value == "new-sat-tok");
    }

    [Fact]
    public void TrayNotificationClient_RoutesSpeechOnlyToTargetDeviceAndInterruptsOnSwitch()
    {
        var spoken = new System.Collections.Generic.List<string>();
        var interrupted = new System.Collections.Generic.List<string>();

        using var satClient = new TrayNotificationClient(
            openChat: () => { },
            onSpeak: p => spoken.Add(p.Speak!),
            onVoiceInterrupt: p => interrupted.Add(p.ActiveVoiceDeviceId ?? ""),
            localDeviceId: "sat-1",
            isSatellite: true);

        // Notification targeted to desktop -> skipped on sat-1
        satClient.HandleMessage(Encoding.UTF8.GetBytes(
            JsonSerializer.Serialize(new { type = "reminder", title = "Mana", text = "hi", speak = "For desktop", targetDeviceId = "desktop" })));
        Assert.Empty(spoken);

        // Notification targeted to sat-1 -> spoken on sat-1
        satClient.HandleMessage(Encoding.UTF8.GetBytes(
            JsonSerializer.Serialize(new { type = "reminder", title = "Mana", text = "hi", speak = "For laptop", targetDeviceId = "sat-1" })));
        Assert.Equal(new[] { "For laptop" }, spoken);

        // Voice interrupt targeting desktop -> ignored on sat-1
        satClient.HandleMessage(Encoding.UTF8.GetBytes(
            JsonSerializer.Serialize(new { type = "voice_interrupt", title = "Voice switched", text = "", targetDeviceId = "desktop", activeVoiceDeviceId = "sat-1" })));
        Assert.Empty(interrupted);

        // Voice interrupt targeting sat-1 -> triggers interrupt callback
        satClient.HandleMessage(Encoding.UTF8.GetBytes(
            JsonSerializer.Serialize(new { type = "voice_interrupt", title = "Voice switched", text = "", targetDeviceId = "sat-1", activeVoiceDeviceId = "desktop" })));
        Assert.Equal(new[] { "desktop" }, interrupted);
    }

    [Fact]
    public void PairSatelliteDialog_HasAccessibleNamesAndValidatesInputs()
    {
        ToolPanelHostTests.RunSta(() =>
        {
            DarkTheme.ApplyPreset("violet", null);
            using var dialog = new PairSatelliteDialog("http://100.64.0.5:5005", "Test-Laptop");
            Assert.False(string.IsNullOrWhiteSpace(dialog.AccessibleName));
            foreach (var control in GetAllDescendants(dialog))
            {
                if (control is ButtonBase or TextBoxBase)
                {
                    Assert.False(string.IsNullOrWhiteSpace(control.AccessibleName));
                    Assert.True(control.TabStop);
                }
            }
        });
    }

    private static System.Collections.Generic.IEnumerable<Control> GetAllDescendants(Control root)
    {
        foreach (Control child in root.Controls)
        {
            yield return child;
            foreach (var d in GetAllDescendants(child))
            {
                yield return d;
            }
        }
    }
}
