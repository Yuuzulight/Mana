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

    private readonly Label hardwareSummaryLabel = new();
    private readonly Label llamaStatusLabel = new();
    private readonly Label modelStatusLabel = new();
    private readonly Label voiceStatusLabel = new();
    private readonly Label externalBackendsLabel = new();
    private readonly Label setupProgressLabel = new();
    private readonly Label cubismStatusLabel = new();
    private readonly Label avatarStatusLabel = new();
    private readonly Label dropFeedbackLabel = new();
    private readonly CheckBox dismissCheckBox = new();
    private readonly Button installLlamaButton = new();
    private readonly Button downloadModelButton = new();
    private readonly Button useDetectedModelButton = new();
    private readonly Button downloadWhisperButton = new();
    private readonly Button setupVoiceButton = new();
    private readonly Button recheckButton = new();
    private readonly Button finishButton = new();
    private ManaSetupBackendsReport? lastSetupReport;

    internal Label HardwareSummaryLabel => hardwareSummaryLabel;
    internal Label LlamaStatusLabel => llamaStatusLabel;
    internal Label ModelStatusLabel => modelStatusLabel;
    internal Label VoiceStatusLabel => voiceStatusLabel;
    internal Label ExternalBackendsLabel => externalBackendsLabel;
    internal Label SetupProgressLabel => setupProgressLabel;
    internal Button InstallLlamaButton => installLlamaButton;
    internal Button DownloadModelButton => downloadModelButton;
    internal Button UseDetectedModelButton => useDetectedModelButton;
    internal Button DownloadWhisperButton => downloadWhisperButton;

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
        ConfigureActionButton(installLlamaButton, UiLocalization.Get("Dialog_Wizard_InstallLlama"));
        installLlamaButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_InstallLlama");
        installLlamaButton.Visible = false;
        installLlamaButton.Click += async (_, _) => await InstallLlamaAsync();

        ConfigureActionButton(downloadModelButton, UiLocalization.Get("Dialog_Wizard_DownloadModel"));
        downloadModelButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_DownloadModel");
        downloadModelButton.Visible = false;
        downloadModelButton.Click += async (_, _) => await DownloadRecommendedModelAsync();

        ConfigureActionButton(useDetectedModelButton, UiLocalization.Get("Dialog_Wizard_UseDetectedModel"));
        useDetectedModelButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_UseDetectedModel");
        useDetectedModelButton.Visible = false;
        useDetectedModelButton.Click += async (_, _) => await UseDetectedModelAsync();

        ConfigureActionButton(downloadWhisperButton, UiLocalization.Get("Dialog_Wizard_DownloadWhisper"));
        downloadWhisperButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_DownloadWhisper");
        downloadWhisperButton.Visible = false;
        downloadWhisperButton.Click += async (_, _) => await DownloadWhisperAsync();

        var scanButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_ScanGguf"));
        scanButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_ScanGguf");
        scanButton.Click += async (_, _) => await ScanForGgufAsync(scanButton);

        var pickModelButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_ChooseGguf"));
        pickModelButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_ChooseGguf");
        pickModelButton.Click += async (_, _) => await ChooseGgufFileAsync();

        var openModelsDirButton = CreateActionButton(UiLocalization.Get("Dialog_Wizard_OpenModelsFolder"));
        openModelsDirButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_OpenModelsFolder");
        openModelsDirButton.Click += (_, _) => OpenFolder(ManaPaths.UserModelsDirectory(rootDirectory));

        ConfigureActionButton(setupVoiceButton, UiLocalization.Get("Dialog_Wizard_SetupVoice"));
        setupVoiceButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_SetupVoice");
        setupVoiceButton.Click += async (_, _) => await SetupVoiceAsync();

        hardwareSummaryLabel.Text = UiLocalization.Get("Dialog_Wizard_HardwareChecking");
        hardwareSummaryLabel.ForeColor = DarkTheme.Muted;
        llamaStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_LlamaChecking");
        modelStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_LlmChecking");
        voiceStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_VoiceChecking");
        externalBackendsLabel.ForeColor = DarkTheme.Muted;
        externalBackendsLabel.Visible = false;
        setupProgressLabel.ForeColor = DarkTheme.Accent;
        setupProgressLabel.Visible = false;

        return BuildCard(
            UiLocalization.Get("Dialog_Wizard_Card1"),
            [hardwareSummaryLabel, llamaStatusLabel, modelStatusLabel, voiceStatusLabel, externalBackendsLabel, setupProgressLabel],
            [installLlamaButton, downloadModelButton, useDetectedModelButton, downloadWhisperButton, scanButton, pickModelButton, openModelsDirButton, setupVoiceButton]);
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
            ManaSetupBackendsReport? setupReport = null;
            try
            {
                setupReport = await backendClient.GetSetupBackendsAsync();
                lastSetupReport = setupReport;
                ApplySetupReport(setupReport);
            }
            catch
            {
                lastSetupReport = null;
                installLlamaButton.Visible = false;
                downloadModelButton.Visible = false;
                useDetectedModelButton.Visible = false;
                downloadWhisperButton.Visible = false;
                externalBackendsLabel.Visible = false;
                hardwareSummaryLabel.Text = UiLocalization.Get("Dialog_Wizard_HardwareCpuOnly");
                hardwareSummaryLabel.ForeColor = DarkTheme.Muted;
                llamaStatusLabel.Text = UiLocalization.Get("Dialog_Wizard_LlmOffline");
                llamaStatusLabel.ForeColor = DarkTheme.Warn;
                await RefreshFallbackModelStatusAsync();
            }

            try
            {
                var doctor = await backendClient.GetDoctorResultAsync();
                var whisperCheck = doctor.Checks.FirstOrDefault(c => c.Id.Contains("whisper", StringComparison.OrdinalIgnoreCase));
                var tts = doctor.Checks.FirstOrDefault(c => c.Id.Contains("tts", StringComparison.OrdinalIgnoreCase)
                    || c.Id.Contains("qwen3", StringComparison.OrdinalIgnoreCase)
                    || c.Id.Contains("kokoro", StringComparison.OrdinalIgnoreCase));
                var whisperState = setupReport is not null
                    ? (setupReport.Whisper.Installed
                        ? UiLocalization.Get("Dialog_Wizard_WhisperReady")
                        : setupReport.Whisper.BinInstalled || setupReport.Whisper.ModelInstalled
                            ? UiLocalization.Get("Dialog_Wizard_WhisperPartial")
                            : UiLocalization.Get("Dialog_Wizard_WhisperMissing"))
                    : (whisperCheck is null ? UiLocalization.Get("Common_Unknown") : whisperCheck.Status);
                var ttsState = tts is null ? UiLocalization.Get("Common_Unknown") : tts.Status;
                var kokoro = VoiceEnvironmentInstaller.DetectKokoro(rootDirectory);
                var kokoroSummary = kokoro.Kind == KokoroEnvironmentKind.Missing
                    ? UiLocalization.Get("Dialog_Wizard_KokoroShortMissing")
                    : UiLocalization.Get("Dialog_Wizard_KokoroShortReady");
                voiceStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_VoiceStatusWithKokoroFormat", whisperState, ttsState, kokoroSummary);
                bool whisperOk = setupReport?.Whisper.Installed ?? (whisperCheck?.Status == "pass");
                voiceStatusLabel.ForeColor = whisperOk && kokoro.Kind != KokoroEnvironmentKind.Missing
                    ? DarkTheme.Green
                    : DarkTheme.Warn;
            }
            catch
            {
                var kokoro = VoiceEnvironmentInstaller.DetectKokoro(rootDirectory);
                if (setupReport is not null)
                {
                    var whisperState = setupReport.Whisper.Installed
                        ? UiLocalization.Get("Dialog_Wizard_WhisperReady")
                        : setupReport.Whisper.BinInstalled || setupReport.Whisper.ModelInstalled
                            ? UiLocalization.Get("Dialog_Wizard_WhisperPartial")
                            : UiLocalization.Get("Dialog_Wizard_WhisperMissing");
                    var kokoroSummary = kokoro.Kind == KokoroEnvironmentKind.Missing
                        ? UiLocalization.Get("Dialog_Wizard_KokoroShortMissing")
                        : UiLocalization.Get("Dialog_Wizard_KokoroShortReady");
                    voiceStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_VoiceStatusWithKokoroFormat", whisperState, UiLocalization.Get("Common_Unknown"), kokoroSummary);
                    voiceStatusLabel.ForeColor = setupReport.Whisper.Installed && kokoro.Kind != KokoroEnvironmentKind.Missing
                        ? DarkTheme.Green
                        : DarkTheme.Warn;
                }
                else if (kokoro.Kind == KokoroEnvironmentKind.Missing)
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

    private async Task RefreshFallbackModelStatusAsync()
    {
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
    }

    private void ApplySetupReport(ManaSetupBackendsReport report)
    {
        string gpuSummary;
        if (!string.IsNullOrWhiteSpace(report.GpuName))
        {
            gpuSummary = report.GpuVramMb is > 0
                ? $"{report.GpuName} ({report.GpuVramMb.Value / 1024.0:F1} GB VRAM)"
                : report.GpuName;
        }
        else
        {
            gpuSummary = UiLocalization.Get("Dialog_Wizard_HardwareCpuOnly");
        }
        hardwareSummaryLabel.Text = UiLocalization.Format(
            "Dialog_Wizard_HardwareSummaryFormat",
            gpuSummary,
            report.RecommendedTier,
            report.RecommendedLlamaVariant);
        hardwareSummaryLabel.ForeColor = DarkTheme.Muted;

        if (report.Llama.Installed)
        {
            var detail = !string.IsNullOrWhiteSpace(report.Llama.Path)
                ? Path.GetFileName(Path.GetDirectoryName(report.Llama.Path) ?? report.Llama.Path)
                : report.RecommendedLlamaVariant;
            llamaStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlamaReadyFormat", detail);
            llamaStatusLabel.ForeColor = DarkTheme.Green;
            installLlamaButton.Visible = false;
            installLlamaButton.Enabled = false;
        }
        else
        {
            llamaStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlamaMissingFormat", report.RecommendedLlamaVariant);
            llamaStatusLabel.ForeColor = DarkTheme.Warn;
            installLlamaButton.Visible = true;
            installLlamaButton.Enabled = true;
            installLlamaButton.Text = UiLocalization.Get("Dialog_Wizard_InstallLlama");
            installLlamaButton.AccessibleName = UiLocalization.Get("Dialog_Wizard_InstallLlama");
        }

        if (report.Gguf.Installed)
        {
            var modelDisplay = !string.IsNullOrWhiteSpace(report.Gguf.ConfiguredPath)
                ? Path.GetFileName(report.Gguf.ConfiguredPath)
                : !string.IsNullOrWhiteSpace(report.Gguf.Path)
                    ? Path.GetFileName(report.Gguf.Path)
                    : report.RecommendedTier;
            modelStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlmReadyFormat", modelDisplay);
            modelStatusLabel.ForeColor = DarkTheme.Green;
            downloadModelButton.Visible = false;
            downloadModelButton.Enabled = false;
        }
        else
        {
            modelStatusLabel.Text = UiLocalization.Format("Dialog_Wizard_LlmNoGgufFormat", report.RecommendedTier);
            modelStatusLabel.ForeColor = DarkTheme.Warn;
            var downloadText = UiLocalization.Format("Dialog_Wizard_DownloadModelFormat", report.RecommendedTier);
            downloadModelButton.Text = downloadText;
            downloadModelButton.AccessibleName = downloadText;
            downloadModelButton.Visible = true;
            downloadModelButton.Enabled = true;
        }

        if (!report.Gguf.Installed && report.Gguf.BestDetected is { } bestDetected && !string.IsNullOrWhiteSpace(bestDetected.Path))
        {
            var useText = UiLocalization.Format("Dialog_Wizard_UseDetectedModelFormat", bestDetected.Name);
            useDetectedModelButton.Text = useText;
            useDetectedModelButton.AccessibleName = useText;
            useDetectedModelButton.Visible = true;
            useDetectedModelButton.Enabled = true;
        }
        else
        {
            useDetectedModelButton.Visible = false;
            useDetectedModelButton.Enabled = false;
        }

        downloadWhisperButton.Visible = !report.Whisper.Installed;
        downloadWhisperButton.Enabled = !report.Whisper.Installed;

        var externalParts = new System.Collections.Generic.List<string>();
        if (report.DetectedModels.Count > 0)
        {
            externalParts.Add($"{report.DetectedModels.Count} GGUF");
        }
        foreach (var ext in report.ExternalBackends.Where(e => e.Installed))
        {
            externalParts.Add(ext.Running ? $"{ext.Label} (running)" : ext.Label);
        }
        if (externalParts.Count > 0)
        {
            externalBackendsLabel.Text = UiLocalization.Format("Dialog_Wizard_ExternalDetectedFormat", string.Join(", ", externalParts));
            externalBackendsLabel.Visible = true;
        }
        else
        {
            externalBackendsLabel.Visible = false;
        }
    }

    internal Task InstallLlamaAsync() =>
        RunBackendInstallAsync("llama", lastSetupReport?.RecommendedLlamaVariant, null, installLlamaButton, "llama.cpp");

    internal Task DownloadRecommendedModelAsync() =>
        RunBackendInstallAsync(
            "gguf",
            lastSetupReport?.RecommendedTier ?? "default",
            lastSetupReport?.Gguf.Offer?.Id,
            downloadModelButton,
            lastSetupReport?.Gguf.Offer?.Filename ?? "GGUF model");

    internal async Task DownloadWhisperAsync()
    {
        var report = lastSetupReport;
        if (report is null || !report.Whisper.BinInstalled)
        {
            var ok = await RunBackendInstallAsync(
                "whisper-bin",
                report?.GpuCuda == true ? "cuda" : "cpu",
                report?.Whisper.BinOffer?.Id,
                downloadWhisperButton,
                "whisper.cpp",
                refreshWhenDone: report?.Whisper.ModelInstalled == true);
            if (!ok) return;
        }
        if (report is null || !report.Whisper.ModelInstalled)
        {
            await RunBackendInstallAsync(
                "whisper-model",
                report?.GpuCuda == true ? "cuda" : "default",
                report?.Whisper.ModelOffer?.Id,
                downloadWhisperButton,
                report?.Whisper.ModelOffer?.Filename ?? "Whisper model");
        }
    }

    internal async Task UseDetectedModelAsync()
    {
        var best = lastSetupReport?.Gguf.BestDetected;
        if (best is null || string.IsNullOrWhiteSpace(best.Path)) return;
        useDetectedModelButton.Enabled = false;
        recheckButton.Enabled = false;
        try
        {
            var result = await backendClient.ConfigureDetectedBackendAsync("gguf", best.Path);
            if (result.Ok)
            {
                SetInlineProgress(UiLocalization.Format("Dialog_Wizard_ConfigureDetectedDoneFormat", best.Name), DarkTheme.Green);
                await RefreshStatusAsync();
            }
            else
            {
                SetInlineProgress(UiLocalization.Format("Dialog_Wizard_ConfigureDetectedFailedFormat", result.Error ?? ""), DarkTheme.Warn);
            }
        }
        catch (Exception ex)
        {
            SetInlineProgress(UiLocalization.Format("Dialog_Wizard_ConfigureDetectedFailedFormat", ex.Message), DarkTheme.Warn);
        }
        finally
        {
            recheckButton.Enabled = true;
        }
    }

    private async Task<bool> RunBackendInstallAsync(
        string target,
        string? tier,
        string? modelId,
        Button triggerButton,
        string displayLabel,
        bool refreshWhenDone = true)
    {
        triggerButton.Enabled = false;
        recheckButton.Enabled = false;
        SetInlineProgress(UiLocalization.Format("Dialog_Wizard_InstallStartingFormat", displayLabel), DarkTheme.Accent);
        try
        {
            var res = await backendClient.InstallSetupBackendAsync(target, tier, modelId, background: true);
            if (!res.Ok)
            {
                SetInlineProgress(UiLocalization.Format("Dialog_Wizard_InstallFailedFormat", displayLabel, res.Error ?? ""), DarkTheme.Warn);
                triggerButton.Enabled = true;
                return false;
            }

            if (res.Started)
            {
                while (!IsDisposed)
                {
                    await Task.Delay(750);
                    ManaSetupBackendsReport status;
                    try
                    {
                        status = await backendClient.GetSetupBackendsAsync();
                    }
                    catch
                    {
                        continue;
                    }
                    if (status.ActiveInstalls.TryGetValue(target, out var prog))
                    {
                        if (prog.State == "running")
                        {
                            var detail = prog.Percent is { } pct
                                ? $"{prog.Step ?? "Downloading"} ({pct}%)"
                                : (prog.Step ?? "Downloading...");
                            SetInlineProgress(UiLocalization.Format("Dialog_Wizard_InstallProgressFormat", displayLabel, detail), DarkTheme.Accent);
                            continue;
                        }
                        if (prog.State == "failed")
                        {
                            SetInlineProgress(UiLocalization.Format("Dialog_Wizard_InstallFailedFormat", displayLabel, prog.Error ?? "failed"), DarkTheme.Warn);
                            triggerButton.Enabled = true;
                            return false;
                        }
                    }
                    break;
                }
            }

            SetInlineProgress(UiLocalization.Format("Dialog_Wizard_InstallDoneFormat", displayLabel), DarkTheme.Green);
            if (refreshWhenDone)
            {
                await RefreshStatusAsync();
            }
            return true;
        }
        catch (Exception ex)
        {
            SetInlineProgress(UiLocalization.Format("Dialog_Wizard_InstallFailedFormat", displayLabel, ex.Message), DarkTheme.Warn);
            triggerButton.Enabled = true;
            return false;
        }
        finally
        {
            recheckButton.Enabled = true;
        }
    }

    private void SetInlineProgress(string message, Color color)
    {
        setupProgressLabel.ForeColor = color;
        setupProgressLabel.Text = message;
        setupProgressLabel.Visible = !string.IsNullOrWhiteSpace(message);
        dropFeedbackLabel.ForeColor = color;
        dropFeedbackLabel.Text = message;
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
