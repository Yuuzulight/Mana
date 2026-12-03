using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Mana.NativeLauncher;
using Velopack;
using Xunit;

namespace Mana.NativeLauncher.Tests;

public class VelopackUpdateServiceTests : IDisposable
{
    private readonly string tempDir;

    public VelopackUpdateServiceTests()
    {
        tempDir = Path.Combine(Path.GetTempPath(), $"mana-update-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
        catch
        {
            // Best-effort cleanup.
        }
    }

    private static UpdateInfo MakeUpdateInfo(string version = "1.0.1") =>
        new(
            new VelopackAsset
            {
                PackageId = "Mana",
                Version = SemanticVersion.Parse(version),
                Type = VelopackAssetType.Full,
                FileName = $"Mana-{version}-full.nupkg",
            },
            isDowngrade: false);

    private sealed class FakeVelopackClient : IVelopackClient
    {
        public bool IsInstalled { get; init; } = true;
        public string? CurrentVersion { get; init; } = "1.0.0";
        public UpdateInfo? NextUpdate { get; init; }
        public Exception? DownloadException { get; init; }
        public List<string> Events { get; } = [];
        public VelopackAsset? AppliedRelease { get; private set; }

        public Task<UpdateInfo?> CheckForUpdatesAsync() => Task.FromResult(NextUpdate);

        public Task DownloadUpdatesAsync(UpdateInfo info, Action<int>? onProgress = null)
        {
            Events.Add("download");
            if (DownloadException is not null)
            {
                throw DownloadException;
            }
            onProgress?.Invoke(50);
            onProgress?.Invoke(100);
            return Task.CompletedTask;
        }

        public void ApplyUpdatesAndRestart(VelopackAsset targetRelease)
        {
            Events.Add("apply");
            AppliedRelease = targetRelease;
        }
    }

    [Fact]
    public async Task DownloadAndApplyAsync_ExecutesInStrictOrder()
    {
        var client = new FakeVelopackClient();
        var service = new VelopackUpdateService(client);
        var info = MakeUpdateInfo("1.0.1");
        var progress = new List<int>();

        await service.DownloadAndApplyAsync(
            info,
            beforeRestartAsync: () =>
            {
                client.Events.Add("beforeRestart");
                return Task.CompletedTask;
            },
            onProgress: progress.Add);

        Assert.Equal(["download", "beforeRestart", "apply"], client.Events);
        Assert.Equal([50, 100], progress);
        Assert.Equal("1.0.1", client.AppliedRelease?.Version.ToString());
    }

    [Fact]
    public async Task DownloadAndApplyAsync_AbortsBeforeRestartAndApply_WhenDownloadFails()
    {
        var client = new FakeVelopackClient
        {
            DownloadException = new InvalidOperationException("network failure"),
        };
        var service = new VelopackUpdateService(client);
        var beforeRestartCalled = false;

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.DownloadAndApplyAsync(
                MakeUpdateInfo(),
                beforeRestartAsync: () =>
                {
                    beforeRestartCalled = true;
                    return Task.CompletedTask;
                }));

        Assert.Equal("network failure", ex.Message);
        Assert.False(beforeRestartCalled);
        Assert.Null(client.AppliedRelease);
        Assert.Equal(["download"], client.Events);
    }

    [Fact]
    public async Task DownloadAndApplyAsync_AbortsApply_WhenBeforeRestartThrows()
    {
        var client = new FakeVelopackClient();
        var service = new VelopackUpdateService(client);

        var ex = await Assert.ThrowsAsync<IOException>(() =>
            service.DownloadAndApplyAsync(
                MakeUpdateInfo(),
                beforeRestartAsync: () => throw new IOException("failed to stop child")));

        Assert.Equal("failed to stop child", ex.Message);
        Assert.Null(client.AppliedRelease);
        Assert.Equal(["download"], client.Events);
    }

