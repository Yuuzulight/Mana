using System;
using System.IO;
using System.Threading.Tasks;
using Mana.NativeLauncher.Live2D;
using Xunit;

namespace Mana.NativeLauncher.Tests;

public class ManaPathsTests : IDisposable
{
    private readonly string tempDir;

    public ManaPathsTests()
    {
        tempDir = Path.Combine(Path.GetTempPath(), $"mana-paths-test-{Guid.NewGuid():N}");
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

    [Fact]
    public void IsInstalledLayout_DetectsRepoVsInstalledMarkerAndGitDir()
    {
        var repoDir = Path.Combine(tempDir, "repo");
        Directory.CreateDirectory(Path.Combine(repoDir, ".git"));
        Assert.False(ManaPaths.IsInstalledLayout(repoDir, forceRepoEnv: ""));

        var installedByMarker = Path.Combine(tempDir, "installed-marker");
        Directory.CreateDirectory(installedByMarker);
        Directory.CreateDirectory(Path.Combine(installedByMarker, ".git"));
        File.WriteAllText(Path.Combine(installedByMarker, ManaPaths.InstalledMarkerFile), "1.0.0");
        Assert.True(ManaPaths.IsInstalledLayout(installedByMarker, forceRepoEnv: ""));
        Assert.False(ManaPaths.IsInstalledLayout(installedByMarker, forceRepoEnv: "1"));

        var installedNoGit = Path.Combine(tempDir, "installed-nogit");
        Directory.CreateDirectory(installedNoGit);
        Assert.True(ManaPaths.IsInstalledLayout(installedNoGit, forceRepoEnv: ""));
    }

    [Fact]
    public void EnvAndLogPaths_UseRepoLayoutInCheckoutAndAppDataWhenInstalled()
    {
        var repoDir = Path.Combine(tempDir, "repo");
        Directory.CreateDirectory(Path.Combine(repoDir, ".git"));
        var localAppData = Path.Combine(tempDir, "localappdata");

        Assert.Equal(repoDir, ManaPaths.UserDataDirectory(repoDir, overrideEnv: "", localAppDataRoot: localAppData));
        Assert.Equal(Path.Combine(repoDir, "node-bot", "data", "logs", "launcher-errors.log"), ManaPaths.ErrorLogPath(repoDir, localAppData));
        Assert.Equal(Path.Combine(repoDir, "node-bot", "data", "logs", "backend.log"), ManaPaths.BackendLogPath(repoDir, localAppData));
        Assert.Equal(Path.Combine(repoDir, "tools"), ManaPaths.UserModelsDirectory(repoDir, localAppData));

        var installedDir = Path.Combine(tempDir, "installed");
        Directory.CreateDirectory(installedDir);
        File.WriteAllText(Path.Combine(installedDir, ManaPaths.InstalledMarkerFile), "1.0.0");

        Assert.Equal(localAppData, ManaPaths.UserDataDirectory(installedDir, overrideEnv: "", localAppDataRoot: localAppData));
        Assert.Equal(Path.Combine(localAppData, "logs", "launcher-errors.log"), ManaPaths.ErrorLogPath(installedDir, localAppData));
        Assert.Equal(Path.Combine(localAppData, "logs", "backend.log"), ManaPaths.BackendLogPath(installedDir, localAppData));
        Assert.Equal(Path.Combine(localAppData, "models"), ManaPaths.UserModelsDirectory(installedDir, localAppData));
        Assert.Equal(Path.Combine(localAppData, "mana.env"), ManaPaths.EnvFilePath(installedDir, overrideEnv: "", localAppDataRoot: localAppData));
    }

    [Fact]
    public void VoiceVenvAndBundledPythonPaths_SeparateInstalledVenvsFromRepoCheckouts()
    {
        var repoDir = Path.Combine(tempDir, "repo-voice");
        Directory.CreateDirectory(Path.Combine(repoDir, ".git"));
        var localAppData = Path.Combine(tempDir, "localappdata-voice");

        var prevUserDataEnv = Environment.GetEnvironmentVariable(ManaPaths.UserDataDirVar);
        try
        {
            Environment.SetEnvironmentVariable(ManaPaths.UserDataDirVar, null);

            Assert.Equal(repoDir, ManaPaths.UserVenvsDirectory(repoDir, localAppData));
            Assert.Equal(Path.Combine(repoDir, "tts-service", "venv"), ManaPaths.KokoroVenvDirectory(repoDir, localAppData));
            Assert.Equal(Path.Combine(repoDir, "tts-service", "venv", "Scripts", "python.exe"), ManaPaths.KokoroVenvPythonPath(repoDir, localAppData));
            Assert.Equal(Path.Combine(repoDir, "tools", "qwen3-tts", ".venv", "Scripts", "python.exe"), ManaPaths.Qwen3TtsVenvPythonPath(repoDir, localAppData));
            Assert.Equal(Path.Combine(repoDir, "tools", "cosyvoice", ".venv", "Scripts", "python.exe"), ManaPaths.CosyVoice3VenvPythonPath(repoDir, localAppData));
            Assert.Equal(Path.Combine(repoDir, "portable-python", "tts-service", "python.exe"), ManaPaths.BundledKokoroPythonPath(repoDir));

            var installedDir = Path.Combine(tempDir, "installed-voice");
            Directory.CreateDirectory(installedDir);
            File.WriteAllText(Path.Combine(installedDir, ManaPaths.InstalledMarkerFile), "1.0.0");

            var expectedVenvs = Path.Combine(localAppData, "venvs");
            Assert.Equal(expectedVenvs, ManaPaths.UserVenvsDirectory(installedDir, localAppData));
            Assert.Equal(Path.Combine(expectedVenvs, "kokoro"), ManaPaths.KokoroVenvDirectory(installedDir, localAppData));
            Assert.Equal(Path.Combine(expectedVenvs, "kokoro", "Scripts", "python.exe"), ManaPaths.KokoroVenvPythonPath(installedDir, localAppData));
            Assert.Equal(Path.Combine(expectedVenvs, "qwen3-tts", "Scripts", "python.exe"), ManaPaths.Qwen3TtsVenvPythonPath(installedDir, localAppData));
            Assert.Equal(Path.Combine(expectedVenvs, "cosyvoice3", "Scripts", "python.exe"), ManaPaths.CosyVoice3VenvPythonPath(installedDir, localAppData));
            Assert.Equal(Path.Combine(installedDir, "portable-python", "tts-service", "python.exe"), ManaPaths.BundledKokoroPythonPath(installedDir));
        }
        finally
        {
            Environment.SetEnvironmentVariable(ManaPaths.UserDataDirVar, prevUserDataEnv);
        }
    }

    [Fact]
    public void NodeExecutablePath_PrefersBundledNodeBinBeforeSystemPath()
    {
        var appDir = Path.Combine(tempDir, "app");
        Directory.CreateDirectory(appDir);
        Assert.Equal("node", ManaPaths.NodeExecutablePath(appDir));

        var dashBin = Path.Combine(appDir, "node-bin", "node.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(dashBin)!);
        File.WriteAllText(dashBin, "stub");
        Assert.Equal(dashBin, ManaPaths.NodeExecutablePath(appDir));

        var underscoreBin = Path.Combine(appDir, "node_bin", "node.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(underscoreBin)!);
        File.WriteAllText(underscoreBin, "stub");
        Assert.Equal(underscoreBin, ManaPaths.NodeExecutablePath(appDir));
    }

    [Fact]
    public void BuildBackendDataDirEnv_MapsAllStoreVariables()
    {
        var userData = Path.Combine(tempDir, "userdata");
        var env = ManaPaths.BuildBackendDataDirEnv(userData);
        var dataRoot = Path.Combine(userData, "node-bot-data");

        Assert.Equal(userData, env[ManaPaths.UserDataDirVar]);
        Assert.Equal(Path.Combine(dataRoot, "acp-memory"), env["MANA_ACP_MEMORY_DIR"]);
        Assert.Equal(Path.Combine(dataRoot, "presets"), env["MANA_PRESETS_DIR"]);
        Assert.Equal(dataRoot, env["MANA_AUTH_DIR"]);
        Assert.Equal(Path.Combine(dataRoot, "mobile-memory"), env["MOBILE_MEMORY_DIR"]);
        Assert.Equal(Path.Combine(dataRoot, "job-applications"), env["MANA_JOB_APPLICATIONS_DIR"]);
        Assert.Equal(dataRoot, env["MANA_MOBILE_DEVICES_DIR"]);
        Assert.Equal(Path.Combine(dataRoot, "pending_writes"), env["MANA_PENDING_WRITES_DIR"]);
        Assert.Equal(dataRoot, env["MANA_TALK_BUDGET_DIR"]);
        Assert.Equal(dataRoot, env["MANA_PLUGIN_SETTINGS_DIR"]);
        Assert.Equal(Path.Combine(dataRoot, "projects"), env["MANA_PROJECTS_DIR"]);
        Assert.Equal(dataRoot, env["MANA_MODEL_SETTINGS_DIR"]);
    }

    [Fact]
    public void CubismModelAndCore_CheckUserDataDirectoryWhenPopulated()
    {
        var root = Path.Combine(tempDir, "root");
        var userAvatars = Path.Combine(tempDir, "avatars");
        var userAppData = Path.Combine(tempDir, "appdata");
        Directory.CreateDirectory(root);
        Directory.CreateDirectory(Path.Combine(userAvatars, "deepseek-chan"));

        var userModel = Path.Combine(userAvatars, "deepseek-chan", "fish.model3.json");
        File.WriteAllText(userModel, "{}");

        Assert.Equal(userModel, CubismModelLocator.Find(root, explicitPath: null, userAvatarsDirectory: userAvatars));

        var userCore = ManaPaths.UserCubismCorePath(userAppData);
        Directory.CreateDirectory(Path.GetDirectoryName(userCore)!);
        File.WriteAllText(userCore, "stub");
        Assert.Equal(userCore, CubismCoreLibrary.ResolveDllPath(root, localAppDataRoot: userAppData));
    }

    [Fact]
    public async Task VelopackUpdateService_DegradesSafelyWhenUnpackagedOrDisabled()
    {
        Assert.False(VelopackUpdateService.IsEnabled("0"));
        Assert.True(VelopackUpdateService.IsEnabled("1"));

        var service = new VelopackUpdateService("https://github.com/Yuuzulight/Mana", includePrerelease: false);
        Assert.False(service.IsInstalled);

        var check = await service.CheckForUpdatesAsync();
        Assert.False(check.UpdateAvailable);
    }
}
