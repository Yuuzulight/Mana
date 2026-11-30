using System;
using System.IO;
using Mana.NativeLauncher.Live2D;
using Xunit;

namespace ManaNativeLauncher.Tests;

public class Live2DReactiveMotionTests
{
    private static string ResolveRepoRoot()
        => Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..");

    [Theory]
    [InlineData("barge_in_flinch.motion3.json", false)]
    [InlineData("thinking_tilt.motion3.json", false)]
    [InlineData("laugh_bounce.motion3.json", false)]
    [InlineData("idle_fidget.motion3.json", true)]
    public void ReactiveMotionClip_ExistsAndLoadsInCubismMotionFile(string fileName, bool expectedLoop)
    {
        var path = Path.Combine(
            ResolveRepoRoot(),
            "windows-native-launcher",
            "assets",
            "avatar",
            "motions",
            fileName);

        Assert.True(File.Exists(path), $"Expected motion asset at {path}");
        var motion = CubismMotionFile.Load(path);

        Assert.True(float.IsFinite(motion.Duration));
        Assert.True(motion.Duration > 0f);
        Assert.Equal(expectedLoop, motion.Loop);
    }

    [CubismAvailableFact]
    public void ReactiveMotionClips_ApplyToRealModelAcrossFullTimelineWithoutNaNs()
    {
        var repoRoot = ResolveRepoRoot();
        CubismCoreLibrary.IsAvailable(repoRoot);
        var model3JsonPath = Path.Combine(
            repoRoot,
            "windows-native-launcher",
            "assets",
            "avatar",
            "test-models",
            "hiyori_free",
            "runtime",
            "hiyori_free_t08.model3.json");
        var settings = CubismModelSettings.Load(model3JsonPath);
        using var model = CubismModel.Load(settings);
        model.Update();

        var clipFiles = new[]
        {
            "barge_in_flinch.motion3.json",
            "thinking_tilt.motion3.json",
            "laugh_bounce.motion3.json",
            "idle_fidget.motion3.json",
        };

        foreach (var fileName in clipFiles)
        {
            var path = Path.Combine(
                repoRoot,
                "windows-native-launcher",
                "assets",
                "avatar",
                "motions",
                fileName);
            var motion = CubismMotionFile.Load(path);
            foreach (var t in new[] { 0f, motion.Duration * 0.5f, motion.Duration })
            {
                motion.ApplyTo(model, t);
                Assert.True(float.IsFinite(model.GetParameterCurrentValue("ParamAngleX")));
                Assert.True(float.IsFinite(model.GetParameterCurrentValue("ParamAngleZ")));
            }
        }
    }
}
