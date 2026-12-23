using System.Runtime.InteropServices;
using Mana.NativeLauncher.Live2D;
using SkiaSharp;
using Xunit;

namespace Mana.NativeLauncher.Tests;

public sealed class SylphiraSpriteAvatarTests
{
    [Fact]
    public void PackagedLibraryReturnsPerStateFramesAndSkipsUnchangedInputs()
    {
        // CI supplies the native DLL and must verify that it was copied.
        var libraryPath = Path.Combine(AppContext.BaseDirectory, "sylphira_ffi.dll");
        var packaged = File.Exists(libraryPath);
        Assert.True(packaged || string.IsNullOrEmpty(Environment.GetEnvironmentVariable("MANA_SYLPHIRA_FFI_BINARY")),
            "The supplied Sylphira library was not copied to the test output.");

        var folder = Directory.CreateTempSubdirectory("mana-sylphira-test-");
        try
        {
            WriteSprite(folder.FullName, "idle", SKColors.Red);
            WriteSprite(folder.FullName, "talking", SKColors.Green);
            WriteSprite(folder.FullName, "thinking", SKColors.Blue);
            WriteSprite(folder.FullName, "thinking-talking", SKColors.Yellow);
            using var avatar = SylphiraSpriteAvatar.TryOpen(folder.FullName, out var problem);
            if (!packaged)
            {
                // A managed-only installation should silently retain the PNG renderer.
                Assert.Null(avatar);
                Assert.Null(problem);
                return;
            }
            Assert.True(avatar is not null, problem);

            Assert.False(avatar!.Update(AvatarState.Idle, 0, 0));
            Assert.Equal(new byte[] { 0, 0, 255, 255 }, Pixel(avatar));
            Assert.True(avatar.Update(AvatarState.Idle, 1, 0));
            Assert.Equal(new byte[] { 0, 128, 0, 255 }, Pixel(avatar));
            Assert.True(avatar.Update(AvatarState.Thinking, 0, 0));
            Assert.Equal(new byte[] { 255, 0, 0, 255 }, Pixel(avatar));
            Assert.True(avatar.Update(AvatarState.Thinking, 1, 0));
            Assert.Equal(new byte[] { 0, 255, 255, 255 }, Pixel(avatar));
            Assert.False(avatar.Update(AvatarState.Thinking, 1, 0));
        }
        finally
        {
            folder.Delete(recursive: true);
        }
    }

    private static void WriteSprite(string folder, string name, SKColor color)
    {
        using var bitmap = new SKBitmap(2, 2);
        bitmap.Erase(color);
        using var png = bitmap.Encode(SKEncodedImageFormat.Png, 100);
        using var file = File.Create(Path.Combine(folder, name + ".png"));
        png.SaveTo(file);
    }

    private static byte[] Pixel(SylphiraSpriteAvatar avatar)
    {
        var pixel = new byte[4];
        avatar.ReadFrame((address, width, height) =>
        {
            Assert.Equal((2, 2), (width, height));
            Marshal.Copy(address, pixel, 0, pixel.Length);
        });
        return pixel;
    }
}
