using System;
using System.IO;
using NAudio.CoreAudioApi;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;

namespace Mana.NativeLauncher;

// Plays one synthesized WAV clip start-to-finish. PlayAsync (below) lets a
// caller sequence several clips back-to-back (sub-project 2) and tells them
// apart from an external interruption (sub-project 3's barge-in); still no
// lip-sync analysis tap (sub-project 4's job) -- deliberately the thinnest
// wrapper that covers all three.
internal sealed class AudioPlayer : IDisposable
{
    // #479 sub-project 4: when set, every Play() taps the actual PCM
    // samples as they're read for playback (not the source WAV bytes
    // up front -- this fires in real time, roughly in sync with what's
    // audibly playing) for lip-sync analysis. Null by default (every
    // pre-existing caller/test) -- no tap, no behavior change.
    private readonly SamplesReadHandler? onSamplesPlayed;

    public AudioPlayer(SamplesReadHandler? onSamplesPlayed = null)
    {
        this.onSamplesPlayed = onSamplesPlayed;
    }

    public event Action? PlaybackCompleted;

    // #479 sub-project 3: fired by Stop() specifically when it cuts off a
    // clip that hadn't finished playing yet -- distinct from
    // PlaybackCompleted, which only ever means "reached the end of the
    // file naturally". Needed so a caller (VoiceLoop's barge-in trigger)
    // can tell PlayAsync's awaiter "you were interrupted, not completed"
    // instead of that Task just hanging forever (Stop() used to suppress
    // PlaybackCompleted entirely for the clip it cut off -- see the
    // currentClipCompletedNaturally comment below for why "stale clip,
    // suppress" and "genuinely interrupted, signal it" are different cases
    // Stop() must distinguish, not just an event rename).
    public event Action? PlaybackInterrupted;

    // Guards output/reader/stream/currentClipCompletedNaturally against
    // concurrent Play()/Stop() calls (e.g. VoiceLoop's capture thread
    // calling Stop() to interrupt while the streaming reply pipeline is
    // mid-Play() on a different thread).
    private readonly object syncRoot = new();

    // Bumped on every Stop() (including the one Play() does internally)
    // so a PlaybackStopped callback that belongs to a clip we've already
    // moved on from can tell it's stale and skip firing PlaybackCompleted.
    // NAudio's WasapiOut.Stop() calls playThread.Join(), and can raise
    // PlaybackStopped synchronously from that thread before returning --
    // so field mutation happens under the lock, but Stop()/Dispose() calls
    // on NAudio objects always happen AFTER releasing it, to avoid the
    // handler deadlocking against a lock its own triggering call is holding.
    private int generation;

    // Tracks whether the CURRENT generation's clip has already reached its
    // own natural PlaybackStopped (end of file) before Stop() is called on
    // it. Without this, Stop() couldn't tell "genuinely cutting off a clip
    // that was still playing" (a real interruption) from "cleaning up a
    // clip that already finished naturally and just hasn't been nulled out
    // yet" (e.g. Play() being called again for the next chunk in a
    // sequence -- its internal Stop() call would otherwise misreport the
    // PREVIOUS, already-finished chunk as "interrupted").
    private bool currentClipCompletedNaturally;

    private WasapiOut? output;
    private WaveFileReader? reader;
    private MemoryStream? stream;
    private VolumeSampleProvider? gain;
    private float volume = 1f;

    // #665: 0..1, kept across clips -- VoiceLoop ducks her while it decides
    // whether talking over her is a real interruption. Applied to her own
    // samples: WasapiOut.Volume is the device's master volume (every app).
    public float Volume
    {
        get
        {
            lock (syncRoot)
            {
                return volume;
            }
        }
        set
        {
            lock (syncRoot)
            {
                volume = Math.Clamp(value, 0f, 1f);
                if (gain is not null)
                {
                    gain.Volume = volume;
                }
            }
        }
    }

    public void Play(byte[] wavBytes)
    {
        Stop();

        lock (syncRoot)
        {
            stream = new MemoryStream(wavBytes);
            reader = new WaveFileReader(stream);
            StartPlayback(reader.ToSampleProvider());
        }
    }

    private void StartPlayback(ISampleProvider samples)
    {
        if (onSamplesPlayed is not null)
        {
            samples = new TappingSampleProvider(samples, onSamplesPlayed);
        }
        gain = new VolumeSampleProvider(samples) { Volume = volume };
        var newOutput = new WasapiOut(AudioClientShareMode.Shared, latency: 100);
        newOutput.Init(gain.ToWaveProvider());

        var myGeneration = ++generation;
        currentClipCompletedNaturally = false;
        newOutput.PlaybackStopped += (_, _) =>
        {
            lock (syncRoot)
            {
                if (generation != myGeneration) return;
                currentClipCompletedNaturally = true;
            }
            PlaybackCompleted?.Invoke();
        };

        output = newOutput;
        newOutput.Play();
    }

