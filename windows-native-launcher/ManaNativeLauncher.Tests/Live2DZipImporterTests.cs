using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using Mana.NativeLauncher.Live2D;
using Xunit;

namespace Mana.NativeLauncher.Tests;

public class Live2DZipImporterTests : IDisposable
{
    private readonly string tempDir;

    public Live2DZipImporterTests()
    {
        tempDir = Path.Combine(Path.GetTempPath(), $"mana-zip-test-{Guid.NewGuid():N}");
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
    public void ImportAvatarZip_ValidGenericModel_ExtractsAndFlattensWrapperWithoutPreset()
    {
        var zipPath = Path.Combine(tempDir, "sample.zip");
        using (var archive = ZipFile.Open(zipPath, ZipArchiveMode.Create))
        {
            AddTextEntry(archive, "SampleModel/sample.model3.json", "{\"Version\":3}");
            AddBytesEntry(archive, "SampleModel/sample.moc3", [0x4D, 0x4F, 0x43, 0x33]);
            AddBytesEntry(archive, "SampleModel/textures/tex0.png", [0x89, 0x50, 0x4E, 0x47]);
        }

        var avatarsRoot = Path.Combine(tempDir, "avatars");
        var result = Live2DZipImporter.ImportAvatarZip(zipPath, avatarsRoot);

        Assert.True(result.Success, result.Error);
        Assert.False(result.PresetWritten);
        Assert.NotNull(result.Model3JsonPath);
        Assert.True(File.Exists(result.Model3JsonPath));
        Assert.True(File.Exists(Path.Combine(Path.GetDirectoryName(result.Model3JsonPath)!, "sample.moc3")));
        Assert.False(File.Exists(Path.Combine(Path.GetDirectoryName(result.Model3JsonPath)!, "mana-avatar.json")));
    }

    [Fact]
    public void ImportAvatarZip_DeepSeekChanShape_ExtractsToDeepSeekSlotAndWritesUtf8Preset()
    {
        var zipPath = Path.Combine(tempDir, "deepseek.zip");
        using (var archive = ZipFile.Open(zipPath, ZipArchiveMode.Create))
        {
            AddTextEntry(archive, "大肥鱼/大肥鱼.model3.json", "{\"Version\":3}");
            AddBytesEntry(archive, "大肥鱼/大肥鱼.moc3", [0x4D, 0x4F, 0x43, 0x33]);
            AddTextEntry(archive, "大肥鱼/Animation/IDLE.motion3.json", "{}");
            AddTextEntry(archive, "大肥鱼/Exp3/爱心眼.exp3.json", "{}");
        }

        var avatarsRoot = Path.Combine(tempDir, "avatars");
        var result = Live2DZipImporter.ImportAvatarZip(zipPath, avatarsRoot);

        Assert.True(result.Success, result.Error);
        Assert.Equal("deepseek-chan", result.AvatarName);
        Assert.True(result.PresetWritten);
        var modelDir = Path.GetDirectoryName(result.Model3JsonPath!)!;
        var presetPath = Path.Combine(modelDir, "mana-avatar.json");
        Assert.True(File.Exists(presetPath));
        var presetText = File.ReadAllText(presetPath, Encoding.UTF8);
        Assert.Contains("IDLE", presetText);
        Assert.Contains("爱心眼", presetText);
        Assert.Contains("EyeSmile", presetText);
    }

    [Fact]
    public void ImportAvatarZip_RejectsZipSlipTraversalAndMissingModelFiles()
    {
        var zipTraversal = Path.Combine(tempDir, "evil.zip");
        using (var archive = ZipFile.Open(zipTraversal, ZipArchiveMode.Create))
        {
            AddTextEntry(archive, "../../evil.txt", "pwned");
            AddTextEntry(archive, "a.model3.json", "{}");
            AddBytesEntry(archive, "a.moc3", [1, 2, 3]);
        }

        var badTraversal = Live2DZipImporter.ImportAvatarZip(zipTraversal, Path.Combine(tempDir, "avatars1"));
        Assert.False(badTraversal.Success);
        Assert.Contains("Unsafe archive entry", badTraversal.Error);

        var zipMissingMoc = Path.Combine(tempDir, "nomoc.zip");
        using (var archive = ZipFile.Open(zipMissingMoc, ZipArchiveMode.Create))
        {
            AddTextEntry(archive, "readme.txt", "hello");
        }

        var missingResult = Live2DZipImporter.ImportAvatarZip(zipMissingMoc, Path.Combine(tempDir, "avatars2"));
        Assert.False(missingResult.Success);
        Assert.Contains(".model3.json and .moc3", missingResult.Error);
    }

    [Fact]
    public void ImportCubismCore_AcceptsSdkZipAndValidDll_RejectsInvalidBytes()
    {
        var targetDll = Path.Combine(tempDir, "cubism", "Live2DCubismCore.dll");

        var sdkZip = Path.Combine(tempDir, "CubismSdkForNative-5.zip");
        using (var archive = ZipFile.Open(sdkZip, ZipArchiveMode.Create))
        {
            AddBytesEntry(archive, "CubismSdkForNative-5/Core/dll/windows/x86/Live2DCubismCore.dll", [0x4D, 0x5A, 0x00, 0x00]);
            var validPe = new byte[64];
            validPe[0] = 0x4D;
            validPe[1] = 0x5A;
            AddBytesEntry(archive, "CubismSdkForNative-5/Core/dll/windows/x86_64/Live2DCubismCore.dll", validPe);
        }

        var zipResult = Live2DZipImporter.ImportCubismCore(sdkZip, targetDll);
        Assert.True(zipResult.Success, zipResult.Error);
        Assert.True(File.Exists(targetDll));
        Assert.Equal(64, new FileInfo(targetDll).Length);

        var badDll = Path.Combine(tempDir, "fake.dll");
        File.WriteAllText(badDll, "not a dll");
        var badResult = Live2DZipImporter.ImportCubismCore(badDll, Path.Combine(tempDir, "cubism2", "Live2DCubismCore.dll"));
        Assert.False(badResult.Success);
    }

    private static void AddTextEntry(ZipArchive archive, string entryName, string content)
    {
        var entry = archive.CreateEntry(entryName);
        using var stream = entry.Open();
        var bytes = Encoding.UTF8.GetBytes(content);
        stream.Write(bytes, 0, bytes.Length);
    }

    private static void AddBytesEntry(ZipArchive archive, string entryName, byte[] bytes)
    {
        var entry = archive.CreateEntry(entryName);
        using var stream = entry.Open();
        stream.Write(bytes, 0, bytes.Length);
    }
}
