using System;
using System.IO;
using System.Linq;
using System.Windows.Forms;
using Velopack;

namespace Mana.NativeLauncher;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length > 0 && args[0] == SpriteFallbackBenchmark.Argument)
        {
            Environment.ExitCode = SpriteFallbackBenchmark.Run(args);
            return;
        }

        // #692: Velopack installer/updater hooks must run first on startup.
        VelopackApp.Build().Run();

        // #995: a staged build asked to install itself -- no UI of its own.
        if (args.Length >= 2 && args[0] == LauncherUpdate.InstallArg && int.TryParse(args[1], out var oldPid))
        {
            LauncherUpdate.RunInstaller(LauncherUpdate.LiveDir, oldPid, args[2..], TimeSpan.FromMinutes(1));
            return;
        }

        // #689: a second launcher shows the first one's window and exits.
        var instance = SingleInstance.Claim();
        if (instance is null)
        {
            return;
        }

        try
        {
            // #995: a build staged while Mana was closed is installed first.
            var updated = args.Contains(LauncherUpdate.UpdatedArg);
            if (!updated && LauncherUpdate.IsStaged(LauncherUpdate.LiveDir))
            {
                LauncherUpdate.StartInstaller(LauncherUpdate.LiveDir, args);
                return;
            }

            var root = ManaApplicationContext.FindRootDirectory();
            // An exception on the UI thread is logged and Mana carries on,
            // rather than WinForms' Continue/Quit dialog waiting for a click.
            // One on another thread still ends the launcher (node-bot goes with
            // it, KillOnCloseJob), logged first.
            var errorLog = ManaPaths.ErrorLogPath(root);
            Application.ThreadException += (_, e) => LogError(errorLog, e.Exception);
            AppDomain.CurrentDomain.UnhandledException += (_, e) => LogError(errorLog, e.ExceptionObject);

            // node-bot/.env (or %LOCALAPPDATA%\Mana\mana.env when installed) first,
            // before anything reads its environment -- every env-driven setting below,
            // and every child process, sees it.
            DotEnvFile.Load(ManaPaths.EnvFilePath(root));

            // #1335: apply saved UI language before any forms or localized strings are built.
            UiLocalization.ApplyLanguage(ManaSettingsStore.Load().UiLanguage);

            // #576: must run before anything else touches DarkTheme -- the
            // class's own static fields (and the SolidBrush instances built
            // from them) are only ever assigned their real value once, the
            // first time any DarkTheme member is used, so this has to be the
            // first such use.
            var theme = ManaThemeSettings.Load();
            DarkTheme.ApplyPreset(theme.Preset, theme.AccentHex);
            GlassSurface.WallpaperGlass = theme.WallpaperGlass;

            Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
            ApplicationConfiguration.Initialize();
            using var context = new ManaApplicationContext(
                LauncherUpdate.ChatBoundsFrom(args),
                releaseSingleInstance: () => SingleInstance.ReleaseHeld(Interlocked.Exchange(ref instance, null)));
            if (updated)
            {
                // #995: the self-check the installer waits for: this build got
                // as far as a running message loop.
                Application.Idle += WriteStartedMarker;
            }
            Application.Run(context);
        }
        finally
        {
            SingleInstance.ReleaseHeld(Interlocked.Exchange(ref instance, null));
        }
    }

    internal static void LogError(string path, object error)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.AppendAllText(path, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {error}{Environment.NewLine}");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Nowhere left to say it.
        }
    }

    private static void WriteStartedMarker(object? sender, EventArgs e)
    {
        Application.Idle -= WriteStartedMarker;
        File.WriteAllText(Path.Combine(LauncherUpdate.LiveDir, LauncherUpdate.StartedMarker), "");
    }
}
