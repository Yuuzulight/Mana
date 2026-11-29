namespace Mana.NativeLauncher.Live2D;

// Finds which Live2D model to load, the same way the Electron launcher does
// (windows-launcher/avatar/live2d-avatar.js findConfiguredModelJson +
// live2d-logic.js findModelJson): an explicit MANA_LIVE2D_MODEL path wins;
// otherwise the ordinally-first .model3.json anywhere under the model
// directory (git-ignored), so dropping a model folder in there is all it
// takes -- no code change per model.
internal static class CubismModelLocator
{
    public const string EnvVar = "MANA_LIVE2D_MODEL";

    // #681: windows-native-launcher/assets/avatar/model/ first, so native
    // runs with windows-launcher/ gone; windows-launcher/avatar/model/ (where
    // Electron, its fetch-sample-avatar script and existing installs keep
    // the model) is the fallback until Electron is retired (#479).
    public static string ModelDirectory(string rootDirectory) =>
        PreferNativeAsset(
            Path.Combine(rootDirectory, "windows-native-launcher", "assets", "avatar", "model"),
            Path.Combine(rootDirectory, "windows-launcher", "avatar", "model"));

    // #681: nativePath, unless only legacyPath (the windows-launcher/ copy
    // of a git-ignored asset) exists. Also used for the PNG avatar art.
    public static string PreferNativeAsset(string nativePath, string legacyPath) =>
        !Path.Exists(nativePath) && Path.Exists(legacyPath) ? legacyPath : nativePath;

    public static string? Find(string rootDirectory, string? explicitPath)
    {
        string? installedUserAvatars =
            File.Exists(Path.Combine(rootDirectory, ManaPaths.InstalledMarkerFile))
            || !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ManaPaths.UserDataDirVar))
                ? ManaPaths.UserAvatarsDirectory(
                    string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ManaPaths.UserDataDirVar))
                        ? null
                        : ManaPaths.UserDataDirectory(rootDirectory))
                : null;
        return Find(rootDirectory, explicitPath, installedUserAvatars);
    }

    public static string? FindForApp(string rootDirectory, string? explicitPath, string? userAvatarsDirectory = null) =>
        Find(rootDirectory, explicitPath, userAvatarsDirectory ?? ManaPaths.UserAvatarsDirectory(
            string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ManaPaths.UserDataDirVar))
                ? null
                : ManaPaths.UserDataDirectory(rootDirectory)));

    public static string? Find(string rootDirectory, string? explicitPath, string? userAvatarsDirectory)
    {
        if (!string.IsNullOrWhiteSpace(explicitPath))
        {
            return File.Exists(explicitPath) ? explicitPath : null;
        }

        if (!string.IsNullOrWhiteSpace(userAvatarsDirectory) && Directory.Exists(userAvatarsDirectory))
        {
            var userModel = EnumerateFirstModel(userAvatarsDirectory);
            if (userModel is not null)
            {
                return userModel;
            }
        }

        var modelDirectory = ModelDirectory(rootDirectory);
        if (!Directory.Exists(modelDirectory))
        {
            return null;
        }

        return EnumerateFirstModel(modelDirectory);
    }

    private static string? EnumerateFirstModel(string directory)
    {
        try
        {
            return Directory
                .EnumerateFiles(directory, "*.model3.json", SearchOption.AllDirectories)
                .OrderBy(path => path, StringComparer.Ordinal)
                .FirstOrDefault();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}
