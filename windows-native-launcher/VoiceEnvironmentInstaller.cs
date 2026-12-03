using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace Mana.NativeLauncher;

internal enum KokoroEnvironmentKind
{
    Missing,
    BundledPortable,
    UserVenv,
    RepoVenv,
}

internal sealed record KokoroEnvironmentStatus(KokoroEnvironmentKind Kind, string? PythonPath);

internal sealed record VoiceSetupResult(bool Success, string? PythonPath, string? Error);

// #692: detects and provisions the Kokoro TTS Python environment for clean-machine
// installs. Bundled portable Python wins when shipped; otherwise the wizard's
// "Set up Voice" action creates a persistent venv under MANA_USER_DATA_DIR\venvs\kokoro
// (surviving Velopack app swaps) or tts-service\venv in repo checkouts.
internal static class VoiceEnvironmentInstaller
{
    private const string VerifyImportScript = "import kokoro_onnx, fastapi, uvicorn";

    private static readonly (string FileName, string VersionPrefixArgs)[] PythonCandidates =
    [
        ("py", "-3.12"),
        ("py", "-3.11"),
        ("py", "-3"),
        ("python", ""),
    ];

    public static KokoroEnvironmentStatus DetectKokoro(string rootDirectory, string? localAppDataRoot = null)
    {
        var bundled = ManaPaths.BundledKokoroPythonPath(rootDirectory);
        if (File.Exists(bundled))
        {
            return new KokoroEnvironmentStatus(KokoroEnvironmentKind.BundledPortable, bundled);
        }

        var hasUserDataOverride = !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ManaPaths.UserDataDirVar));
        if (ManaPaths.IsInstalledLayout(rootDirectory) || hasUserDataOverride)
        {
            var userVenv = Path.Combine(
                ManaPaths.UserDataDirectory(rootDirectory, localAppDataRoot: localAppDataRoot),
                "venvs",
                "kokoro",
                "Scripts",
                "python.exe");
            if (File.Exists(userVenv))
            {
                return new KokoroEnvironmentStatus(KokoroEnvironmentKind.UserVenv, userVenv);
            }
        }

        var repoVenv = Path.Combine(rootDirectory, "tts-service", "venv", "Scripts", "python.exe");
        if (File.Exists(repoVenv))
        {
            return new KokoroEnvironmentStatus(KokoroEnvironmentKind.RepoVenv, repoVenv);
        }

        return new KokoroEnvironmentStatus(KokoroEnvironmentKind.Missing, null);
    }

    public static string? ResolveRequirementsPath(string rootDirectory)
    {
        var packaged = Path.Combine(rootDirectory, "tts-service", "requirements-packaged.txt");
        if (File.Exists(packaged))
        {
            return packaged;
        }

        var fallback = Path.Combine(rootDirectory, "tts-service", "requirements.txt");
        return File.Exists(fallback) ? fallback : null;
    }

    public static async Task<VoiceSetupResult> SetupKokoroAsync(
        string rootDirectory,
        string? localAppDataRoot = null,
        Action<string>? onProgress = null,
        Func<string, string, CancellationToken, Task<(int ExitCode, string Output)>>? runProcess = null,
        CancellationToken cancellationToken = default)
    {
        var runner = runProcess ?? RunProcessAsync;
        var existing = DetectKokoro(rootDirectory, localAppDataRoot);
        if (existing.Kind == KokoroEnvironmentKind.BundledPortable && existing.PythonPath is not null)
        {
            return new VoiceSetupResult(true, existing.PythonPath, null);
        }

        if (existing.Kind is KokoroEnvironmentKind.UserVenv or KokoroEnvironmentKind.RepoVenv && existing.PythonPath is not null)
        {
            onProgress?.Invoke("Verifying existing voice environment...");
            var verifyExisting = await runner(existing.PythonPath, $"-c \"{VerifyImportScript}\"", cancellationToken);
            if (verifyExisting.ExitCode == 0)
            {
                return new VoiceSetupResult(true, existing.PythonPath, null);
            }
        }

        var requirementsPath = ResolveRequirementsPath(rootDirectory);
        if (requirementsPath is null)
        {
            return new VoiceSetupResult(
                false,
                null,
                "Voice requirements file (tts-service/requirements-packaged.txt) was not found.");
        }

        onProgress?.Invoke("Checking Python installation...");
        var systemPython = await FindSystemPythonAsync(runner, cancellationToken);
        if (systemPython is null)
        {
            return new VoiceSetupResult(
                false,
                null,
                "Python 3.11+ was not found on this PC. Install Python 3.12 from python.org (or use a release build with bundled voice runtime) and try again.");
        }

        var venvDir = ManaPaths.KokoroVenvDirectory(rootDirectory, localAppDataRoot);
        var venvPython = ManaPaths.KokoroVenvPythonPath(rootDirectory, localAppDataRoot);
        Directory.CreateDirectory(Path.GetDirectoryName(venvDir)!);

        if (!File.Exists(venvPython))
        {
            onProgress?.Invoke("Creating voice environment...");
            var venvArgs = BuildArgs(systemPython.Value.PrefixArgs, $"-m venv \"{venvDir}\"");
            var createResult = await runner(systemPython.Value.FileName, venvArgs, cancellationToken);
            if (createResult.ExitCode != 0)
            {
                return new VoiceSetupResult(
                    false,
                    null,
                    $"Could not create the voice Python environment: {SummarizeOutput(createResult.Output)}");
            }
        }

        onProgress?.Invoke("Installing Kokoro voice dependencies (this may take a few minutes)...");
        var installResult = await runner(
            venvPython,
            $"-m pip install --disable-pip-version-check --no-input -r \"{requirementsPath}\"",
            cancellationToken);
        if (installResult.ExitCode != 0)
        {
            return new VoiceSetupResult(
                false,
                null,
                $"Could not install Kokoro voice dependencies: {SummarizeOutput(installResult.Output)}");
        }

        onProgress?.Invoke("Verifying voice runtime...");
        var verifyResult = await runner(venvPython, $"-c \"{VerifyImportScript}\"", cancellationToken);
        if (verifyResult.ExitCode != 0)
        {
            return new VoiceSetupResult(
                false,
                null,
                $"Voice runtime verification failed: {SummarizeOutput(verifyResult.Output)}");
        }

        return new VoiceSetupResult(true, venvPython, null);
    }

    private static async Task<(string FileName, string PrefixArgs)?> FindSystemPythonAsync(
        Func<string, string, CancellationToken, Task<(int ExitCode, string Output)>> runner,
        CancellationToken cancellationToken)
    {
        foreach (var candidate in PythonCandidates)
        {
            var probeArgs = BuildArgs(candidate.VersionPrefixArgs, "-c \"import sys; print(sys.executable)\"");
            var result = await runner(candidate.FileName, probeArgs, cancellationToken);
            if (result.ExitCode == 0
                && !result.Output.Contains("Microsoft Store", StringComparison.OrdinalIgnoreCase))
            {
                return candidate;
            }
        }

        return null;
    }

    private static string BuildArgs(string prefix, string rest) =>
        string.IsNullOrWhiteSpace(prefix) ? rest : $"{prefix} {rest}";

    private static string SummarizeOutput(string output)
    {
        if (string.IsNullOrWhiteSpace(output))
        {
            return "process exited with an error.";
        }

        var lines = output.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return lines.Length == 0 ? "process exited with an error." : lines[^1];
    }

    private static async Task<(int ExitCode, string Output)> RunProcessAsync(
        string fileName,
        string arguments,
        CancellationToken cancellationToken)
    {
        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using var process = Process.Start(startInfo);
            if (process is null)
            {
                return (-1, $"Failed to start {fileName}.");
            }

            var stdoutTask = process.StandardOutput.ReadToEndAsync(cancellationToken);
            var stderrTask = process.StandardError.ReadToEndAsync(cancellationToken);
            await process.WaitForExitAsync(cancellationToken);
            var stdout = await stdoutTask;
            var stderr = await stderrTask;
            var combined = string.Join(
                Environment.NewLine,
                new[] { stdout.Trim(), stderr.Trim() }.Where(s => s.Length > 0));
            return (process.ExitCode, combined);
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or FileNotFoundException)
        {
            return (-1, ex.Message);
        }
    }
}