    [Fact]
    public void SingleInstance_ReleaseHeld_AllowsImmediateSubsequentClaim()
    {
        var name = $"Mana.UpdateTests.{Guid.NewGuid():N}";
        var first = SingleInstance.Claim(name);
        Assert.NotNull(first);
        Assert.Null(SingleInstance.Claim(name));

        SingleInstance.ReleaseHeld(first);

        using var second = SingleInstance.Claim(name);
        Assert.NotNull(second);
    }

    [Fact]
    public void DetectKokoro_FollowsPrecedenceBundledThenUserVenvThenRepoVenv()
    {
        var appRoot = Path.Combine(tempDir, "installed-app");
        var localAppData = Path.Combine(tempDir, "localappdata");
        Directory.CreateDirectory(appRoot);
        File.WriteAllText(Path.Combine(appRoot, ManaPaths.InstalledMarkerFile), "1.0.0");

        Assert.Equal(KokoroEnvironmentKind.Missing, VoiceEnvironmentInstaller.DetectKokoro(appRoot, localAppData).Kind);

        var repoVenvPython = Path.Combine(appRoot, "tts-service", "venv", "Scripts", "python.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(repoVenvPython)!);
        File.WriteAllText(repoVenvPython, "stub");
        var repoStatus = VoiceEnvironmentInstaller.DetectKokoro(appRoot, localAppData);
        Assert.Equal(KokoroEnvironmentKind.RepoVenv, repoStatus.Kind);
        Assert.Equal(repoVenvPython, repoStatus.PythonPath);

        var userVenvPython = ManaPaths.KokoroVenvPythonPath(appRoot, localAppData);
        Directory.CreateDirectory(Path.GetDirectoryName(userVenvPython)!);
        File.WriteAllText(userVenvPython, "stub");
        var userStatus = VoiceEnvironmentInstaller.DetectKokoro(appRoot, localAppData);
        Assert.Equal(KokoroEnvironmentKind.UserVenv, userStatus.Kind);
        Assert.Equal(userVenvPython, userStatus.PythonPath);

        var bundledPython = ManaPaths.BundledKokoroPythonPath(appRoot);
        Directory.CreateDirectory(Path.GetDirectoryName(bundledPython)!);
        File.WriteAllText(bundledPython, "stub");
        var bundledStatus = VoiceEnvironmentInstaller.DetectKokoro(appRoot, localAppData);
        Assert.Equal(KokoroEnvironmentKind.BundledPortable, bundledStatus.Kind);
        Assert.Equal(bundledPython, bundledStatus.PythonPath);
    }

    [Fact]
    public async Task SetupKokoroAsync_ProvisionsUserVenvAndVerifiesImports()
    {
        var appRoot = Path.Combine(tempDir, "installed-app");
        var localAppData = Path.Combine(tempDir, "localappdata");
        Directory.CreateDirectory(Path.Combine(appRoot, "tts-service"));
        File.WriteAllText(Path.Combine(appRoot, ManaPaths.InstalledMarkerFile), "1.0.0");
        var reqPackaged = Path.Combine(appRoot, "tts-service", "requirements-packaged.txt");
        File.WriteAllText(reqPackaged, "kokoro-onnx==0.5.0\n");

        var expectedVenvDir = ManaPaths.KokoroVenvDirectory(appRoot, localAppData);
        var expectedVenvPython = ManaPaths.KokoroVenvPythonPath(appRoot, localAppData);
        var commands = new List<(string FileName, string Args)>();
        var progress = new List<string>();

        var result = await VoiceEnvironmentInstaller.SetupKokoroAsync(
            appRoot,
            localAppData,
            onProgress: progress.Add,
            runProcess: (fileName, args, _) =>
            {
                commands.Add((fileName, args));
                if (fileName == "py" && args.StartsWith("-3.12 -m venv", StringComparison.Ordinal))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(expectedVenvPython)!);
                    File.WriteAllText(expectedVenvPython, "stub");
                }
                return Task.FromResult((0, "ok"));
            });

