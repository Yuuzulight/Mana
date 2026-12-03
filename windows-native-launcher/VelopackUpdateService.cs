using System;
using System.IO;
using System.Threading.Tasks;
using Velopack;
using Velopack.Sources;

namespace Mana.NativeLauncher;

internal interface IVelopackClient
{
    bool IsInstalled { get; }
    string? CurrentVersion { get; }
    Task<UpdateInfo?> CheckForUpdatesAsync();
    Task DownloadUpdatesAsync(UpdateInfo info, Action<int>? onProgress = null);
    void ApplyUpdatesAndRestart(VelopackAsset targetRelease);
}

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

    private readonly IVelopackClient? client;
    private readonly bool enabled;

    public VelopackUpdateService(string? repoUrl = null, bool? includePrerelease = null)
    {
        enabled = IsEnabled();
        if (!enabled)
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
            client = new RealVelopackClient(new UpdateManager(source));
        }
        catch
        {
            // Malformed custom URL or unsupported unpackaged environment; degrade to off.
            client = null;
        }
    }

    internal VelopackUpdateService(IVelopackClient client, bool enabled = true)
    {
        this.client = client ?? throw new ArgumentNullException(nameof(client));
        this.enabled = enabled;
    }

    public static bool IsEnabled(string? envValue = null) =>
        !string.Equals(envValue ?? Environment.GetEnvironmentVariable(AutoUpdateEnabledEnvVar), "0", StringComparison.Ordinal);

    public bool IsInstalled => enabled && (client?.IsInstalled ?? false);

    public string? CurrentVersion => client?.CurrentVersion;

    public async Task<VelopackCheckResult> CheckForUpdatesAsync()
    {
        if (!enabled)
        {
            return new VelopackCheckResult(false, null, "Auto-update is disabled (MANA_AUTO_UPDATE_ENABLED=0).");
        }
        if (client is null || !client.IsInstalled)
        {
            return new VelopackCheckResult(false, null, "Running outside an installed Velopack package.");
        }

        try
        {
            var info = await client.CheckForUpdatesAsync();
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
        if (!enabled || client is null || !client.IsInstalled)
        {
            throw new InvalidOperationException("Cannot apply Velopack update outside an installed package.");
        }

        // Strict ordering: (1) download while running, (2) stop services & release
        // single-instance lock, (3) swap & restart. If download or cleanup throws,
        // ApplyUpdatesAndRestart is never called.
        await client.DownloadUpdatesAsync(info, onProgress);
        if (beforeRestartAsync is not null)
        {
            await beforeRestartAsync();
        }
        client.ApplyUpdatesAndRestart(info.TargetFullRelease);
    }

    private static bool IsLocalPathOrFileUri(string value) =>
        Path.IsPathRooted(value) || (Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.IsFile);

    private static string LocalPathFrom(string value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.IsFile ? uri.LocalPath : value;

    private sealed class RealVelopackClient(UpdateManager manager) : IVelopackClient
    {
        public bool IsInstalled => manager.IsInstalled;
        public string? CurrentVersion => manager.CurrentVersion?.ToString();
        public Task<UpdateInfo?> CheckForUpdatesAsync() => manager.CheckForUpdatesAsync();
        public Task DownloadUpdatesAsync(UpdateInfo info, Action<int>? onProgress = null) =>
            manager.DownloadUpdatesAsync(info, onProgress);
        public void ApplyUpdatesAndRestart(VelopackAsset targetRelease) =>
            manager.ApplyUpdatesAndRestart(targetRelease);
    }
}