    // Issue #331 (#479 sub-project 2): the streaming reply pipeline plays a
    // sequence of TTS chunks back-to-back, awaiting each one's completion
    // before starting the next (so one-ahead synthesis pipelining never
    // overlaps two Play() calls). Wraps the existing event-based
    // Play()/PlaybackCompleted pair in a Task instead of making every
    // caller hand-roll its own one-shot subscribe/unsubscribe.
    //
    // Returns true if the clip reached its natural end, false if Stop() cut
    // it off first (#479 sub-project 3: a barge-in interruption) -- callers
    // that need to react differently to "finished" vs "cut off mid-clip"
    // (e.g. stop queuing further chunks) check this instead of just
    // awaiting completion.
    // A WAV's length, or zero if it can't be read.
    public static TimeSpan Duration(byte[] wavBytes)
    {
        try
        {
            using var reader = new WaveFileReader(new MemoryStream(wavBytes));
            return reader.TotalTime;
        }
        catch (Exception)
        {
            return TimeSpan.Zero;
        }
    }

    public Task<bool> PlayAsync(byte[] wavBytes) => WaitForPlayback(() => Play(wavBytes));

    private Task<bool> WaitForPlayback(Action start)
    {
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        void OnCompleted()
        {
            PlaybackCompleted -= OnCompleted;
            PlaybackInterrupted -= OnInterrupted;
            tcs.TrySetResult(true);
        }

        void OnInterrupted()
        {
            PlaybackCompleted -= OnCompleted;
            PlaybackInterrupted -= OnInterrupted;
            tcs.TrySetResult(false);
        }

        PlaybackCompleted += OnCompleted;
        PlaybackInterrupted += OnInterrupted;
        try
        {
            start();
        }
        catch
        {
            PlaybackCompleted -= OnCompleted;
            PlaybackInterrupted -= OnInterrupted;
            throw;
        }

        return tcs.Task;
    }

    public async Task<bool> PlayPcmAsync(Stream pcm, int sampleRate, CancellationToken cancellationToken)
    {
        using var transfer = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var bytes = new byte[16385];
        var count = await pcm.ReadAtLeastAsync(bytes.AsMemory(0, bytes.Length - 1), 2, false, transfer.Token).ConfigureAwait(false);
        if (count < 2) throw new InvalidDataException("The synthesis stream did not contain PCM audio.");

        var provider = new StreamingPcmProvider(sampleRate);
        provider.Add(bytes, count & ~1);
        var carry = count & 1;
        if (carry != 0) bytes[0] = bytes[count - 1];

        var playback = WaitForPlayback(() =>
        {
            Stop();
            lock (syncRoot)
            {
                StartPlayback(provider.ToSampleProvider());
            }
        });
        using var stopOnCancellation = cancellationToken.Register(Stop);
        var pump = PumpAsync();
        try
        {
            if (await Task.WhenAny(playback, pump).ConfigureAwait(false) == pump)
                await pump.ConfigureAwait(false);
            return await playback.ConfigureAwait(false);
        }
        catch
        {
            if (!playback.IsCompleted) Stop();
            throw;
        }
        finally
        {
            transfer.Cancel();
            try { await pump.ConfigureAwait(false); }
            catch (OperationCanceledException) when (transfer.IsCancellationRequested) { }
        }

        async Task PumpAsync()
        {
            try
            {
                int read;
                while ((read = await pcm.ReadAsync(bytes.AsMemory(carry, bytes.Length - carry), transfer.Token).ConfigureAwait(false)) > 0)
                {
                    count = read + carry;
                    while (provider.BufferedBytes > sampleRate * 4)
                        await Task.Delay(20, transfer.Token).ConfigureAwait(false);
                    provider.Add(bytes, count & ~1);
                    carry = count & 1;
                    if (carry != 0) bytes[0] = bytes[count - 1];
                }
                if (carry != 0) throw new InvalidDataException("The PCM synthesis stream ended mid-sample.");
            }
            finally
            {
                provider.Complete();
            }
        }
    }

    private sealed class StreamingPcmProvider(int sampleRate) : IWaveProvider
    {
        private readonly object gate = new();
        private readonly BufferedWaveProvider buffer = new(new WaveFormat(sampleRate, 16, 1)) { ReadFully = false };
        private bool complete;

        public WaveFormat WaveFormat => buffer.WaveFormat;
        public int BufferedBytes => buffer.BufferedBytes;

        public void Add(byte[] bytes, int count)
        {
            lock (gate) buffer.AddSamples(bytes, 0, count);
        }

        public void Complete()
        {
            lock (gate) complete = true;
        }

        public int Read(byte[] bytes, int offset, int count)
        {
            lock (gate)
            {
                int read = buffer.Read(bytes, offset, count);
                if (complete) return read;
                Array.Clear(bytes, offset + read, count - read);
                return count;
            }
        }
    }

    public void Stop()
    {
        WasapiOut? toStop;
        WaveFileReader? toDisposeReader;
        MemoryStream? toDisposeStream;
        bool wasInterrupted;

        lock (syncRoot)
        {
            generation++; // invalidate any in-flight PlaybackStopped callback for the current clip
            wasInterrupted = output is not null && !currentClipCompletedNaturally;
            toStop = output;
            toDisposeReader = reader;
            toDisposeStream = stream;
            output = null;
            reader = null;
            stream = null;
        }

        toStop?.Stop();
        toStop?.Dispose();
        toDisposeReader?.Dispose();
        toDisposeStream?.Dispose();

        if (wasInterrupted)
        {
            PlaybackInterrupted?.Invoke();
        }
    }

    public void Dispose() => Stop();
}
