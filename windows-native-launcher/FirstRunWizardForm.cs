using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using Mana.NativeLauncher.Live2D;

namespace Mana.NativeLauncher;

// #692, #488: zero-terminal first-run setup wizard for Public 1.0 installs.
// Guides the user through local GGUF/Whisper setup, proprietary Live2D Cubism
// Core SDK import, and guided DeepSeek-chan Live2D ZIP import with drag-and-drop.
internal sealed class FirstRunWizardForm : Form
{
    private readonly string rootDirectory;
    private readonly ManaBackendClient backendClient;
    private readonly Action<string>? onAvatarImported;
    private readonly string? settingsPath;

    private readonly Label modelStatusLabel = new();
    private readonly Label voiceStatusLabel = new();
    private readonly Label cubismStatusLabel = new();
    private readonly Label avatarStatusLabel = new();
    private readonly Label dropFeedbackLabel = new();
    private readonly CheckBox dismissCheckBox = new();
    private readonly Button recheckButton = new();
    private readonly Button finishButton = new();

    public FirstRunWizardForm(
        string rootDirectory,
        ManaBackendClient backendClient,
        Action<string>? onAvatarImported = null,
        string? settingsPath = null)
    {
        this.rootDirectory = rootDirectory;
        this.backendClient = backendClient;
        this.onAvatarImported = onAvatarImported;
        this.settingsPath = settingsPath;

        Text = "Mana Setup Wizard";
        AutoScaleMode = AutoScaleMode.Dpi;
        MinimumSize = new Size(680, 560);
        Size = new Size(760, 650);
        StartPosition = FormStartPosition.CenterScreen;
        AllowDrop = true;
        DarkTheme.ApplyForm(this);

        try
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
        catch
        {
            // Default icon fallback is fine.
        }

        var header = new Panel
        {
            Dock = DockStyle.Top,
            Padding = new Padding(20, 16, 20, 12),
            AutoSize = true,
            BackColor = DarkTheme.Background,
        };
        var title = new Label
        {
            Text = "Welcome to Mana — Setup Checklist",
            Font = new Font("Segoe UI Semibold", 13.5F),
            ForeColor = DarkTheme.Text,
            AutoSize = true,
            Dock = DockStyle.Top,
        };
        var subtitle = new Label
        {
            Text = "Everything below stays local on your PC. You can also drag and drop a Live2D avatar .zip or Cubism SDK .zip/.dll anywhere onto this window.",
            Font = new Font("Segoe UI", 9.25F),
            ForeColor = DarkTheme.Muted,
            AutoSize = true,
            MaximumSize = new Size(680, 0),
            Padding = new Padding(0, 4, 0, 0),
            Dock = DockStyle.Top,
        };
        header.Controls.Add(subtitle);
        header.Controls.Add(title);

        var cardsHost = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoScroll = true,
            Padding = new Padding(18, 6, 18, 12),
            BackColor = DarkTheme.Background,
        };

        cardsHost.Controls.Add(BuildAiAndVoiceCard());
        cardsHost.Controls.Add(BuildCubismCoreCard());
        cardsHost.Controls.Add(BuildAvatarImportCard());

        dropFeedbackLabel.AutoSize = true;
        dropFeedbackLabel.ForeColor = DarkTheme.Accent;
        dropFeedbackLabel.Font = new Font("Segoe UI", 9F);
        dropFeedbackLabel.Padding = new Padding(4, 6, 4, 4);
        cardsHost.Controls.Add(dropFeedbackLabel);

        var footer = new Panel
        {
            Dock = DockStyle.Bottom,
            Height = 56,
            Padding = new Padding(20, 10, 20, 10),
            BackColor = DarkTheme.Background,
        };

        dismissCheckBox.Text = "Don't show automatically on startup";
        dismissCheckBox.ForeColor = DarkTheme.Muted;
        dismissCheckBox.AutoSize = true;
        dismissCheckBox.Checked = ManaSettingsStore.Load(settingsPath).FirstRunWizardDismissed;
        dismissCheckBox.Dock = DockStyle.Left;
        dismissCheckBox.CheckedChanged += (_, _) => PersistDismissPreference();

