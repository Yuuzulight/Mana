using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;

namespace Mana.NativeLauncher;

// #909: before/after evaluator comparing legacy end-of-turn silence/transcript
// rules against RecordingSegmenter.WithSmartTurn + SmartTurnRunner.
internal sealed record SmartTurnSample(
    string Name,
    short[] Samples,
    string? Transcript = null,
    bool? ExpectedComplete = null);

internal sealed record SmartTurnComparisonResult(
    string Name,
    long BeforeSilenceMs,
    string BeforeReason,
    long AfterSilenceMs,
    string AfterReason,
    float? PComplete,
    double LatencyMs,
    long DeltaSilenceMs,
    bool? ExpectedComplete = null,
    bool? PredictedComplete = null);

internal static class SmartTurnBenchmark
{
    internal const int ExpectedSampleRate = SileroVadRunner.SampleRate;

    internal static short[] LoadWav16kPcm(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        using var stream = File.OpenRead(path);
        return LoadWav16kPcm(stream);
    }

    internal static short[] LoadWav16kPcm(byte[] wavBytes)
    {
        ArgumentNullException.ThrowIfNull(wavBytes);
        using var stream = new MemoryStream(wavBytes, writable: false);
        return LoadWav16kPcm(stream);
    }

    internal static short[] LoadWav16kPcm(Stream stream)
    {
        ArgumentNullException.ThrowIfNull(stream);
        using var reader = new BinaryReader(stream, Encoding.ASCII, leaveOpen: true);

        if (stream.Length - stream.Position < 12)
        {
            throw new InvalidDataException("WAV stream is too short.");
        }

        var riff = Encoding.ASCII.GetString(reader.ReadBytes(4));
        _ = reader.ReadUInt32(); // RIFF payload size
        var wave = Encoding.ASCII.GetString(reader.ReadBytes(4));
        if (riff != "RIFF" || wave != "WAVE")
        {
            throw new InvalidDataException("Expected RIFF/WAVE header.");
        }

        ushort? channels = null;
        uint? sampleRate = null;
        ushort? bitsPerSample = null;
        byte[]? dataBytes = null;

        while (stream.Position + 8 <= stream.Length)
        {
            var chunkId = Encoding.ASCII.GetString(reader.ReadBytes(4));
            var chunkSize = reader.ReadUInt32();
            var remaining = stream.Length - stream.Position;
            if (chunkSize > remaining)
            {
                throw new InvalidDataException($"WAV chunk '{chunkId}' exceeds stream length.");
            }

            if (chunkId == "fmt ")
            {
                if (chunkSize < 16)
                {
                    throw new InvalidDataException("WAV fmt chunk is truncated.");
                }
                var audioFormat = reader.ReadUInt16();
                var ch = reader.ReadUInt16();
                var sr = reader.ReadUInt32();
                _ = reader.ReadUInt32(); // byteRate
                _ = reader.ReadUInt16(); // blockAlign
                var bps = reader.ReadUInt16();
                if (chunkSize > 16)
                {
                    SkipBytes(reader, (int)(chunkSize - 16));
                }
                if (audioFormat != 1)
                {
                    throw new InvalidDataException($"Unsupported WAV format {audioFormat}; expected PCM (1).");
                }
                if (ch == 0)
                {
                    throw new InvalidDataException("WAV channel count must be positive.");
                }
                if (sr != ExpectedSampleRate)
                {
                    throw new InvalidDataException($"Unsupported WAV sample rate {sr} Hz; expected {ExpectedSampleRate} Hz.");
                }
                if (bps != 16)
                {
                    throw new InvalidDataException($"Unsupported WAV bit depth {bps}; expected 16-bit PCM.");
                }
                channels = ch;
                sampleRate = sr;
                bitsPerSample = bps;
            }
            else if (chunkId == "data")
            {
                dataBytes = reader.ReadBytes(checked((int)chunkSize));
            }
            else
            {
                SkipBytes(reader, checked((int)chunkSize));
            }

            if ((chunkSize & 1) == 1 && stream.Position < stream.Length)
            {
                _ = reader.ReadByte();
            }
        }

        if (channels is null || sampleRate is null || bitsPerSample is null)
        {
            throw new InvalidDataException("WAV is missing a 'fmt ' chunk.");
        }
        if (dataBytes is null)
        {
            throw new InvalidDataException("WAV is missing a 'data' chunk.");
        }

        var chCount = channels.Value;
        var bytesPerFrame = chCount * 2;
        var frameCount = dataBytes.Length / bytesPerFrame;
        var samples = new short[frameCount];
        var span = dataBytes.AsSpan();
        if (chCount == 1)
        {
            for (var i = 0; i < frameCount; i++)
            {
                samples[i] = BinaryPrimitives.ReadInt16LittleEndian(span.Slice(i * 2, 2));
            }
        }
        else
        {
            for (var i = 0; i < frameCount; i++)
            {
                long sum = 0;
                var frameOffset = i * bytesPerFrame;
                for (var c = 0; c < chCount; c++)
                {
                    sum += BinaryPrimitives.ReadInt16LittleEndian(span.Slice(frameOffset + c * 2, 2));
                }
                samples[i] = (short)(sum / chCount);
            }
        }
        return samples;
    }

