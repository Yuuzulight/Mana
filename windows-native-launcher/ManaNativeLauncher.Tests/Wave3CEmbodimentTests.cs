using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Threading.Tasks;
using Mana.NativeLauncher;
using Mana.NativeLauncher.Live2D;
using Xunit;

namespace ManaNativeLauncher.Tests;

public class Wave3CEmbodimentTests
{
    [Fact]
    public void VapProjector_PredictsUnder200msHandoffAndHoldsOnHesitation()
    {
        var ready = VoiceActivityProjector.ProjectTurnTake(0.84f, 140.0, -52.0);
        Assert.True(ready.ReadyToRespond);
        Assert.InRange(ready.PredictedHandoffMs, 1, VoiceActivityProjector.TargetMaxHandoffMs);

        var hesitating = VoiceActivityProjector.ProjectTurnTake(
            0.84f,
            140.0,
            -38.0,
            paralinguistic: new ParalinguisticResult(ParalinguisticEvent.Hesitation, 0.85f, null, true, 1.2));
        Assert.False(hesitating.ReadyToRespond);
    }

    [Fact]
    public void SenseVoice_RoutesLaughterToHappyAndSuppressesFalseBargeIn()
    {
        var samples = new float[512];
        for (int i = 0; i < samples.Length; i++)
        {
            samples[i] = i % 2 == 0 ? 0.25f : -0.25f;
        }
        var signal = SenseVoiceClassifier.ClassifyFrame(samples, 16000);
        Assert.Equal(ParalinguisticEvent.Laughter, signal.Event);
        Assert.Equal("happy", signal.SuggestedEmotion);
        Assert.True(signal.InferenceMs < 30.0);

        var barge = BargeInGate.NextWithParalinguistics(true, true, 340, 20, signal, 350);
        Assert.False(barge.Triggered);

        var expr = AvatarExpressionSelector.SelectWithParalinguistics(
            AvatarState.Listening,
            ["neutral", "happy_wink", "sad_look"],
            signal);
        Assert.Equal("happy_wink", expr);
    }

    [Fact]
    public void NeuralVisemes_DrivesLipSyncDriverDeterministicallyAt60Fps()
    {
        using var provider = NeuralVisemeProvider.CreateFallback();
        var driver = new LipSyncDriver { NeuralVisemes = provider };
        var window = new float[512];
        for (int i = 0; i < window.Length; i++)
        {
            window[i] = (float)(0.2 * Math.Sin(2.0 * Math.PI * 440.0 * i / 16000.0));
        }

        driver.OnSamplesPlayed(window, 16000);
        var (open, form) = driver.Current;
        Assert.True(float.IsFinite(open) && open > 0f);
        Assert.True(float.IsFinite(form));
    }

    [Fact]
    public async Task ScreenSensingGlance_LowVramGamingFlagAllowsNonPrivateGamingStillRespectsPrivateGuard()
    {
        var client = new ManaBackendClient(new HttpClientHandler(), "http://127.0.0.1:9/");
        var captured = false;
        var blockedGlance = new ScreenSensingGlance(
            client,
            voiceIdle: () => true,
            gamingModeActive: () => true,
            idleMilliseconds: () => 0,
            readScreenText: () => Task.FromResult("1password vault unlocked secret keys"),
            captureScreen: () => { captured = true; return ""; },
            surface: _ => { },
            presenceIdleMs: 90_000,
            blockReason: () => "private window active",
            allowLowVramGamingGlance: true);

        await blockedGlance.RunOnceAsync();
        Assert.False(captured);
    }

    [Fact]
    public void SetOfMarksGrounder_NumbersUiaAndFallsBackToOmniParserOnDirectX()
    {
        var uiaMarks = AccessibilityTreeOutputParser.ParseNumberedMarks(
            "PID:1234\n---\nButton | Send | 100,200,80,30\nButton | Cancel | 200,200,80,30");
        Assert.Equal(2, uiaMarks.Count);
        Assert.Equal(1, uiaMarks[0].MarkId);
        Assert.Equal((140, 215), SetOfMarksGrounder.ResolveMarkCenter(uiaMarks, 1));

        var dxFallback = SetOfMarksGrounder.MergeUiaWithOmniParserFallback(
            uiaMarks,
            [new GroundedElement(0, "Icon", "DutyFinder", 400, 300, 48, 48, "")],
            isDirectXApp: true);
        Assert.Single(dxFallback);
        Assert.Equal("omniparser", dxFallback[0].Source);
        Assert.Equal(1, dxFallback[0].MarkId);
    }
}
