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
    private readonly Button setupVoiceButton = new();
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

        Text = UiLocalization.Get("Dialog_Wizard_Title");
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
            Text = UiLocalization.Get("Dialog_Wizard_Heading"),
            Font = new Font("Segoe UI Semibold", 13.5F),
            ForeColor = DarkTheme.Text,
            AutoSize = true,
            Dock = DockStyle.Top,
        };
        var subtitle = new Label
        {
            Text = UiLocalization.Get("Dialog_Wizard_Subtitle"),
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

        dismissCheckBox.Text = UiLocalization.Get("Dialog_Wizard_Dismiss");
        dismissCheckBox.ForeColor = DarkTheme.Muted;
        dismissCheckBox.AutoSize = true;
        dismissCheckBox.Checked = ManaSettingsStore.Load(settingsPath).FirstRunWizardDismissed;
        dismissCheckBox.Dock = DockStyle.Left;
        dismissCheckBox.CheckedChanged += (_, _) => PersistDismissPreference();

        finishButton.Text = UiLocalization.Get("Dialog_Wizard_Finish");
        finishButton.Width = 104;
        finishButton.Height = 32;
        finishButton.Dock = DockStyle.Right;
        DarkTheme.ApplyButton(finishButton);
        finishButton.Click += (_, _) => Close();

        recheckButton.Text = UiLocalization.Get("Dialog_Wizard_Recheck");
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
        var scanButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_ScanGguf"));
        scanButton.Click += async (_, _) => await ScanForGgufAsync(scanButton);

        var pickModelButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_ChooseGguf"));
        pickModelButton.Click += async (_, _) => await ChooseGgufFileAsync();

        var openModelsDirButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_OpenModelsFolder"));
        openModelsDirButton.Click += (_, _) => OpenFolder(ManaPaths.UserModelsDirectory(rootDirectory));

        ConfigureActionButton(setupVoiceButton, UiLocalization.Get("Dialog_Wizard_SetupVoice"));
        setupVoiceButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_SetupVoice");
        setupVoiceButton.Click += async (_, _) => await SetupVoiceAsync();

        modelStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_LlmChecking");
        voiceStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_VoiceChecking");

        return BuildCard(
            UiLocalization.Get("Dialog_Wizard_Card1"),
            [modelStatusLabel, voiceStatusLabel],
            [scanButton, pickModelButton, openModelsDirButton, setupVoiceButton]);
    }

    private Panel BuildCubismCoreCard()
    {
        var openLive2dButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_OpenLive2d"));
        openLive2dButton.Click += (_, _) => OpenUrl(Live2DZipImporter.Live2DCubismNativeUrl);

        var importCoreButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_ImportCubism"));
        importCoreButton.Click += (_, _) => PromptImportCubismCore();

        var note = new Label
        {
            Text = UiLocalization.Get("Dialog_Wizard_CubismNote"),
            ForeColor = DarkTheme.Muted,
            AutoSize = true,
            MaximumSize = new Size(650, 0),
        };

        return BuildCard(
            UiLocalization.Get("Dialog_Wizard_Card2"),
            [cubismStatusLabel, note],
            [openLive2dButton, importCoreButton]);
    }

    private Panel BuildAvatarImportCard()
    {
        var openCreatorButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_OpenCreator"));
        openCreatorButton.Click += (_, _) => OpenUrl(Live2DZipImporter.DeepSeekChanPageUrl);

        var importAvatarButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_ImportAvatar"));
        importAvatarButton.Click += (_, _) => PromptImportAvatarZip();

        var attribution = new Label
        {
            Text = UiLocalization.Get("Dialog_Wizard_AvatarAttribution"),
            ForeColor = DarkTheme.Muted,
            AutoSize = true,
            MaximumSize = new Size(650, 0),
        };

        return BuildCard(
            UiLocalization.Get("Dialog_Wizard_Card3"),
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
        var btn = new Button();
        ConfigureActionButton(btn, text);
        return btn;
    }

    private static void ConfigureActionButton(Button btn, string text)
    {
        btn.Text = text;
        btn.AutoSize = true;
        btn.Height = 30;
        btn.Padding = new Padding(8, 2, 8, 2);
        btn.Margin = new Padding(0, 2, 8, 2);
        DarkTheme.ApplyButton(btn);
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
                    modelStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlmReadyFormat", Path.GetFileName(models.SelectedModelPath));
                    modelStatusLabel.ForeColor = DarkTheme.Green;
                }
                else if (activeProfile?.Available == true)
                {
                    modelStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlmReadyFormat", activeProfile.Label ?? activeProfile.Key);
                    modelStatusLabel.ForeColor = DarkTheme.Green;
                }
                else if (models.BrainType != "local" && !string.IsNullOrWhiteSpace(models.BrainModel))
                {
                    modelStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_AiBrainReadyFormat", models.BrainModel);
                    modelStatusLabel.ForeColor = DarkTheme.Green;
                }
                else
                {
                    var rec = string.IsNullOrWhiteSpace(models.RecommendedProfile) ? "standard" : models.RecommendedProfile;
                    modelStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlmNoGgufFormat", rec);
                    modelStatusLabel.ForeColor = DarkTheme.Warn;
                }
            }
            catch
            {
                modelStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_LlmOffline");
                modelStatusLabel.ForeColor = DarkTheme.Warn;
            }

            try
            {
                var doctor = await backendClient.GetDoctorResultAsync();
                var whisper = doctor.Checks.FirstOrDefault(c => c.Id.Contains("whisper", StringComparison.OrdinalIgnoreCase));
                var tts = doctor.Checks.FirstOrDefault(c => c.Id.Contains("tts", StringComparison.OrdinalIgnoreCase)
                    || c.Id.Contains("qwen3", StringComparison.OrdinalIgnoreCase)
                    || c.Id.Contains("kokoro", StringComparison.OrdinalIgnoreCase));
                var whisperState = whisper is null ? UiLocalization.Get("Common_Unknown") : whisper.Status;
                var ttsState = tts is null ? UiLocalization.Get("Common_Unknown") : tts.Status;
                var kokoro = VoiceEnvironmentInstaller.DetectKokoro(rootDirectory);
                var kokoroSummary = kokoro.Kind == KokoroEnvironmentKind.Missing
                    ? UiLocalization.Get("Dialog_Wizard_KokoroShortMissing")
                    : UiLocalization.Get("Dialog_Wizard_KokoroShortReady");
                voiceStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_VoiceStatusWithKokoroFormat", whisperState, ttsState, kokoroSummary);
                voiceStatusLabel.ForeColor = whisper?.Status == "pass" && kokoro.Kind != KokoroEnvironmentKind.Missing
                    ? DarkTheme.Green
                    : DarkTheme.Warn;
            }
            catch
            {
                var kokoro = VoiceEnvironmentInstaller.DetectKokoro(rootDirectory);
                if (kokoro.Kind == KokoroEnvironmentKind.Missing)
                {
                    voiceStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_KokoroMissing");
                    voiceStatusLabel.ForeColor = DarkTheme.Warn;
                }
                else
                {
                    voiceStatusLabel.Text = $"{voiceStatusLabel.Text} — {UiLocalization.Get("Dialog_Wizard_VoiceUnavailable")}";
                    voiceStatusLabel.ForeColor = DarkTheme.Green;
                }
            }
        }
        finally
        {
            recheckButton.Enabled = true;
        }
    }

    private void RefreshLocalAssetLabels()
    {
        var kokoro = VoiceEnvironmentInstaller.DetectKokoro(rootDirectory);
        switch (kokoro.Kind)
        {
            case KokoroEnvironmentKind.BundledPortable:
                voiceStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_KokoroBundled");
                voiceStatusLabel.ForeColor = DarkTheme.Green;
                setupVoiceButton.Enabled = false;
                setupVoiceButton.Text = UiLocalization.Get("Dialog_Wizard_VoiceReadyButton");
                setupVoiceButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_VoiceReadyButton");
                break;
            case KokoroEnvironmentKind.UserVenv:
            case KokoroEnvironmentKind.RepoVenv:
                voiceStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_KokoroVenvReady");
                voiceStatusLabel.ForeColor = DarkTheme.Green;
                setupVoiceButton.Enabled = false;
                setupVoiceButton.Text = UiLocalization.Get("Dialog_Wizard_VoiceReadyButton");
                setupVoiceButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_VoiceReadyButton");
                break;
            default:
                voiceStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_KokoroMissing");
                voiceStatusLabel.ForeColor = DarkTheme.Warn;
                setupVoiceButton.Enabled = true;
                setupVoiceButton.Text = UiLocalization.Get("Dialog_Wizard_SetupVoice");
                setupVoiceButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_SetupVoice");
                break;
        }

        bool coreAvailable = CubismCoreLibrary.IsAvailable(rootDirectory);
        cubismStatusLabel.Text = coreAvailable
            ? UiLocalization.Get("Dialog_Wizard_CubismReady")
            : UiLocalization.Get("Dialog_Wizard_CubismMissing");
        cubismStatusLabel.ForeColor = coreAvailable ? DarkTheme.Green : DarkTheme.Warn;

        var model3 = CubismModelLocator.FindForApp(rootDirectory, Environment.GetEnvironmentVariable(CubismModelLocator.EnvVar));
        if (model3 is not null)
        {
            var folder = Path.GetFileName(Path.GetDirectoryName(model3) ?? "");
            avatarStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_AvatarFoundFormat", folder, Path.GetFileName(model3));
            avatarStatusLabel.ForeColor = coreAvailable ? DarkTheme.Green : DarkTheme.Warn;
        }
        else
        {
            avatarStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_AvatarNone");
            avatarStatusLabel.ForeColor = DarkTheme.Muted;
        }
    }

    private async Task SetupVoiceAsync()
    {
        setupVoiceButton.Enabled = false;
        recheckButton.Enabled = false;
        dropFeedbackLabel.ForeColor = DarkTheme.Accent;
        dropFeedbackLabel.Text = UiLocalization.Get("Dialog_Wizard_VoiceSetupStarting");
        try
        {
            var result = await VoiceEnvironmentInstaller.SetupKokoroAsync(
                rootDirectory,
                onProgress: msg =>
                {
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke(() => dropFeedbackLabel.Text = msg);
                    }
                });
            if (result.Success)
            {
                dropFeedbackLabel.ForeColor = DarkTheme.Green;
                dropFeedbackLabel.Text = UiLocalization.Get("Dialog_Wizard_VoiceSetupDone");
            }
            else
            {
                dropFeedbackLabel.ForeColor = DarkTheme.Warn;
                dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_VoiceSetupFailedFormat", result.Error ?? "");
            }
        }
        catch (Exception ex)
        {
            dropFeedbackLabel.ForeColor = DarkTheme.Warn;
            dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_VoiceSetupFailedFormat", ex.Message);
        }
        finally
        {
            recheckButton.Enabled = true;
            await RefreshStatusAsync();
        }
    }

    private async Task ScanForGgufAsync(Button button)
    {
        button.Enabled = false;
        dropFeedbackLabel.Text = UiLocalization.Get("Dialog_Wizard_ScanningGguf");
        try
        {
            var scan = await backendClient.ScanForModelsAsync();
            var best = scan.Files.FirstOrDefault(f => f.Fit == "fits") ?? scan.Files.FirstOrDefault();
            if (best is null)
            {
                dropFeedbackLabel.Text = UiLocalization.Get("Dialog_Wizard_NoGgufFound");
                return;
            }
            await backendClient.SetModelPathAsync(best.Path);
            dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_SelectedModelFormat", best.Name);
            await RefreshStatusAsync();
        }
        catch (Exception ex)
        {
            dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_ScanFailedFormat", ex.Message);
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
            Title = UiLocalization.Get("Dialog_Wizard_SelectGgufTitle"),
            Filter = "GGUF Models (*.gguf)|*.gguf|All Files (*.*)|*.*",
        };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        try
        {
            await backendClient.SetModelPathAsync(dialog.FileName);
            dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_ModelSetFormat", Path.GetFileName(dialog.FileName));
            await RefreshStatusAsync();
        }
        catch (Exception ex)
        {
            dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_CouldNotSetModelFormat", ex.Message);
        }
    }

    private void PromptImportCubismCore()
    {
        using var dialog = new OpenFileDialog
        {
            Title = UiLocalization.Get("Dialog_Wizard_SelectCubismTitle"),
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
            Title = UiLocalization.Get("Dialog_Wizard_SelectAvatarTitle"),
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
            ? UiLocalization.Format("Dialog_Wizard_ImportedCubismFormat", result.DllPath!)
            : UiLocalization.Format("Dialog_Wizard_CubismFailedFormat", result.Error ?? "");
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
            dropFeedbackLabel.Text = UiLocalization.Format("Dialog_Wizard_AvatarFailedFormat", result.Error ?? "");
            return;
        }
        dropFeedbackLabel.Text = result.PresetWritten
            ? UiLocalization.Format("Dialog_Wizard_ImportedAvatarPresetFormat", result.AvatarName!)
            : UiLocalization.Format("Dialog_Wizard_ImportedAvatarFormat", result.AvatarName!);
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
                        ? UiLocalization.Format("Dialog_Wizard_ImportedAvatarPresetFormat", avatarResult.AvatarName!)
                        : UiLocalization.Format("Dialog_Wizard_ImportedAvatarFormat", avatarResult.AvatarName!);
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