        finishButton.Text = "Finish";
        finishButton.Width = 104;
        finishButton.Height = 32;
        finishButton.Dock = DockStyle.Right;
        DarkTheme.ApplyButton(finishButton);
        finishButton.Click += (_, _) => Close();

        recheckButton.Text = "Recheck";
        recheckButton.Width = 104;
        recheckButton.Height = 32;
        recheckButton.Dock = DockStyle.Right;
        DarkTheme.ApplyButton(recheckButton);
        recheckButton.Click += async (_, _) => await RefreshStatusAsync();

        var spacer = new Panel { Dock = DockStyle.Right, Width = 8 };
        footer.Controls.Add(finishButton);
        footer.Controls.Add(spacer);
        footer.Controls.Add(recheckButton);
        footer.Controls.Add(dismissCheckBox);

        CancelButton = finishButton;

        Controls.Add(cardsHost);
        Controls.Add(footer);
        Controls.Add(header);
        AccessibilityHelpers.ApplyFormAccessibility(this);

        DragEnter += OnWizardDragEnter;
        DragDrop += OnWizardDragDrop;
        Shown += async (_, _) => await RefreshStatusAsync();
    }

    private Panel BuildAiAndVoiceCard()
    {
        var scanButton = CreateActionButton("Scan PC for GGUF Models");
        scanButton.Click += async (_, _) => await ScanForGgufAsync(scanButton);

        var pickModelButton = CreateActionButton("Choose GGUF File...");
        pickModelButton.Click += async (_, _) => await ChooseGgufFileAsync();

        var openModelsDirButton = CreateActionButton("Open Models Folder");
        openModelsDirButton.Click += (_, _) => OpenFolder(ManaPaths.UserModelsDirectory(rootDirectory));

        modelStatusLabel.Text = "Local LLM: Checking...";
        voiceStatusLabel.Text = "Voice (Whisper / TTS): Checking...";

        return BuildCard(
            "1. Local AI & Voice",
            [modelStatusLabel, voiceStatusLabel],
            [scanButton, pickModelButton, openModelsDirButton]);
    }

    private Panel BuildCubismCoreCard()
    {
        var openLive2dButton = CreateActionButton("Open Live2D SDK Page");
        openLive2dButton.Click += (_, _) => OpenUrl(Live2DZipImporter.Live2DCubismNativeUrl);

        var importCoreButton = CreateActionButton("Import Cubism SDK ZIP / DLL...");
        importCoreButton.Click += (_, _) => PromptImportCubismCore();

        var note = new Label
        {
            Text = "Live2D Cubism Core is proprietary (downloaded after accepting Live2D's terms). Without it, Mana uses her PNG avatar fallback.",
            ForeColor = DarkTheme.Muted,
            AutoSize = true,
            MaximumSize = new Size(650, 0),
        };

        return BuildCard(
            "2. Live2D Runtime (Cubism Core Native)",
            [cubismStatusLabel, note],
            [openLive2dButton, importCoreButton]);
    }

    private Panel BuildAvatarImportCard()
    {
        var openCreatorButton = CreateActionButton("Open Creator Page (神宫凉子)");
        openCreatorButton.Click += (_, _) => OpenUrl(Live2DZipImporter.DeepSeekChanPageUrl);

        var importAvatarButton = CreateActionButton("Import Live2D Avatar ZIP...");
        importAvatarButton.Click += (_, _) => PromptImportAvatarZip();

        var attribution = new Label
        {
            Text = "DeepSeek-chan (大肥鱼) — Art: 神宫凉子, Live2D Rig: 霓虹猫_NeonNeko. Download the free ZIP from the creator's official page, then import it below.",
            ForeColor = DarkTheme.Muted,
            AutoSize = true,
            MaximumSize = new Size(650, 0),
        };

        return BuildCard(
            "3. Desktop Avatar (Guided DeepSeek-chan Import)",
            [avatarStatusLabel, attribution],
            [openCreatorButton, importAvatarButton]);
    }

    private Panel BuildCard(string heading, Control[] infoLines, Button[] buttons)
    {
        var card = new Panel
        {
            Width = 690,
            AutoSize = true,
            Padding = new Padding(14),
            Margin = new Padding(0, 6, 0, 8),
            BackColor = DarkTheme.Panel,
        };

        var stack = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoSize = true,
            BackColor = DarkTheme.Panel,
        };

        var headingLabel = new Label
        {
            Text = heading,
            Font = new Font("Segoe UI Semibold", 10.5F),
            ForeColor = DarkTheme.Text,
            AutoSize = true,
            Margin = new Padding(0, 0, 0, 6),
        };
        stack.Controls.Add(headingLabel);

        foreach (var line in infoLines)
        {
            if (line is Label lbl && lbl.ForeColor == Color.Empty)
            {
                lbl.ForeColor = DarkTheme.Text;
            }
            line.AutoSize = true;
            line.MaximumSize = new Size(650, 0);
            line.Margin = new Padding(0, 2, 0, 4);
            stack.Controls.Add(line);
        }

        var buttonRow = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = true,
            AutoSize = true,
            Margin = new Padding(0, 6, 0, 0),
            BackColor = DarkTheme.Panel,
        };
        foreach (var btn in buttons)
        {
            buttonRow.Controls.Add(btn);
        }
        stack.Controls.Add(buttonRow);
        card.Controls.Add(stack);
        return card;
    }

    private static Button CreateActionButton(string text)
    {
        var btn = new Button
        {
            Text = text,
            AutoSize = true,
            Height = 30,
            Padding = new Padding(8, 2, 8, 2),
            Margin = new Padding(0, 2, 8, 2),
        };
        DarkTheme.ApplyButton(btn);
        return btn;
    }

    internal async Task RefreshStatusAsync()
    {
        recheckButton.Enabled = false;
        try
        {
            RefreshLocalAssetLabels();
            try
            {
                var models = await backendClient.GetModelStatusAsync();
                var activeProfile = models.ActiveProfile is not null && models.Profiles.TryGetValue(models.ActiveProfile, out var p)
                    ? p
                    : models.Profiles.Values.FirstOrDefault(x => x.Available);
                if (!string.IsNullOrWhiteSpace(models.SelectedModelPath) && File.Exists(models.SelectedModelPath))
                {
                    modelStatusLabel.Text = $"Local LLM: Ready ({Path.GetFileName(models.SelectedModelPath)})";
                    modelStatusLabel.ForeColor = DarkTheme.Green;
                }
                else if (activeProfile?.Available == true)
                {
                    modelStatusLabel.Text = $"Local LLM: Ready ({activeProfile.Label ?? activeProfile.Key})";
                    modelStatusLabel.ForeColor = DarkTheme.Green;
                }
                else if (models.BrainType != "local" && !string.IsNullOrWhiteSpace(models.BrainModel))
                {
                    modelStatusLabel.Text = $"AI Brain: Ready ({models.BrainModel})";
                    modelStatusLabel.ForeColor = DarkTheme.Green;
                }
                else
                {
                    var rec = string.IsNullOrWhiteSpace(models.RecommendedProfile) ? "standard" : models.RecommendedProfile;
                    modelStatusLabel.Text = $"Local LLM: No GGUF configured yet (recommended tier: {rec})";
                    modelStatusLabel.ForeColor = DarkTheme.Warn;
                }
            }
            catch
            {
                modelStatusLabel.Text = "Local LLM: Backend offline — start Mana backend or click Recheck";
                modelStatusLabel.ForeColor = DarkTheme.Warn;
            }

            try
            {
                var doctor = await backendClient.GetDoctorResultAsync();
                var whisper = doctor.Checks.FirstOrDefault(c => c.Id.Contains("whisper", StringComparison.OrdinalIgnoreCase));
                var tts = doctor.Checks.FirstOrDefault(c => c.Id.Contains("tts", StringComparison.OrdinalIgnoreCase)
                    || c.Id.Contains("qwen3", StringComparison.OrdinalIgnoreCase)
                    || c.Id.Contains("kokoro", StringComparison.OrdinalIgnoreCase));
                var whisperState = whisper is null ? "Unknown" : whisper.Status;
                var ttsState = tts is null ? "Unknown" : tts.Status;
                voiceStatusLabel.Text = $"Voice: Whisper = {whisperState}, TTS = {ttsState}";
                voiceStatusLabel.ForeColor = whisper?.Status == "pass" ? DarkTheme.Green : DarkTheme.Warn;
            }
            catch
            {
                voiceStatusLabel.Text = "Voice: Unavailable until backend answers";
                voiceStatusLabel.ForeColor = DarkTheme.Muted;
            }
        }
        finally
        {
            recheckButton.Enabled = true;
        }
    }

    private void RefreshLocalAssetLabels()
    {
        bool coreAvailable = CubismCoreLibrary.IsAvailable(rootDirectory);
        cubismStatusLabel.Text = coreAvailable
            ? "Cubism Core Native: Installed and ready"
            : "Cubism Core Native: Not installed yet (using PNG fallback)";
        cubismStatusLabel.ForeColor = coreAvailable ? DarkTheme.Green : DarkTheme.Warn;

        var model3 = CubismModelLocator.FindForApp(rootDirectory, Environment.GetEnvironmentVariable(CubismModelLocator.EnvVar));
        if (model3 is not null)
        {
            var folder = Path.GetFileName(Path.GetDirectoryName(model3) ?? "");
            avatarStatusLabel.Text = $"Live2D Model: Found ({folder} / {Path.GetFileName(model3)})";
            avatarStatusLabel.ForeColor = coreAvailable ? DarkTheme.Green : DarkTheme.Warn;
        }
        else
        {
            avatarStatusLabel.Text = "Live2D Model: None imported yet (using built-in PNG avatar fallback)";
            avatarStatusLabel.ForeColor = DarkTheme.Muted;
        }
    }

    private async Task ScanForGgufAsync(Button button)
    {
        button.Enabled = false;
        dropFeedbackLabel.Text = "Scanning PC for .gguf model files...";
        try
        {
            var scan = await backendClient.ScanForModelsAsync();
            var best = scan.Files.FirstOrDefault(f => f.Fit == "fits") ?? scan.Files.FirstOrDefault();
            if (best is null)
            {
                dropFeedbackLabel.Text = "No .gguf files found automatically. Use 'Choose GGUF File...' or drop one into the Models folder.";
                return;
            }
            await backendClient.SetModelPathAsync(best.Path);
            dropFeedbackLabel.Text = $"Selected model: {best.Name}";
            await RefreshStatusAsync();
        }
        catch (Exception ex)
        {
            dropFeedbackLabel.Text = $"Model scan failed: {ex.Message}";
        }
        finally
        {
            button.Enabled = true;
        }
    }

    private async Task ChooseGgufFileAsync()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "Select a local GGUF model",
            Filter = "GGUF Models (*.gguf)|*.gguf|All Files (*.*)|*.*",
        };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        try
        {
            await backendClient.SetModelPathAsync(dialog.FileName);
            dropFeedbackLabel.Text = $"Model set to {Path.GetFileName(dialog.FileName)}.";
            await RefreshStatusAsync();
        }
        catch (Exception ex)
        {
            dropFeedbackLabel.Text = $"Could not set model path: {ex.Message}";
        }
    }

    private void PromptImportCubismCore()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "Select Live2D Cubism SDK ZIP or Live2DCubismCore.dll",
            Filter = "Cubism SDK ZIP or DLL (*.zip;*.dll)|*.zip;*.dll|All Files (*.*)|*.*",
        };
        if (dialog.ShowDialog(this) == DialogResult.OK)
        {
            ImportCubismCoreFile(dialog.FileName);
        }
    }

    private void PromptImportAvatarZip()
    {
        using var dialog = new OpenFileDialog
        {
            Title = "Select a Live2D Avatar ZIP (e.g. DeepSeek-chan)",
            Filter = "ZIP Archives (*.zip)|*.zip|All Files (*.*)|*.*",
        };
        if (dialog.ShowDialog(this) == DialogResult.OK)
        {
            ImportAvatarZipFile(dialog.FileName);
        }
    }

    private void ImportCubismCoreFile(string path)
    {
        var result = Live2DZipImporter.ImportCubismCore(path, ManaPaths.UserCubismCorePath());
        dropFeedbackLabel.Text = result.Success
            ? $"Imported Live2DCubismCore.dll to {result.DllPath}"
            : $"Cubism import failed: {result.Error}";
        RefreshLocalAssetLabels();
        if (result.Success && CubismModelLocator.FindForApp(rootDirectory, null) is { } model)
        {
            onAvatarImported?.Invoke(model);
        }
    }

    private void ImportAvatarZipFile(string path)
    {
        var result = Live2DZipImporter.ImportAvatarZip(path, ManaPaths.UserAvatarsDirectory());
        if (!result.Success || result.Model3JsonPath is null)
        {
            dropFeedbackLabel.Text = $"Avatar import failed: {result.Error}";
            return;
        }
        dropFeedbackLabel.Text = result.PresetWritten
            ? $"Imported '{result.AvatarName}' with Mana expressions preset!"
            : $"Imported Live2D avatar '{result.AvatarName}'.";
        RefreshLocalAssetLabels();
        onAvatarImported?.Invoke(result.Model3JsonPath);
    }

    private void OnWizardDragEnter(object? sender, DragEventArgs e)
    {
        if (e.Data?.GetDataPresent(DataFormats.FileDrop) == true)
        {
            e.Effect = DragDropEffects.Copy;
        }
    }

    private void OnWizardDragDrop(object? sender, DragEventArgs e)
    {
        if (e.Data?.GetData(DataFormats.FileDrop) is not string[] files || files.Length == 0)
        {
            return;
        }
        foreach (var file in files)
        {
            var ext = Path.GetExtension(file);
            if (string.Equals(ext, ".dll", StringComparison.OrdinalIgnoreCase)
                || Path.GetFileName(file).Contains("CubismSdk", StringComparison.OrdinalIgnoreCase))
            {
                ImportCubismCoreFile(file);
            }
            else if (string.Equals(ext, ".zip", StringComparison.OrdinalIgnoreCase))
            {
                var avatarResult = Live2DZipImporter.ImportAvatarZip(file, ManaPaths.UserAvatarsDirectory());
                if (avatarResult.Success && avatarResult.Model3JsonPath is not null)
                {
                    dropFeedbackLabel.Text = avatarResult.PresetWritten
                        ? $"Imported '{avatarResult.AvatarName}' with Mana expressions preset!"
                        : $"Imported Live2D avatar '{avatarResult.AvatarName}'.";
                    RefreshLocalAssetLabels();
                    onAvatarImported?.Invoke(avatarResult.Model3JsonPath);
                }
                else
                {
                    ImportCubismCoreFile(file);
                }
            }
        }
    }

    private void PersistDismissPreference()
    {
        try
        {
            var latest = ManaSettingsStore.Load(settingsPath);
            latest.FirstRunWizardDismissed = dismissCheckBox.Checked;
            latest.Save(settingsPath);
        }
        catch
        {
            // Best effort.
        }
    }

    private static void OpenUrl(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose();
        }
        catch
        {
            // Best effort.
        }
    }

    private static void OpenFolder(string path)
    {
        try
        {
            Directory.CreateDirectory(path);
            Process.Start(new ProcessStartInfo("explorer.exe", path) { UseShellExecute = true })?.Dispose();
        }
        catch
        {
            // Best effort.
        }
    }
}
