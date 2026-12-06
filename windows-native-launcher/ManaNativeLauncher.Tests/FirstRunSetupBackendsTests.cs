using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

[Collection("DarkTheme palette")]
public sealed class FirstRunSetupBackendsTests
{
    private static Task RunStaAsync(Func<Task> body)
    {
        Exception? error = null;
        var tcs = new TaskCompletionSource();
        var thread = new Thread(() =>
        {
            try
            {
                SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
                var task = body();
                while (!task.IsCompleted)
                {
                    Application.DoEvents();
                    Thread.Sleep(5);
                }
                task.GetAwaiter().GetResult();
                tcs.SetResult();
            }
            catch (Exception ex)
            {
                error = ex;
                tcs.SetResult();
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        return tcs.Task.ContinueWith(_ =>
        {
            thread.Join();
            if (error is not null)
            {
                ExceptionDispatchInfo.Capture(error).Throw();
            }
        });
    }

    private static HttpResponseMessage JsonResponse(object payload, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status)
        {
            Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
        };

    private static object MissingBackendsPayload(bool withDetectedModel = false) => new
    {
        ok = true,
        hardware = new
        {
            gpu = new { vendor = "nvidia", name = "NVIDIA GeForce RTX 4070", vramMb = 12288, cuda = true, sharedMemory = false },
            ramMb = 32768,
            recommendedTier = "quality",
            recommendedReason = "12GB VRAM fits quality tier.",
            recommendedLlamaVariant = "cuda",
            recommendedLlamaBuildVariant = "bin-win-cuda-12.4-x64",
        },
        backends = new
        {
            llama = new
            {
                id = "llama",
                label = "llama.cpp",
                installed = false,
                status = "missing",
                variant = "cuda",
                offer = new
                {
                    target = "llama",
                    id = "llama-cuda",
                    kind = "llama",
                    tier = "cuda",
                    label = "llama.cpp b13030 (CUDA)",
                    filename = "llama-b13030-bin-win-cuda-12.4-x64.zip",
                    sizeBytes = 375836016L,
                    sha256 = new string('a', 64),
                    digestAvailable = true,
                    tag = "b13030",
                },
            },
            gguf = new
            {
                id = "gguf",
                label = "Chat GGUF Model",
                installed = false,
                status = withDetectedModel ? "detected" : "missing",
                recommendedTier = "quality",
                offer = new
                {
                    target = "gguf",
                    id = "gguf-quality",
                    kind = "gguf",
                    tier = "quality",
                    label = "Qwen3 8B (Q4_K_M, High Quality)",
                    filename = "Qwen3-8B-Q4_K_M.gguf",
                    url = "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf",
                    sizeBytes = 5027783488L,
                    sha256 = "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785",
                    digestAvailable = true,
                },
                bestDetected = withDetectedModel
                    ? new
                    {
                        path = @"C:\Users\Test\.lmstudio\models\Qwen3-4B-Q4_K_M.gguf",
                        name = "Qwen3-4B-Q4_K_M.gguf",
                        sizeBytes = 2497280256L,
                        source = "LM Studio",
                        fit = "fits",
                    }
                    : null,
            },
            whisper = new
            {
                id = "whisper",
                label = "Whisper Speech-to-Text",
                installed = false,
                status = "missing",
                binInstalled = false,
                modelInstalled = false,
                binOffer = new
                {
                    target = "whisper-bin",
                    id = "whisper-bin-cuda",
                    kind = "whisper-bin",
                    tier = "cuda",
                    label = "whisper.cpp b5907 Windows CUDA 12.4 x64",
                    filename = "whisper-bin-win-cuda-12.4.0-x64.zip",
                    sizeBytes = 735571214L,
                    sha256 = "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039",
                    digestAvailable = true,
                },
                modelOffer = new
                {
                    target = "whisper-model",
                    id = "whisper-model-turbo",
                    kind = "whisper-model",
                    tier = "cuda",
                    label = "Whisper Large-v3-Turbo Q5_0 (CUDA Recommended)",
                    filename = "ggml-large-v3-turbo-q5_0.bin",
                    sizeBytes = 574041195L,
                    sha256 = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
                    digestAvailable = true,
                },
            },
        },
        detectedModels = withDetectedModel
            ? new object[]
            {
                new
                {
                    path = @"C:\Users\Test\.lmstudio\models\Qwen3-4B-Q4_K_M.gguf",
                    name = "Qwen3-4B-Q4_K_M.gguf",
                    sizeBytes = 2497280256L,
                    source = "LM Studio",
                    fit = "fits",
                },
            }
            : Array.Empty<object>(),
        externalBackends = withDetectedModel
            ? new object[]
            {
                new
                {
                    id = "ollama",
                    label = "Ollama",
                    kind = "openai_compatible",
                    baseUrl = "http://127.0.0.1:11434/v1",
                    installed = true,
                    running = true,
                    detectedPath = @"C:\Users\Test\.ollama",
                    models = new[] { "qwen3:4b" },
                },
            }
            : Array.Empty<object>(),
        offers = Array.Empty<object>(),
        activeInstalls = new { },
    };

    private static object AllReadyBackendsPayload() => new
    {
        ok = true,
        hardware = new
        {
            gpu = new { vendor = "nvidia", name = "NVIDIA GeForce RTX 4070", vramMb = 12288, cuda = true, sharedMemory = false },
            ramMb = 32768,
            recommendedTier = "quality",
            recommendedLlamaVariant = "cuda",
        },
        backends = new
        {
            llama = new
            {
                id = "llama",
                label = "llama.cpp",
                installed = true,
                status = "ready",
                path = @"D:\Mana\tools\llama\llama-b13030-bin-win-cuda-12.4-x64\llama-server.exe",
                variant = "cuda",
            },
            gguf = new
            {
                id = "gguf",
                label = "Chat GGUF Model",
                installed = true,
                status = "ready",
                configuredPath = @"D:\Mana\tools\llama\gguf-models\Qwen3-8B-Q4_K_M.gguf",
                recommendedTier = "quality",
            },
            whisper = new
            {
                id = "whisper",
                label = "Whisper Speech-to-Text",
                installed = true,
                status = "ready",
                binInstalled = true,
                modelInstalled = true,
                binPath = @"D:\Mana\tools\whisper\whisper-cli.exe",
                modelPath = @"D:\Mana\tools\whisper\models\ggml-large-v3-turbo-q5_0.bin",
            },
        },
        detectedModels = Array.Empty<object>(),
        externalBackends = Array.Empty<object>(),
        offers = Array.Empty<object>(),
        activeInstalls = new { },
    };

    [Fact]
    public async Task ManaBackendClient_ParsesSetupBackendsInstallAndConfigureDetected()
    {
        string? lastBody = null;
        string? lastPath = null;
        var client = new ManaBackendClient(new FakeHttpMessageHandler(req =>
        {
            lastPath = req.RequestUri?.AbsolutePath;
            if (req.Content is not null)
            {
                lastBody = req.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            }

            return lastPath switch
            {
                "/setup/backends" => JsonResponse(MissingBackendsPayload(withDetectedModel: true)),
                "/setup/backends/install" => JsonResponse(new
                {
                    ok = true,
                    started = true,
                    target = "gguf",
                    modelId = "gguf-quality",
                    tier = "quality",
                }, HttpStatusCode.Accepted),
                "/setup/backends/configure-detected" => JsonResponse(new
                {
                    ok = true,
                    kind = "gguf",
                    path = @"C:\Users\Test\.lmstudio\models\Qwen3-4B-Q4_K_M.gguf",
                }),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound),
            };
        }));

        var report = await client.GetSetupBackendsAsync();
        Assert.Equal("NVIDIA GeForce RTX 4070", report.GpuName);
        Assert.Equal(12288, report.GpuVramMb);
        Assert.True(report.GpuCuda);
        Assert.Equal("quality", report.RecommendedTier);
        Assert.Equal("cuda", report.RecommendedLlamaVariant);
        Assert.False(report.Llama.Installed);
        Assert.Equal("b13030", report.Llama.Offer?.Tag);
        Assert.Equal("Qwen3-8B-Q4_K_M.gguf", report.Gguf.Offer?.Filename);
        Assert.Equal("Qwen3-4B-Q4_K_M.gguf", report.Gguf.BestDetected?.Name);
        Assert.Single(report.DetectedModels);
        Assert.Single(report.ExternalBackends);
        Assert.True(report.ExternalBackends[0].Running);

        var installRes = await client.InstallSetupBackendAsync("gguf", "quality", "gguf-quality", background: true);
        Assert.True(installRes.Ok);
        Assert.True(installRes.Started);
        Assert.Equal("gguf", installRes.Target);
        Assert.Contains("\"target\":\"gguf\"", lastBody);

        var cfgRes = await client.ConfigureDetectedBackendAsync("gguf", @"C:\Users\Test\.lmstudio\models\Qwen3-4B-Q4_K_M.gguf");
        Assert.True(cfgRes.Ok);
        Assert.Equal("gguf", cfgRes.Kind);
        Assert.Contains("Qwen3-4B-Q4_K_M.gguf", cfgRes.Path);
    }

    [Fact]
    public async Task ManaBackendClient_InstallSetupBackendAsync_SurfacesConflictError()
    {
        var client = new ManaBackendClient(new FakeHttpMessageHandler(_ =>
            JsonResponse(new { ok = false, code = "busy", error = "An install for gguf is already running." }, HttpStatusCode.Conflict)));

        var res = await client.InstallSetupBackendAsync("gguf");
        Assert.False(res.Ok);
        Assert.Equal("busy", res.Code);
        Assert.Contains("already running", res.Error);
    }

    [Fact]
    public async Task FirstRunWizardForm_DisplaysDetectedHardwareOffersAndHandlesActions()
    {
        var installedCalls = new List<string>();
        var configuredPaths = new List<string>();
        var allReady = false;

        var client = new ManaBackendClient(new FakeHttpMessageHandler(req =>
        {
            var path = req.RequestUri?.AbsolutePath;
            var body = req.Content is not null ? req.Content.ReadAsStringAsync().GetAwaiter().GetResult() : "";
            switch (path)
            {
                case "/setup/backends":
                    return JsonResponse(allReady ? AllReadyBackendsPayload() : MissingBackendsPayload(withDetectedModel: true));
                case "/setup/backends/install":
                {
                    using var doc = JsonDocument.Parse(body);
                    var target = doc.RootElement.GetProperty("target").GetString() ?? "";
                    installedCalls.Add(target);
                    if (target == "whisper-model") allReady = true;
                    return JsonResponse(new { ok = true, started = false, target });
                }
                case "/setup/backends/configure-detected":
                {
                    using var doc = JsonDocument.Parse(body);
                    configuredPaths.Add(doc.RootElement.GetProperty("path").GetString() ?? "");
                    return JsonResponse(new { ok = true, kind = "gguf", path = configuredPaths[^1] });
                }
                case "/doctor":
                    return JsonResponse(new
                    {
                        ok = true,
                        summary = new { pass = 2, warn = 0, fail = 0 },
                        checks = new[]
                        {
                            new { id = "whisper-config", label = "Whisper", status = allReady ? "pass" : "warn", message = "ok" },
                            new { id = "tts-services", label = "TTS", status = "pass", message = "ok" },
                        },
                    });
                default:
                    return new HttpResponseMessage(HttpStatusCode.NotFound);
            }
        }));

        await RunStaAsync(async () =>
        {
            DarkTheme.ApplyPreset("violet", null);
            var tempRoot = Path.Combine(Path.GetTempPath(), "mana-wizard-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempRoot);
            try
            {
                using var form = new FirstRunWizardForm(tempRoot, client)
                {
                    StartPosition = FormStartPosition.Manual,
                    Location = new System.Drawing.Point(-32000, -32000),
                    ShowInTaskbar = false,
                };
                form.Show();
                await form.RefreshStatusAsync();

                // Verify accessible names on every offer button
                Assert.False(string.IsNullOrWhiteSpace(form.InstallLlamaButton.AccessibleName));
                Assert.False(string.IsNullOrWhiteSpace(form.DownloadModelButton.AccessibleName));
                Assert.False(string.IsNullOrWhiteSpace(form.UseDetectedModelButton.AccessibleName));
                Assert.False(string.IsNullOrWhiteSpace(form.DownloadWhisperButton.AccessibleName));

                // Missing backends -> offers visible & enabled; hardware & external info shown
                Assert.Contains("RTX 4070", form.HardwareSummaryLabel.Text);
                Assert.Contains("quality", form.HardwareSummaryLabel.Text);
                Assert.True(form.InstallLlamaButton.Visible);
                Assert.True(form.InstallLlamaButton.Enabled);
                Assert.True(form.DownloadModelButton.Visible);
                Assert.True(form.UseDetectedModelButton.Visible);
                Assert.True(form.DownloadWhisperButton.Visible);
                Assert.True(form.ExternalBackendsLabel.Visible);
                Assert.Contains("Ollama", form.ExternalBackendsLabel.Text);

                // Trigger actions
                await form.InstallLlamaAsync();
                await form.DownloadRecommendedModelAsync();
                await form.UseDetectedModelAsync();
                await form.DownloadWhisperAsync();

                Assert.Contains("llama", installedCalls);
                Assert.Contains("gguf", installedCalls);
                Assert.Contains("whisper-bin", installedCalls);
                Assert.Contains("whisper-model", installedCalls);
                Assert.Single(configuredPaths);
                Assert.Contains("Qwen3-4B-Q4_K_M.gguf", configuredPaths[0]);

                // After allReady = true and RefreshStatusAsync(), offer buttons are hidden
                Assert.False(form.InstallLlamaButton.Visible);
                Assert.False(form.DownloadModelButton.Visible);
                Assert.False(form.UseDetectedModelButton.Visible);
                Assert.False(form.DownloadWhisperButton.Visible);
                Assert.Contains("Ready", form.LlamaStatusLabel.Text, StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                Directory.Delete(tempRoot, recursive: true);
            }
        });
    }
}
