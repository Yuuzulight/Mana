using System.Runtime.InteropServices;
using Mana.NativeLauncher.Live2D;
using ManaNativeLauncher.Tests;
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
            WriteSprite(folder.FullName, "sad", SKColors.White);
            using var avatar = SylphiraSpriteAvatar.TryOpen(folder.FullName, out var problem);
            if (!packaged)
            {
                // A managed-only installation should silently retain the PNG renderer.
                Assert.Null(avatar);
                Assert.Null(problem);
                ToolPanelHostTests.RunSta(() =>
                {
                    var sprites = folder.CreateSubdirectory("windows-native-launcher/assets/avatar");
                    WriteSprite(sprites.FullName, "idle", SKColors.Red);
                    using var overlay = new AvatarOverlayForm(folder.FullName, partner: true, fixtureSettings: new());
                    overlay.Show();
                    Assert.False(overlay.UsesSylphiraSprites);
                    Assert.True(overlay.PresentedFrames > 0);
                });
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

            // A state without its own open mouth stays on its closed picture.
            Assert.True(avatar.Update(AvatarState.Sad, 1, 0));
            Assert.Equal(new byte[] { 255, 255, 255, 255 }, Pixel(avatar));
            Assert.False(avatar.Update(AvatarState.Sad, 0, 0));

            // Both setters must run even when changing state already requests
            // a redraw. Working and Talking share the base pair.
            Assert.True(avatar.Update(AvatarState.Working, 1, 0));
            Assert.Equal(new byte[] { 0, 128, 0, 255 }, Pixel(avatar));
            Assert.False(avatar.Update(AvatarState.Talking, 1, 0));
            Assert.False(avatar.Update(AvatarState.Talking, 0.9f, 0.5f));
            Assert.True(avatar.Update(AvatarState.Idle, 0, 0));
            Assert.Equal(new byte[] { 0, 0, 255, 255 }, Pixel(avatar));
            Assert.False(avatar.Update(AvatarState.Idle, 0, 0));
        }
        finally
        {
            folder.Delete(recursive: true);
        }
    }

    [Fact]
    public void UnchangedIdleRetriesFailedFirstPresentationOnce()
    {
        if (!File.Exists(Path.Combine(AppContext.BaseDirectory, "sylphira_ffi.dll")))
        {
            return; // Requires the native unchanged-frame signal.
        }
        var root = Directory.CreateTempSubdirectory("mana-sprite-retry-");
        try
        {
            var sprites = root.CreateSubdirectory("windows-native-launcher/assets/avatar");
            WriteSprite(sprites.FullName, "idle", SKColors.Red);
            WriteSprite(sprites.FullName, "talking", SKColors.Green);
            ToolPanelHostTests.RunSta(() =>
            {
                var attempts = 0;
                using var overlay = new AvatarOverlayForm(root.FullName, partner: true, fixtureSettings: new(),
                    createMemoryDc: dc => ++attempts == 1 ? 0 : AvatarOverlayForm.CreateCompatibleDC(dc));
                Assert.True(overlay.UsesSylphiraSprites);
                Assert.Equal(1, attempts);
                Assert.Equal(0, overlay.PresentedFrames);
                overlay.Show();
                Assert.Equal(0, overlay.PresentedFrames);
                // Resolve unchanged state synchronously, just like the state timer.
                overlay.SetActivity(AvatarState.Listening, false);
                Assert.Equal(2, attempts);
                Assert.Equal(1, overlay.PresentedFrames);
                overlay.SetActivity(AvatarState.Listening, false);
                Assert.Equal(1, overlay.PresentedFrames);
            });
        }
        finally
        {
            root.Delete(recursive: true);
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
