using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;

namespace Mana.NativeLauncher.Live2D;

internal sealed record AvatarImportResult(
    bool Success,
    string? Model3JsonPath,
    string? AvatarName,
    bool PresetWritten,
    string? Error);

internal sealed record CubismCoreImportResult(
    bool Success,
    string? DllPath,
    string? Error);

// #692: guided Live2D avatar ZIP & Cubism Core native SDK importer for public
// builds, so users can install DeepSeek-chan (from the creator's official page)
// and Live2D Cubism Core (after accepting Live2D's license) with zero terminal steps.
internal static class Live2DZipImporter
{
    public const string DeepSeekChanPageUrl = "https://vgen.co/KAMIYA/product/deepseek-chan-deepseek-free-live2d-model-layered-psd-psd/1c55a71a-2747-4616-819d-2dc0a934089d";
    public const string Live2DCubismNativeUrl = "https://www.live2d.com/en/sdk/download/native/";
    public const long MaxUncompressedBytes = 512L * 1024 * 1024;

    private const string DeepSeekChanPresetJson = """
{
  "stateMotions": { "idle": "IDLE" },
  "stateExpressions": {
    "excited": "爱心眼",
    "sad": "流泪",
    "angry": "黑脸",
    "disgusted": "屑屑眼"
  },
  "smileParams": ["EyeSmile"]
}
""";

