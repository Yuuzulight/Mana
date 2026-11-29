using System;
using System.Diagnostics;

namespace Mana.NativeLauncher;

internal enum ParalinguisticEvent
{
    None,
    Laughter,
    Sigh,
    Hesitation,
    Applause,
    Cough,
}

internal readonly record struct ParalinguisticResult(
    ParalinguisticEvent Event,
    float Confidence,
    string? SuggestedEmotion,
    bool SuppressBargeIn,
    double InferenceMs);

internal readonly record struct VapProjection(
    float EndOfTurnProbability,
    int PredictedHandoffMs,
    bool ReadyToRespond);

// Wave 3C #65: Predictive Voice Activity Projection (<200ms turn-taking handoff).
internal static class VoiceActivityProjector
{
    public const int TargetMaxHandoffMs = 200;

    public static VapProjection ProjectTurnTake(
        float smartTurnProb,
        double trailingSilenceMs,
        double rmsDbfs,
        float threshold = 0.5f,
        ParalinguisticResult? paralinguistic = null)
    {
        if (paralinguistic?.Event == ParalinguisticEvent.Hesitation && trailingSilenceMs < 650)
        {
            return new VapProjection(Math.Min(smartTurnProb, 0.35f), 450, false);
        }

        if (smartTurnProb >= 0.75f && trailingSilenceMs >= 120.0)
        {
            return new VapProjection(smartTurnProb, 140, true);
        }

        if (smartTurnProb >= threshold && trailingSilenceMs >= 180.0 && rmsDbfs < -40.0)
        {
            return new VapProjection(smartTurnProb, 180, true);
        }

        var estDelay = (int)Math.Clamp(600.0 - smartTurnProb * 350.0, TargetMaxHandoffMs, 800.0);
        return new VapProjection(smartTurnProb, estDelay, false);
    }
}

// Wave 3C #66: Fast CPU (<30ms) paralinguistic detector routing emotion/barge-in signals.
internal static class SenseVoiceClassifier
{
    public static ParalinguisticResult ClassifyFrame(
        ReadOnlySpan<float> samples,
        int sampleRate,
        ParalinguisticEvent? modelEventOverride = null,
        float? modelConfidenceOverride = null)
    {
        var sw = Stopwatch.StartNew();
        if (modelEventOverride is { } forced)
        {
            sw.Stop();
            return BuildResult(forced, modelConfidenceOverride ?? 0.9f, sw.Elapsed.TotalMilliseconds);
        }

        if (samples.Length == 0 || sampleRate <= 0)
        {
            sw.Stop();
            return BuildResult(ParalinguisticEvent.None, 0f, sw.Elapsed.TotalMilliseconds);
        }

        double energySum = 0.0;
        int zcrCount = 0;
        for (int i = 0; i < samples.Length; i++)
        {
            double s = samples[i];
            energySum += s * s;
            if (i > 0 && ((samples[i - 1] >= 0f && s < 0f) || (samples[i - 1] < 0f && s >= 0f)))
            {
                zcrCount++;
            }
        }

        double rms = Math.Sqrt(energySum / samples.Length);
        double zcr = (double)zcrCount / Math.Max(1, samples.Length - 1);
        sw.Stop();

        if (rms > 0.14 && zcr > 0.22)
        {
            return BuildResult(ParalinguisticEvent.Laughter, 0.78f, sw.Elapsed.TotalMilliseconds);
        }
        if (rms > 0.22 && zcr > 0.35)
        {
            return BuildResult(ParalinguisticEvent.Cough, 0.72f, sw.Elapsed.TotalMilliseconds);
        }
        if (rms > 0.015 && rms < 0.06 && zcr < 0.08)
        {
            return BuildResult(ParalinguisticEvent.Sigh, 0.68f, sw.Elapsed.TotalMilliseconds);
        }

        return BuildResult(ParalinguisticEvent.None, 0f, sw.Elapsed.TotalMilliseconds);
    }

    private static ParalinguisticResult BuildResult(ParalinguisticEvent ev, float confidence, double ms) => ev switch
    {
        ParalinguisticEvent.Laughter => new(ev, confidence, "happy", SuppressBargeIn: true, ms),
        ParalinguisticEvent.Sigh => new(ev, confidence, "sad", SuppressBargeIn: true, ms),
        ParalinguisticEvent.Hesitation => new(ev, confidence, null, SuppressBargeIn: true, ms),
        ParalinguisticEvent.Cough => new(ev, confidence, null, SuppressBargeIn: true, ms),
        ParalinguisticEvent.Applause => new(ev, confidence, "happy", SuppressBargeIn: true, ms),
        _ => new(ParalinguisticEvent.None, confidence, null, SuppressBargeIn: false, ms),
    };
}
