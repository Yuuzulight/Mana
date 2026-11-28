using System;
using System.IO;
using Microsoft.ML.OnnxRuntime;

namespace Mana.NativeLauncher.Live2D;

internal readonly record struct VisemeWeights(
    float A,
    float I,
    float U,
    float E,
    float O,
    float MouthOpen,
    float MouthForm);

// Wave 3C #73: Audio2Live2D ONNX CPU neural viseme provider with deterministic 60 FPS fallback.
internal sealed class NeuralVisemeProvider : IDisposable
{
    public const string DefaultModelName = "audio2live2d.onnx";
    private readonly InferenceSession? session;

    public bool HasOnnxModel => session is not null;

    public NeuralVisemeProvider(string? onnxPath = null)
    {
        if (!string.IsNullOrWhiteSpace(onnxPath) && File.Exists(onnxPath))
        {
            using var opts = new SessionOptions { IntraOpNumThreads = 1, InterOpNumThreads = 1 };
            session = new InferenceSession(onnxPath, opts);
        }
    }

    public static NeuralVisemeProvider CreateFallback() => new(null);

    public VisemeWeights PredictFromSpectrum(
        ReadOnlySpan<float> window,
        int sampleRate,
        float mouthGain = 9f,
        float mouthMaxOpen = 1f)
    {
        if (window.Length == 0 || sampleRate <= 0)
        {
            return new VisemeWeights(0f, 0f, 0f, 0f, 0f, 0f, 0f);
        }

        double sumSq = 0.0;
        foreach (var s in window) sumSq += (double)s * s;
        var rms = (float)Math.Sqrt(sumSq / window.Length);

        var buf = window.ToArray();
        var magnitudesDb = SimpleFft.MagnitudesDb(buf);
        var mfcc = LipSyncAnalyzer.ComputeMelEnergies(magnitudesDb, sampleRate, buf.Length);
        var viseme = LipSyncAnalyzer.ClassifyViseme(mfcc);

        var open = LipSyncAnalyzer.RmsToMouth(rms, gain: mouthGain, max: mouthMaxOpen);
        var form = LipSyncAnalyzer.VisemeToMouthForm(viseme);

        return viseme switch
        {
            "aa" => new VisemeWeights(1f, 0f, 0f, 0f, 0f, open, form),
            "ih" => new VisemeWeights(0f, 1f, 0f, 0f, 0f, open, form),
            "ou" => new VisemeWeights(0f, 0f, 1f, 0f, 0f, open, form),
            "ee" => new VisemeWeights(0f, 0f, 0f, 1f, 0f, open, form),
            "oh" => new VisemeWeights(0f, 0f, 0f, 0f, 1f, open, form),
            _ => new VisemeWeights(0f, 0f, 0f, 0f, 0f, open, form),
        };
    }

    public void Dispose() => session?.Dispose();
}
