using System.Runtime.InteropServices;

namespace Mana.NativeLauncher.Live2D;

// #479 sub-project 4: Live2DCubismCore.dll lives in the source tree
// (native/cubism-core/, gitignored -- see its README.md), not next to the
// built app -- matching every other asset this project resolves relative
// to the discovered root directory (SileroVadRunner's model,
// AvatarOverlayForm's fallback PNGs) instead of relying on MSBuild to copy
// it into the output directory. Resolving it this way also makes "is
// Cubism Core even available" a plain file-existence check (IsAvailable)
// instead of something only discoverable by attempting a P/Invoke call and
// catching DllNotFoundException.
internal static class CubismCoreLibrary
{
    private static readonly object registrationLock = new();
    private static bool resolverRegistered;
    private static string? capturedRoot;

    public static bool IsAvailable(string rootDirectory)
    {
        EnsureResolverRegistered(rootDirectory);
        return ResolveDllPath(rootDirectory) is not null;
    }

    internal static string? ResolveDllPath(string rootDirectory, string? localAppDataRoot = null)
    {
        foreach (var candidate in new[]
        {
            Path.Combine(rootDirectory, "windows-native-launcher", "native", "cubism-core", "Live2DCubismCore.dll"),
            Path.Combine(rootDirectory, "native", "cubism-core", "Live2DCubismCore.dll"),
            ManaPaths.UserCubismCorePath(localAppDataRoot),
        })
        {
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }
        return null;
    }

    private static void EnsureResolverRegistered(string rootDirectory)
    {
        lock (registrationLock)
        {
            capturedRoot = rootDirectory;
            if (resolverRegistered)
            {
                return;
            }
            resolverRegistered = true;

            NativeLibrary.SetDllImportResolver(typeof(CubismCoreNative).Assembly, (name, _, _) =>
            {
                var path = capturedRoot is null ? null : ResolveDllPath(capturedRoot);
                if (name != "Live2DCubismCore" || path is null)
                {
                    return nint.Zero; // falls through to normal (failing) resolution
                }
                return NativeLibrary.Load(path);
            });
        }
    }
}
