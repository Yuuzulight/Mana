using System.Diagnostics;
using System.Text.Json;
using System.Windows.Forms;

namespace Mana.NativeLauncher;

internal static class SpriteFallbackBenchmark
{
    public const string Argument = "--benchmark-sprite-fallback";
    private const int IntervalMs = 100;
    private const int PhaseTicks = 120;
    private const int SampleRate = 24000;

    private sealed record Phase(double WallSeconds, double CpuPercentOfOneCore,
        long WorkingSetMedianBytes, long PrivateMedianBytes, long PresentedFrames,
        int MemorySamples, long MaxTickDelayMs);

    public static int Run(string[] args)
    {
        if (args is not [Argument, var root, var renderer, var reportPath] ||
            renderer is not ("png" or "sylphira"))
        {
            Console.Error.WriteLine($"Usage {Argument} <fixture-root> <png|sylphira> <result.json>");
            return 2;
        }

        try
        {
            var useSylphira = renderer == "sylphira";
            Environment.SetEnvironmentVariable("MANA_SYLPHIRA_SPRITES", useSylphira ? "1" : "0");
            Environment.SetEnvironmentVariable("MANA_AVATAR_WIDTH", "234");
            Environment.SetEnvironmentVariable("MANA_AVATAR_HEIGHT", "288");
            Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
            ApplicationConfiguration.Initialize();

            var settings = new ManaSettingsStore { OverlayFraming = "full", OverlayScale = 1f, AvatarClickThrough = true };
            using var process = Process.GetCurrentProcess();
            using var overlay = new AvatarOverlayForm(root, partner: true, fixtureSettings: settings);
            Phase? idle = null;
            Phase? talking = null;
            Exception? failure = null;

            // The fixture runs the same layered window and audio-derived mouth
            // input as Mana without opening its chat, tray or backend.
            overlay.Shown += async (_, _) =>
            {
                try
                {
                    var before = overlay.PresentedFrames;
                    overlay.SetFraming("full", 1f);
                    if (overlay.PresentedFrames == before || overlay.UsesSylphiraSprites != useSylphira)
                    {
                        throw new InvalidOperationException("The requested sprite renderer did not present a fixture frame.");
                    }
                    await Task.Delay(750);
                    idle = await Measure(process, overlay);
                    talking = await Measure(process, overlay, SpeechInput(overlay));
                    if (idle.PresentedFrames != 0 || talking.PresentedFrames == 0 ||
                        overlay.UsesSylphiraSprites != useSylphira)
                    {
                        throw new InvalidOperationException("The sprite fixture did not produce the expected idle and speaking phases.");
                    }
                }
                catch (Exception error)
                {
                    failure = error;
                }
                finally
                {
                    overlay.Close();
                }
            };

            Application.Run(overlay);
            if (idle is null || talking is null || failure is not null)
            {
                throw new InvalidOperationException("The sprite benchmark did not complete.", failure);
            }

            File.WriteAllText(reportPath, JsonSerializer.Serialize(new
            {
                Renderer = renderer,
                InputIntervalMs = IntervalMs,
                TicksPerPhase = PhaseTicks,
                Idle = idle,
                Talking = talking,
            }, new JsonSerializerOptions { WriteIndented = true }));
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            return 1;
        }
    }

    private static Action<int> SpeechInput(AvatarOverlayForm overlay)
    {
        var tone = Enumerable.Range(0, 512)
            .Select(i => 0.25f * MathF.Sin(i * 2 * MathF.PI * 220 / SampleRate)).ToArray();
        var silence = new float[tone.Length];
        var speaking = false;
        return tick =>
        {
            // Each two-second period has 1.5 seconds of speech with an
            // alternating mouth level, followed by half a second of rest.
            var speakingNow = tick % 20 < 15;
            if (speakingNow != speaking)
            {
                speaking = speakingNow;
                overlay.SetState(speaking ? AvatarState.Talking : AvatarState.Idle);
            }
            if (speaking)
            {
                overlay.LipSyncDriver.OnSamplesPlayed(tick % 4 < 2 ? tone : silence, SampleRate);
            }
        };
    }

    private static async Task<Phase> Measure(Process process, AvatarOverlayForm overlay, Action<int>? input = null)
    {
        var workingSet = new List<long>();
        var privateMemory = new List<long>();
        var frames = overlay.PresentedFrames;
        process.Refresh();
        var cpuStart = process.TotalProcessorTime;
        var clock = Stopwatch.StartNew();
        long maxTickDelay = 0;
        for (var tick = 0; tick <= PhaseTicks; tick++)
        {
            var wait = tick * IntervalMs - clock.ElapsedMilliseconds;
            if (wait > 0)
            {
                await Task.Delay((int)wait);
            }
            if (tick < PhaseTicks)
            {
                maxTickDelay = Math.Max(maxTickDelay, clock.ElapsedMilliseconds - tick * IntervalMs);
                input?.Invoke(tick);
            }
            if (tick % 5 == 0)
            {
                process.Refresh();
                workingSet.Add(process.WorkingSet64);
                privateMemory.Add(process.PrivateMemorySize64);
            }
        }
        var wall = clock.Elapsed.TotalSeconds;
        process.Refresh();
        var cpu = (process.TotalProcessorTime - cpuStart).TotalSeconds / wall * 100;
        workingSet.Sort();
        privateMemory.Sort();
        return new Phase(wall, cpu, workingSet[workingSet.Count / 2],
            privateMemory[privateMemory.Count / 2], overlay.PresentedFrames - frames,
            workingSet.Count, maxTickDelay);
    }
}
