using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace Mana.NativeLauncher;

// #689: one launcher per Windows session -- two would fight over the mic,
// the hotkeys and the backend. A second start asks the first to show its
// chat window, then exits.
internal static class SingleInstance
{
    private const string DefaultName = "Mana.NativeLauncher"; // tests pass their own

    // The held mutex (keep it alive for the process), or null if another
    // launcher already runs -- that one has then been asked to show itself.
    public static Mutex? Claim(string name = DefaultName)
    {
        var mutex = new Mutex(true, $@"Local\{name}", out var first);
        if (first)
        {
            return mutex;
        }
        mutex.Dispose();
        AllowSetForegroundWindow(AsfwAny); // so the first launcher may take focus
        if (EventWaitHandle.TryOpenExisting($@"Local\{name}.Show", out var show))
        {
            using (show)
            {
                show.Set();
            }
        }
        return null;
    }

    // #692: releases and disposes the held single-instance mutex (e.g. right
    // before Velopack restarts into an updated version) so the new instance
    // does not exit thinking the old one is still alive.
    public static void ReleaseHeld(Mutex? mutex)
    {
        if (mutex is null)
        {
            return;
        }

        try
        {
            mutex.ReleaseMutex();
        }
        catch (ApplicationException)
        {
            // Not owned by the calling thread or already released.
        }
        catch (ObjectDisposedException)
        {
            // Already disposed.
        }
        finally
        {
            mutex.Dispose();
        }
    }

    // Runs onShow (on a thread-pool thread) each time a second launcher starts.
    public static IDisposable ListenForShow(Action onShow, string name = DefaultName) => Listen($"{name}.Show", onShow);

    // #995: update-mana.ps1 sets Local\Mana.NativeLauncher.Update (apply at
    // a quiet moment) or .UpdateNow once it has pulled and built.
    public static IDisposable ListenForUpdate(bool now, Action onUpdate, string name = DefaultName) =>
        Listen(now ? $"{name}.UpdateNow" : $"{name}.Update", onUpdate);

    // Setting Local\Mana.NativeLauncher.Quit closes Mana the same way the
    // tray's "Exit Mana" does (quit-mana.ps1), so scripts can stop her
    // cleanly instead of killing her processes.
    public static IDisposable ListenForQuit(Action onQuit, string name = DefaultName) => Listen($"{name}.Quit", onQuit);

    private static IDisposable Listen(string eventName, Action onSignal)
    {
        var signal = new EventWaitHandle(false, EventResetMode.AutoReset, $@"Local\{eventName}");
        var registration = ThreadPool.RegisterWaitForSingleObject(signal, (_, _) => onSignal(), null, Timeout.Infinite, executeOnlyOnce: false);
        return new Listener(signal, registration);
    }

    private sealed class Listener(EventWaitHandle signal, RegisteredWaitHandle registration) : IDisposable
    {
        public void Dispose()
        {
            registration.Unregister(null);
            signal.Dispose();
        }
    }

    private const int AsfwAny = -1;

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);
}
