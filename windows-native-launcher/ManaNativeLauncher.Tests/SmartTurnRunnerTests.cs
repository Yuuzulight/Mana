using System;
using System.Buffers.Binary;
using System.IO;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

public class SmartTurnRunnerTests
{
    internal static readonly string ModelPath = Path.Combine(
        AppContext.BaseDirectory, "..", "..", "..", "..", "assets", "turn", SmartTurnRunner.ModelFileName);

    // #909: the model only knows Whisper's features. Expected values are from
    // transformers' WhisperFeatureExtractor(chunk_length=8) on the same 1.5s
    // signal, front-padded to 8s the way pipecat's inference.py does.
    [Theory]
    [InlineData(0, 0, -0.07803667f)]
    [InlineData(5, 700, 1.6697735f)]
    [InlineData(10, 799, 0.9586932f)]
    [InlineData(20, 649, 0.1490587f)]
    [InlineData(40, 760, -0.0940375f)]
    [InlineData(79, 799, -0.0005764f)]
    public void LogMel_MatchesWhisperFeatureExtractor(int mel, int frame, float expected)
    {
        var samples = new short[24000];
        for (var n = 0; n < samples.Length; n++)
        {
            var x = 0.3 * Math.Sin(2 * Math.PI * 220 * n / 16000) * (n / 24000.0) + 0.1 * Math.Sin(2 * Math.PI * 3000 * n / 16000);
            samples[n] = (short)(x * 32767);
        }

        var features = SmartTurnRunner.LogMel(samples);

        Assert.Equal(SmartTurnRunner.MelBins * SmartTurnRunner.Frames, features.Length);
        Assert.Equal(expected, features[mel * SmartTurnRunner.Frames + frame], 0.002f);
    }

    [Theory]
    [InlineData(null, 0.5f)]
    [InlineData("0.7", 0.7f)]
    [InlineData("2", 0.5f)]
    [InlineData("off", null)]
    [InlineData(" OFF ", null)]
    [InlineData("0", null)]
    public void ResolveThreshold_ReadsMANA_SMART_TURN(string? env, float? expected)
    {
        Assert.Equal(expected, SmartTurnRunner.ResolveThreshold(env));
    }

    [SmartTurnModelFact]
    public void PredictComplete_ReturnsAProbability()
    {
        using var runner = new SmartTurnRunner(ModelPath);
        var samples = new short[3 * 16000];
        var rng = new Random(1);
        for (var i = 0; i < samples.Length; i++)
        {
            samples[i] = (short)rng.Next(-4000, 4000);
        }

        var p = runner.PredictComplete(samples);

        Assert.InRange(p, 0f, 1f);
    }

    [Theory]
    [InlineData("0.7", false, 0.3, 0.7f)]
    [InlineData("off", true, 0.6, null)]
    [InlineData("0", true, 0.6, null)]
    [InlineData(null, false, 0.6, null)]
    [InlineData("   ", false, 0.6, null)]
    [InlineData(null, true, 0.65, 0.65f)]
    [InlineData("", null, 0.35, 0.35f)]
    [InlineData(null, true, null, 0.5f)]
    [InlineData(null, true, 1.2, 0.5f)]
    [InlineData(null, true, 0.0, 0.5f)]
    public void ResolveThreshold_EnvOverridesSavedAndDefault(string? env, bool? savedEnabled, double? savedThreshold, float? expected)
    {
        Assert.Equal(expected, SmartTurnRunner.ResolveThreshold(env, savedEnabled, savedThreshold));
    }

    [Fact]
    public void ManaSettingsStore_Persists_SmartTurnSettings()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "mana-smart-turn-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var path = Path.Combine(tempDir, "settings.json");