        Assert.True(result.Success, result.Error);
        Assert.Equal(expectedVenvPython, result.PythonPath);
        Assert.Null(result.Error);
        Assert.Contains(commands, c => c.FileName == "py" && c.Args.Contains("-3.12 -m venv", StringComparison.Ordinal) && c.Args.Contains(expectedVenvDir, StringComparison.Ordinal));
        Assert.Contains(commands, c => c.FileName == expectedVenvPython && c.Args.Contains("pip install", StringComparison.Ordinal) && c.Args.Contains(reqPackaged, StringComparison.Ordinal));
        Assert.Contains(commands, c => c.FileName == expectedVenvPython && c.Args.Contains("import kokoro_onnx, fastapi, uvicorn", StringComparison.Ordinal));
        Assert.NotEmpty(progress);
    }

    [Fact]
    public async Task SetupKokoroAsync_ReturnsFriendlyError_WhenPythonIsMissing()
    {
        var appRoot = Path.Combine(tempDir, "installed-app");
        var localAppData = Path.Combine(tempDir, "localappdata");
        Directory.CreateDirectory(Path.Combine(appRoot, "tts-service"));
        File.WriteAllText(Path.Combine(appRoot, ManaPaths.InstalledMarkerFile), "1.0.0");
        File.WriteAllText(Path.Combine(appRoot, "tts-service", "requirements.txt"), "kokoro-onnx==0.5.0\n");

        var result = await VoiceEnvironmentInstaller.SetupKokoroAsync(
            appRoot,
            localAppData,
            runProcess: (_, _, _) => Task.FromResult((9009, "Python was not found")));

        Assert.False(result.Success);
        Assert.Null(result.PythonPath);
        Assert.Contains("Python 3.11+ was not found", result.Error);
    }

    [Fact]
    public async Task StopAllForUpdateAsync_DetachesBackendLogAndCompletesCleanly()
    {
        var appRoot = Path.Combine(tempDir, "installed-app");
        var localAppData = Path.Combine(tempDir, "localappdata");
        Directory.CreateDirectory(appRoot);
        File.WriteAllText(Path.Combine(appRoot, ManaPaths.InstalledMarkerFile), "1.0.0");

        using var manager = new ManaProcessManager(appRoot);
        var logFile = Path.Combine(localAppData, "logs", "backend.log");
        manager.BackendLog.StartFile(logFile);
        manager.BackendLog.Add("before update");
        Assert.True(File.Exists(logFile));

        var reported = new Dictionary<string, bool>();
        await manager.StopAllForUpdateAsync((key, stopped) => reported[key] = stopped);
        Assert.True(reported["backend"]);

        manager.BackendLog.Add("after detach");
        Assert.DoesNotContain("after detach", File.ReadAllText(logFile));
    }

    [Fact]
    public void ResolveVoiceVenvs_ChecksUserDataVenvsWhenInstalled()
    {
        var appRoot = Path.Combine(tempDir, "installed-app");
        var localAppData = Path.Combine(tempDir, "localappdata");
        Directory.CreateDirectory(appRoot);
        File.WriteAllText(Path.Combine(appRoot, ManaPaths.InstalledMarkerFile), "1.0.0");

        var qwenInstalled = ManaPaths.Qwen3TtsVenvPythonPath(appRoot, localAppData);
        var cosyInstalled = ManaPaths.CosyVoice3VenvPythonPath(appRoot, localAppData);
        Directory.CreateDirectory(Path.GetDirectoryName(qwenInstalled)!);
        Directory.CreateDirectory(Path.GetDirectoryName(cosyInstalled)!);
        File.WriteAllText(qwenInstalled, "stub");
        File.WriteAllText(cosyInstalled, "stub");

        using var manager = new ManaProcessManager(appRoot);
        Assert.Equal(qwenInstalled, manager.ResolveQwen3TtsPython(localAppData));
        Assert.Equal(cosyInstalled, manager.ResolveCosyVoice3Python(localAppData));
    }
}