    public static AvatarImportResult ImportAvatarZip(string zipPath, string avatarsRootDirectory)
    {
        if (string.IsNullOrWhiteSpace(zipPath) || !File.Exists(zipPath))
        {
            return new AvatarImportResult(false, null, null, false, "Archive file does not exist.");
        }

        string stagingDir = Path.Combine(avatarsRootDirectory, $".import-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(avatarsRootDirectory);
            using var archive = ZipFile.OpenRead(zipPath);

            var fileEntries = new List<ZipArchiveEntry>();
            long totalBytes = 0;
            foreach (var entry in archive.Entries)
            {
                var normalized = entry.FullName.Replace('\\', '/');
                if (HasTraversalSegment(normalized))
                {
                    return new AvatarImportResult(false, null, null, false, $"Unsafe archive entry path: {entry.FullName}");
                }
                if (string.IsNullOrEmpty(entry.Name) && normalized.EndsWith('/'))
                {
                    continue;
                }
                totalBytes += entry.Length;
                if (totalBytes > MaxUncompressedBytes)
                {
                    return new AvatarImportResult(false, null, null, false, "Archive exceeds maximum allowed size (512 MB).");
                }
                fileEntries.Add(entry);
            }

            var model3Entry = fileEntries
                .Where(e => e.Name.EndsWith(".model3.json", StringComparison.OrdinalIgnoreCase))
                .OrderBy(e => e.FullName, StringComparer.Ordinal)
                .FirstOrDefault();
            var moc3Entry = fileEntries.FirstOrDefault(e => e.Name.EndsWith(".moc3", StringComparison.OrdinalIgnoreCase));
            if (model3Entry is null || moc3Entry is null)
            {
                return new AvatarImportResult(false, null, null, false, "This ZIP does not contain a Live2D model (.model3.json and .moc3).");
            }

            // Strip a shared top-level wrapper folder when every entry shares the same root folder.
            var commonPrefix = FindCommonRootFolder(fileEntries);
            Directory.CreateDirectory(stagingDir);
            var fullStagingRoot = EnsureTrailingSeparator(Path.GetFullPath(stagingDir));

            foreach (var entry in fileEntries)
            {
                var relative = entry.FullName.Replace('\\', '/');
                if (commonPrefix is not null && relative.StartsWith(commonPrefix, StringComparison.Ordinal))
                {
                    relative = relative[commonPrefix.Length..];
                }
                relative = relative.TrimStart('/');
                if (string.IsNullOrEmpty(relative))
                {
                    continue;
                }

                var destination = Path.GetFullPath(Path.Combine(stagingDir, relative.Replace('/', Path.DirectorySeparatorChar)));
                if (!destination.StartsWith(fullStagingRoot, StringComparison.OrdinalIgnoreCase))
                {
                    return new AvatarImportResult(false, null, null, false, $"Unsafe archive entry path: {entry.FullName}");
                }

                Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                entry.ExtractToFile(destination, overwrite: true);
            }

            var extractedModel3 = Directory
                .EnumerateFiles(stagingDir, "*.model3.json", SearchOption.AllDirectories)
                .OrderBy(p => p, StringComparer.Ordinal)
                .FirstOrDefault();
            if (extractedModel3 is null)
            {
                return new AvatarImportResult(false, null, null, false, "Could not locate extracted .model3.json.");
            }

            var modelDirInsideStage = Path.GetDirectoryName(extractedModel3)!;
            bool isDeepSeekChan = IsDeepSeekChanModel(extractedModel3, modelDirInsideStage);
            string slug = isDeepSeekChan
                ? "deepseek-chan"
                : SanitizeSlug(Path.GetFileNameWithoutExtension(Path.GetFileNameWithoutExtension(extractedModel3)), Path.GetFileNameWithoutExtension(zipPath));

            var targetDir = Path.Combine(avatarsRootDirectory, slug);
            if (Directory.Exists(targetDir))
            {
                Directory.Delete(targetDir, recursive: true);
            }
            Directory.Move(stagingDir, targetDir);

            var finalModel3 = Directory
                .EnumerateFiles(targetDir, "*.model3.json", SearchOption.AllDirectories)
                .OrderBy(p => p, StringComparer.Ordinal)
                .First();
            var finalModelDir = Path.GetDirectoryName(finalModel3)!;

            bool presetWritten = false;
            var presetPath = Path.Combine(finalModelDir, "mana-avatar.json");
            if (isDeepSeekChan && !File.Exists(presetPath))
            {
                File.WriteAllText(presetPath, DeepSeekChanPresetJson, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                presetWritten = true;
            }

            return new AvatarImportResult(true, finalModel3, slug, presetWritten, null);
        }
        catch (InvalidDataException)
        {
            return new AvatarImportResult(false, null, null, false, "Invalid or corrupted ZIP archive.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new AvatarImportResult(false, null, null, false, $"Could not extract archive: {ex.Message}");
        }
        finally
        {
            try
            {
                if (Directory.Exists(stagingDir))
                {
                    Directory.Delete(stagingDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort cleanup.
            }
        }
    }

    public static CubismCoreImportResult ImportCubismCore(string sourcePath, string targetDllPath)
    {
        if (string.IsNullOrWhiteSpace(sourcePath) || !File.Exists(sourcePath))
        {
            return new CubismCoreImportResult(false, null, "Selected file does not exist.");
        }

        try
        {
            var targetDir = Path.GetDirectoryName(targetDllPath)!;
            Directory.CreateDirectory(targetDir);
            var tmpTarget = $"{targetDllPath}.{Guid.NewGuid():N}.tmp";

            try
            {
                if (string.Equals(Path.GetExtension(sourcePath), ".dll", StringComparison.OrdinalIgnoreCase))
                {
                    if (!HasPeHeader(File.ReadAllBytes(sourcePath)))
                    {
                        return new CubismCoreImportResult(false, null, "Selected file is not a valid Windows DLL.");
                    }
                    File.Copy(sourcePath, tmpTarget, overwrite: true);
                }
                else
                {
                    using var archive = ZipFile.OpenRead(sourcePath);
                    var dllEntry = FindCubismCoreX64DllEntry(archive);
                    if (dllEntry is null)
                    {
                        return new CubismCoreImportResult(false, null, "Could not find Core/dll/windows/x86_64/Live2DCubismCore.dll in this ZIP.");
                    }
                    if (dllEntry.Length > 32L * 1024 * 1024)
                    {
                        return new CubismCoreImportResult(false, null, "Live2DCubismCore.dll entry exceeds expected size.");
                    }

                    using (var entryStream = dllEntry.Open())
                    using (var outStream = File.Create(tmpTarget))
                    {
                        entryStream.CopyTo(outStream);
                    }

                    if (!HasPeHeader(File.ReadAllBytes(tmpTarget)))
                    {
                        return new CubismCoreImportResult(false, null, "Extracted Live2DCubismCore.dll is not a valid Windows DLL.");
                    }
                }

                File.Move(tmpTarget, targetDllPath, overwrite: true);
                return new CubismCoreImportResult(true, targetDllPath, null);
            }
            finally
            {
                if (File.Exists(tmpTarget))
                {
                    File.Delete(tmpTarget);
                }
            }
        }
        catch (InvalidDataException)
        {
            return new CubismCoreImportResult(false, null, "Invalid or corrupted ZIP archive.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new CubismCoreImportResult(false, null, $"Could not import Cubism Core: {ex.Message}");
        }
    }

    internal static bool IsDeepSeekChanModel(string model3JsonPath, string modelDirectory)
    {
        var name = Path.GetFileName(model3JsonPath);
        if (name.Contains("大肥鱼", StringComparison.Ordinal) || name.Contains("deepseek", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return File.Exists(Path.Combine(modelDirectory, "Exp3", "爱心眼.exp3.json"))
            && File.Exists(Path.Combine(modelDirectory, "Animation", "IDLE.motion3.json"));
    }

    private static ZipArchiveEntry? FindCubismCoreX64DllEntry(ZipArchive archive)
    {
        var candidates = archive.Entries
            .Where(e => string.Equals(e.Name, "Live2DCubismCore.dll", StringComparison.OrdinalIgnoreCase))
            .Select(e => (Entry: e, Normalized: e.FullName.Replace('\\', '/')))
            .Where(x => x.Normalized.Contains("/windows/", StringComparison.OrdinalIgnoreCase)
                     || x.Normalized.Contains("x86_64", StringComparison.OrdinalIgnoreCase)
                     || x.Normalized.Contains("/x64/", StringComparison.OrdinalIgnoreCase))
            .Where(x => !x.Normalized.Contains("/x86/", StringComparison.OrdinalIgnoreCase))
            .ToList();

        return candidates.FirstOrDefault(x => x.Normalized.EndsWith("Core/dll/windows/x86_64/Live2DCubismCore.dll", StringComparison.OrdinalIgnoreCase)).Entry
            ?? candidates.FirstOrDefault(x => x.Normalized.Contains("x86_64", StringComparison.OrdinalIgnoreCase)).Entry
            ?? candidates.FirstOrDefault(x => x.Normalized.Contains("/x64/", StringComparison.OrdinalIgnoreCase)).Entry;
    }

    private static bool HasPeHeader(byte[] bytes) =>
        bytes.Length >= 64 && bytes[0] == 0x4D && bytes[1] == 0x5A;

    private static bool HasTraversalSegment(string normalizedPath)
    {
        if (Path.IsPathRooted(normalizedPath) || normalizedPath.StartsWith('/'))
        {
            return true;
        }
        foreach (var part in normalizedPath.Split('/'))
        {
            if (part is ".." || part.Contains(':'))
            {
                return true;
            }
        }
        return false;
    }

    private static string? FindCommonRootFolder(IReadOnlyList<ZipArchiveEntry> entries)
    {
        string? candidate = null;
        foreach (var entry in entries)
        {
            var normalized = entry.FullName.Replace('\\', '/').TrimStart('/');
            var slash = normalized.IndexOf('/');
            if (slash <= 0)
            {
                return null;
            }
            var root = normalized[..(slash + 1)];
            if (candidate is null)
            {
                candidate = root;
            }
            else if (!string.Equals(candidate, root, StringComparison.Ordinal))
            {
                return null;
            }
        }
        return candidate;
    }

    private static string SanitizeSlug(string primary, string fallback)
    {
        var raw = string.IsNullOrWhiteSpace(primary) ? fallback : primary;
        var invalid = Path.GetInvalidFileNameChars();
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw.Trim())
        {
            if (Array.IndexOf(invalid, ch) >= 0 || char.IsControl(ch))
            {
                continue;
            }
            sb.Append(char.IsWhiteSpace(ch) ? '-' : ch);
        }
        var cleaned = sb.ToString().Trim('-', '.');
        return string.IsNullOrEmpty(cleaned) ? "custom-avatar" : cleaned;
    }

    private static string EnsureTrailingSeparator(string path) =>
        path.EndsWith(Path.DirectorySeparatorChar) ? path : path + Path.DirectorySeparatorChar;
}
