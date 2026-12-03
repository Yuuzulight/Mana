using System;
using System.Collections.Generic;
using System.IO;

namespace Mana.NativeLauncher;

// #692: separates read-only installed app binaries (Velopack / portable bundle)
// from writable user state (%LOCALAPPDATA%\Mana) while preserving the classic
// repo-checkout layout during local development.
internal static class ManaPaths
{
    public const string InstalledMarkerFile = ".installed";
    public const string EnvFileVar = "MANA_ENV_FILE";
    public const string UserDataDirVar = "MANA_USER_DATA_DIR";
    public const string ForceRepoLayoutVar = "MANA_FORCE_REPO_LAYOUT";

    public static string DefaultLocalAppDataRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mana");

    public static bool IsInstalledLayout(string rootDirectory, string? forceRepoEnv = null)
    {
        var force = forceRepoEnv ?? Environment.GetEnvironmentVariable(ForceRepoLayoutVar);
        if (string.Equals(force, "1", StringComparison.Ordinal))
        {
            return false;
        }

        if (File.Exists(Path.Combine(rootDirectory, InstalledMarkerFile)))
        {
            return true;
        }

        return !Directory.Exists(Path.Combine(rootDirectory, ".git"));
    }

    public static string UserDataDirectory(string rootDirectory, string? overrideEnv = null, string? localAppDataRoot = null)
    {
        var configured = overrideEnv ?? Environment.GetEnvironmentVariable(UserDataDirVar);
        if (!string.IsNullOrWhiteSpace(configured))
        {
            return configured;
        }

        return IsInstalledLayout(rootDirectory)
            ? (localAppDataRoot ?? DefaultLocalAppDataRoot)
            : rootDirectory;
    }

    public static string EnvFilePath(string rootDirectory, string? overrideEnv = null, string? localAppDataRoot = null)
    {
        var explicitEnvFile = Environment.GetEnvironmentVariable(EnvFileVar);
        if (!string.IsNullOrWhiteSpace(explicitEnvFile))
        {
            return explicitEnvFile;
        }

        var hasUserDirOverride = !string.IsNullOrWhiteSpace(overrideEnv ?? Environment.GetEnvironmentVariable(UserDataDirVar));
        if (hasUserDirOverride || IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserDataDirectory(rootDirectory, overrideEnv, localAppDataRoot), "mana.env");
        }

        return Path.Combine(rootDirectory, "node-bot", ".env");
    }

    public static string ErrorLogPath(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserDataDirectory(rootDirectory, localAppDataRoot: localAppDataRoot), "logs", "launcher-errors.log");
        }

        return Path.Combine(rootDirectory, "node-bot", "data", "logs", "launcher-errors.log");
    }

    public static string BackendLogPath(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserDataDirectory(rootDirectory, localAppDataRoot: localAppDataRoot), "logs", "backend.log");
        }

        return Path.Combine(rootDirectory, "node-bot", "data", "logs", "backend.log");
    }

    public static string NodeExecutablePath(string rootDirectory)
    {
        foreach (var candidate in new[]
        {
            Path.Combine(rootDirectory, "node_bin", "node.exe"),
            Path.Combine(rootDirectory, "node-bin", "node.exe"),
        })
        {
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }

        return "node";
    }

    public static string UserAvatarsDirectory(string? localAppDataRoot = null) =>
        Path.Combine(localAppDataRoot ?? DefaultLocalAppDataRoot, "avatars");

    public static string UserCubismCorePath(string? localAppDataRoot = null) =>
        Path.Combine(localAppDataRoot ?? DefaultLocalAppDataRoot, "native", "cubism-core", "Live2DCubismCore.dll");

    public static string UserModelsDirectory(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserDataDirectory(rootDirectory, localAppDataRoot: localAppDataRoot), "models");
        }

        return Path.Combine(rootDirectory, "tools");
    }

    public static string UserVenvsDirectory(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserDataDirectory(rootDirectory, localAppDataRoot: localAppDataRoot), "venvs");
        }

        return rootDirectory;
    }

    public static string KokoroVenvDirectory(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserVenvsDirectory(rootDirectory, localAppDataRoot), "kokoro");
        }

        return Path.Combine(rootDirectory, "tts-service", "venv");
    }

    public static string BundledKokoroPythonPath(string rootDirectory) =>
        Path.Combine(rootDirectory, "portable-python", "tts-service", "python.exe");

    public static string KokoroVenvPythonPath(string rootDirectory, string? localAppDataRoot = null) =>
        Path.Combine(KokoroVenvDirectory(rootDirectory, localAppDataRoot), "Scripts", "python.exe");

    public static string Qwen3TtsVenvPythonPath(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserVenvsDirectory(rootDirectory, localAppDataRoot), "qwen3-tts", "Scripts", "python.exe");
        }

        return Path.Combine(rootDirectory, "tools", "qwen3-tts", ".venv", "Scripts", "python.exe");
    }

    public static string CosyVoice3VenvPythonPath(string rootDirectory, string? localAppDataRoot = null)
    {
        if (IsInstalledLayout(rootDirectory))
        {
            return Path.Combine(UserVenvsDirectory(rootDirectory, localAppDataRoot), "cosyvoice3", "Scripts", "python.exe");
        }

        return Path.Combine(rootDirectory, "tools", "cosyvoice", ".venv", "Scripts", "python.exe");
    }

    public static IReadOnlyDictionary<string, string> BuildBackendDataDirEnv(string userDataRoot)
    {
        var dataRoot = Path.Combine(userDataRoot, "node-bot-data");
        return new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["MANA_ACP_MEMORY_DIR"] = Path.Combine(dataRoot, "acp-memory"),
            ["MANA_PRESETS_DIR"] = Path.Combine(dataRoot, "presets"),
            ["MANA_AUTH_DIR"] = dataRoot,
            ["MOBILE_MEMORY_DIR"] = Path.Combine(dataRoot, "mobile-memory"),
            ["MANA_JOB_APPLICATIONS_DIR"] = Path.Combine(dataRoot, "job-applications"),
            ["MANA_MOBILE_DEVICES_DIR"] = dataRoot,
            ["MANA_PENDING_WRITES_DIR"] = Path.Combine(dataRoot, "pending_writes"),
            ["MANA_TALK_BUDGET_DIR"] = dataRoot,
            ["MANA_PLUGIN_SETTINGS_DIR"] = dataRoot,
            ["MANA_PROJECTS_DIR"] = Path.Combine(dataRoot, "projects"),
            ["MANA_MODEL_SETTINGS_DIR"] = dataRoot,
            ["MANA_USER_DATA_DIR"] = userDataRoot,
        };
    }
}