        try
        {
            var store = new ManaSettingsStore { SmartTurnEnabled = false, SmartTurnThreshold = 0.65 };
            store.Save(path);

            var reloaded = ManaSettingsStore.Load(path);
            Assert.False(reloaded.SmartTurnEnabled);
            Assert.Equal(0.65, reloaded.SmartTurnThreshold);
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void SmartTurnBenchmark_LoadWav16kPcm_ParsesPcmAndRejectsInvalidRate()
    {
        short[] expected = [0, 1234, -5678, 32000];
        var wav = BuildPcmWav(expected, sampleRate: 16000, channels: 1);
        var parsed = SmartTurnBenchmark.LoadWav16kPcm(wav);
        Assert.Equal(expected, parsed);

        var wrongRate = BuildPcmWav(expected, sampleRate: 24000, channels: 1);
        Assert.Throws<InvalidDataException>(() => SmartTurnBenchmark.LoadWav16kPcm(wrongRate));
    }

    [Fact]
    public void SmartTurnBenchmark_EvaluateComparison_ComputesBeforeAndAfterDeltas()
    {
        var samples = new[]
        {
            new SmartTurnSample("punctuated-done", new short[1600], "That is all.", ExpectedComplete: true),
            new SmartTurnSample("unpunctuated-done", new short[1600], "Sounds good", ExpectedComplete: true),
            new SmartTurnSample("unpunctuated-midturn", new short[1600], "I went there", ExpectedComplete: false),
            new SmartTurnSample("trailing-and", new short[1600], "I think so and", ExpectedComplete: false),
        };

        var results = SmartTurnBenchmark.EvaluateComparison(
            samples,
            buf => ReferenceEquals(buf, samples[2].Samples) ? 0.2f : 0.85f,
            threshold: 0.5f);

        Assert.Equal(4, results.Count);

        Assert.Equal((800L, "complete", 500L, "complete+turn", -300L, true),
            (results[0].BeforeSilenceMs, results[0].BeforeReason, results[0].AfterSilenceMs, results[0].AfterReason, results[0].DeltaSilenceMs, results[0].PredictedComplete));

        Assert.Equal((2200L, "default", 800L, "turn", -1400L, true),
            (results[1].BeforeSilenceMs, results[1].BeforeReason, results[1].AfterSilenceMs, results[1].AfterReason, results[1].DeltaSilenceMs, results[1].PredictedComplete));

        Assert.Equal((2200L, "default", 3500L, "midturn", 1300L, false),
            (results[2].BeforeSilenceMs, results[2].BeforeReason, results[2].AfterSilenceMs, results[2].AfterReason, results[2].DeltaSilenceMs, results[2].PredictedComplete));

        Assert.Equal((3500L, "trailing", 3500L, "trailing", 0L, true),
            (results[3].BeforeSilenceMs, results[3].BeforeReason, results[3].AfterSilenceMs, results[3].AfterReason, results[3].DeltaSilenceMs, results[3].PredictedComplete));

        var noModel = SmartTurnBenchmark.EvaluateComparison(samples, (SmartTurnRunner?)null);
        Assert.All(noModel, r =>
        {
            Assert.Null(r.PComplete);
            Assert.Equal(r.BeforeSilenceMs, r.AfterSilenceMs);
            Assert.Equal(0L, r.DeltaSilenceMs);
        });

        var report = SmartTurnBenchmark.FormatReport(results);
        Assert.Contains("complete+turn", report);
        Assert.Contains("-1400ms", report);
    }

    [SmartTurnModelFact]
    public void SmartTurnBenchmark_EvaluateComparison_RunsRealOnnxModel()
    {
        using var runner = new SmartTurnRunner(ModelPath);
        var tone = new short[24000];
        for (var i = 0; i < tone.Length; i++)
        {
            tone[i] = (short)(8000 * Math.Sin(2 * Math.PI * 200 * i / 16000.0) * (1.0 - i / (double)tone.Length));
        }

        var results = SmartTurnBenchmark.EvaluateComparison(
            new[]
            {
                new SmartTurnSample("falling-tone", tone, "All done"),
                new SmartTurnSample("punctuated", tone, "All done."),
            },
            runner);

        Assert.Equal(2, results.Count);
        Assert.All(results, r =>
        {
            Assert.NotNull(r.PComplete);
            Assert.InRange(r.PComplete!.Value, 0f, 1f);
            Assert.True(r.LatencyMs >= 0);
            Assert.Equal(r.AfterSilenceMs - r.BeforeSilenceMs, r.DeltaSilenceMs);
        });
    }

    private static byte[] BuildPcmWav(short[] samples, int sampleRate, short channels)
    {
        var dataBytes = samples.Length * sizeof(short);
        var buf = new byte[44 + dataBytes];
        System.Text.Encoding.ASCII.GetBytes("RIFF").CopyTo(buf, 0);
        BinaryPrimitives.WriteInt32LittleEndian(buf.AsSpan(4, 4), 36 + dataBytes);
        System.Text.Encoding.ASCII.GetBytes("WAVE").CopyTo(buf, 8);
        System.Text.Encoding.ASCII.GetBytes("fmt ").CopyTo(buf, 12);
        BinaryPrimitives.WriteInt32LittleEndian(buf.AsSpan(16, 4), 16);
        BinaryPrimitives.WriteInt16LittleEndian(buf.AsSpan(20, 2), 1); // PCM
        BinaryPrimitives.WriteInt16LittleEndian(buf.AsSpan(22, 2), channels);
        BinaryPrimitives.WriteInt32LittleEndian(buf.AsSpan(24, 4), sampleRate);
        BinaryPrimitives.WriteInt32LittleEndian(buf.AsSpan(28, 4), sampleRate * channels * 2);
        BinaryPrimitives.WriteInt16LittleEndian(buf.AsSpan(32, 2), (short)(channels * 2));
        BinaryPrimitives.WriteInt16LittleEndian(buf.AsSpan(34, 2), 16);
        System.Text.Encoding.ASCII.GetBytes("data").CopyTo(buf, 36);
        BinaryPrimitives.WriteInt32LittleEndian(buf.AsSpan(40, 4), dataBytes);
        for (var i = 0; i < samples.Length; i++)
        {
            BinaryPrimitives.WriteInt16LittleEndian(buf.AsSpan(44 + i * 2, 2), samples[i]);
        }
        return buf;
    }
}

internal sealed class SmartTurnModelFactAttribute : FactAttribute
{
    public SmartTurnModelFactAttribute()
    {
        if (!File.Exists(SmartTurnRunnerTests.ModelPath))
        {
            Skip = "Smart Turn model not available";
        }
    }
}
