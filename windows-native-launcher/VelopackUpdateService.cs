using System;
using System.IO;
using System.Threading.Tasks;
using Velopack;
using Velopack.Sources;

namespace Mana.NativeLauncher;

internal sealed record VelopackCheckResult(
    bool UpdateAvailable,
    string? TargetVersion,
    string? Error,
    UpdateInfo? Info = null);

// #692: Velopack auto-update client for packaged public installs.
// Safe no-op (IsInstalled == false) when running from a repo checkout or
// when MANA_AUTO_UPDATE_ENABLED=0 is set.
internal sealed class VelopackUpdateService
{
    public const string DefaultRepoUrl = "https://github.com/Yuuzulight/Mana";
    public const string AutoUpdateEnabledEnvVar = "MANA_AUTO_UPDATE_ENABLED";
    public const string RepoUrlEnvVar = "MANA_UPDATE_REPO_URL";
    public const string PrereleaseEnvVar = "MANA_UPDATE_PRERELEASE";

    private readonly UpdateManager? manager;

    public VelopackUpdateService(string? repoUrl = null, bool? includePrerelease = null)
    {
        if (!IsEnabled())
        {
            return;
        }

        var url = (repoUrl ?? Environment.GetEnvironmentVariable(RepoUrlEnvVar) ?? DefaultRepoUrl).Trim();
        var prerelease = includePrerelease ?? string.Equals(
            Environment.GetEnvironmentVariable(PrereleaseEnvVar),
            "1",
            StringComparison.Ordinal);

        try
        {
            IUpdateSource source = IsLocalPathOrFileUri(url)
                ? new SimpleFileSource(new DirectoryInfo(LocalPathFrom(url)))
                : new GithubSource(url, accessToken: null, prerelease: prerelease);
            manager = new UpdateManager(source);
        }
        catch
        {
            // Malformed custom URL or unsupported unpackaged environment; degrade to off.
            manager = null;
        }
    }

    public static bool IsEnabled(string? envValue = null) =>
        !string.Equals(envValue ?? Environment.GetEnvironmentVariable(AutoUpdateEnabledEnvVar), "0", StringComparison.Ordinal);

    public bool IsInstalled => manager?.IsInstalled ?? false;

    public string? CurrentVersion => manager?.CurrentVersion?.ToString();

    public async Task<VelopackCheckResult> CheckForUpdatesAsync()
    {
        if (!IsEnabled())
        {
            return new VelopackCheckResult(false, null, "Auto-update is disabled (MANA_AUTO_UPDATE_ENABLED=0).");
        }
        if (manager is null || !manager.IsInstalled)
        {
            return new VelopackCheckResult(false, null, "Running outside an installed Velopack package.");
        }

        try
        {
            var info = await manager.CheckForUpdatesAsync();
            if (info is null)
            {
                return new VelopackCheckResult(false, null, null);
            }
            return new VelopackCheckResult(true, info.TargetFullRelease.Version.ToString(), null, info);
        }
        catch (Exception ex)
        {
            return new VelopackCheckResult(false, null, ex.Message);
        }
    }

    public async Task DownloadAndApplyAsync(
        UpdateInfo info,
        Func<Task>? beforeRestartAsync = null,
        Action<int>? onProgress = null)
    {
        if (manager is null || !manager.IsInstalled)
        {
            throw new InvalidOperationException("Cannot apply Velopack update outside an installed package.");
        }

        await manager.DownloadUpdatesAsync(info, onProgress);
        if (beforeRestartAsync is not null)
        {
            await beforeRestartAsync();
        }
        manager.ApplyUpdatesAndRestart(info.TargetFullRelease);
    }

    private static bool IsLocalPathOrFileUri(string value) =>
        Path.IsPathRooted(value) || (Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.IsFile);

    private static string LocalPathFrom(string value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.IsFile ? uri.LocalPath : value;
}