    private static void SkipBytes(BinaryReader reader, int count)
    {
        if (count <= 0)
        {
            return;
        }
        if (reader.BaseStream.CanSeek)
        {
            reader.BaseStream.Seek(count, SeekOrigin.Current);
        }
        else
        {
            _ = reader.ReadBytes(count);
        }
    }

    internal static IReadOnlyList<SmartTurnComparisonResult> EvaluateComparison(
        IEnumerable<SmartTurnSample> samples,
        SmartTurnRunner? runner,
        float threshold = SmartTurnRunner.DefaultThreshold,
        long baseSilenceBufferMs = RecordingSegmenter.DefaultSilenceBufferMs) =>
        EvaluateComparison(
            samples,
            runner is null ? null : samplesBuffer => runner.PredictComplete(samplesBuffer),
            threshold,
            baseSilenceBufferMs);

    internal static IReadOnlyList<SmartTurnComparisonResult> EvaluateComparison(
        IEnumerable<SmartTurnSample> samples,
        Func<short[], float?>? predictComplete,
        float threshold = SmartTurnRunner.DefaultThreshold,
        long baseSilenceBufferMs = RecordingSegmenter.DefaultSilenceBufferMs)
    {
        ArgumentNullException.ThrowIfNull(samples);
        var results = new List<SmartTurnComparisonResult>();
        foreach (var sample in samples)
        {
            var before = RecordingSegmenter.SilenceBufferMsForTranscript(sample.Transcript, baseSilenceBufferMs);
            var stopwatch = Stopwatch.StartNew();
            var pComplete = predictComplete?.Invoke(sample.Samples);
            stopwatch.Stop();

            var after = RecordingSegmenter.WithSmartTurn(before, pComplete, threshold, baseSilenceBufferMs);
            bool? predicted = pComplete is { } prob ? prob >= threshold : null;
            results.Add(new SmartTurnComparisonResult(
                sample.Name,
                before.SilenceBufferMs,
                before.Reason,
                after.SilenceBufferMs,
                after.Reason,
                pComplete,
                stopwatch.Elapsed.TotalMilliseconds,
                after.SilenceBufferMs - before.SilenceBufferMs,
                sample.ExpectedComplete,
                predicted));
        }
        return results;
    }

    internal static string FormatReport(IReadOnlyList<SmartTurnComparisonResult> results)
    {
        ArgumentNullException.ThrowIfNull(results);
        var sb = new StringBuilder();
        sb.AppendLine("Sample | Before (ms/reason) | After (ms/reason) | P(complete) | Delta (ms) | Latency (ms)");
        foreach (var r in results)
        {
            var pText = r.PComplete is { } p ? p.ToString("0.000", CultureInfo.InvariantCulture) : "n/a";
            var deltaText = r.DeltaSilenceMs >= 0 ? "+" + r.DeltaSilenceMs : r.DeltaSilenceMs.ToString(CultureInfo.InvariantCulture);
            sb.AppendLine(string.Create(
                CultureInfo.InvariantCulture,
                $"{r.Name} | {r.BeforeSilenceMs}ms/{r.BeforeReason} | {r.AfterSilenceMs}ms/{r.AfterReason} | {pText} | {deltaText}ms | {r.LatencyMs:F2}ms"));
        }
        return sb.ToString();
    }
}
