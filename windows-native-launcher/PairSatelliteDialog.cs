using System;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Mana.NativeLauncher;

/// <summary>
/// #707: Modal dialog for pairing this launcher as a thin remote satellite
/// against a main Mana desktop using a 6-digit pairing code and a validated
/// home (LAN / Tailscale) or away (HTTPS tunnel) backend URL.
/// </summary>
internal sealed class PairSatelliteDialog : Form
{
    private readonly TextBox serverUrlBox = new() { Width = 280 };
    private readonly TextBox deviceNameBox = new() { Width = 280 };
    private readonly TextBox codeBox = new() { Width = 140 };
    private readonly TextBox totpBox = new() { Width = 140 };
    private readonly Label statusLabel = new() { AutoSize = true, MaximumSize = new Size(390, 0), ForeColor = DarkTheme.Muted };
    private readonly Button pairButton = new();
    private readonly Button cancelButton = new();
    private readonly Func<string, string, string, string?, Task<ManaSatellitePairingResult>> pairAsync;

    public string ServerUrl { get; private set; } = "";
    public ManaSatellitePairingResult? PairingResult { get; private set; }

    public PairSatelliteDialog(
        string? initialServerUrl = null,
        string? initialDeviceName = null,
        Func<string, string, string, string?, Task<ManaSatellitePairingResult>>? pairAsync = null)
    {
        this.pairAsync = pairAsync ?? ((url, code, name, totp) => ManaBackendClient.PairWithServerAsync(url, code, name, totp));

        Text = UiLocalization.Get("Dialog_PairSatellite_Title");
        Width = 440;
        Height = 290;
        StartPosition = FormStartPosition.CenterParent;
        MinimizeBox = false;
        MaximizeBox = false;
        DarkTheme.ApplyForm(this);

        serverUrlBox.Text = string.IsNullOrWhiteSpace(initialServerUrl) ? "" : initialServerUrl.Trim();
        serverUrlBox.PlaceholderText = UiLocalization.Get("Dialog_PairSatellite_ServerUrlPlaceholder");
        serverUrlBox.AccessibleName = UiLocalization.Get("Dialog_PairSatellite_ServerUrl");

        deviceNameBox.Text = string.IsNullOrWhiteSpace(initialDeviceName) ? Environment.MachineName : initialDeviceName.Trim();
        deviceNameBox.AccessibleName = UiLocalization.Get("Dialog_PairSatellite_DeviceName");

        codeBox.PlaceholderText = UiLocalization.Get("Dialog_PairSatellite_CodePlaceholder");
        codeBox.AccessibleName = UiLocalization.Get("Dialog_PairSatellite_Code");
        codeBox.MaxLength = 12;

        totpBox.PlaceholderText = UiLocalization.Get("Dialog_PairSatellite_TotpPlaceholder");
        totpBox.AccessibleName = UiLocalization.Get("Dialog_PairSatellite_Totp");
        totpBox.MaxLength = 12;

        foreach (var box in new[] { serverUrlBox, deviceNameBox, codeBox, totpBox })
        {
            box.BackColor = DarkTheme.Panel2;
            box.ForeColor = DarkTheme.Text;
        }

        pairButton.Text = UiLocalization.Get("Dialog_PairSatellite_PairButton");
        pairButton.AccessibleName = pairButton.Text;
        cancelButton.Text = UiLocalization.Get("Common_Cancel");
        cancelButton.AccessibleName = cancelButton.Text;
        cancelButton.DialogResult = DialogResult.Cancel;
        DarkTheme.ApplyButton(pairButton);
        DarkTheme.ApplyButton(cancelButton);
        pairButton.Click += async (_, _) => await SubmitAsync();

        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            Padding = new Padding(12),
            AutoSize = true,
            BackColor = DarkTheme.Background,
        };
        void AddRow(string labelText, Control control)
        {
            layout.Controls.Add(new Label
            {
                Text = labelText,
                AutoSize = true,
                ForeColor = DarkTheme.Text,
                Anchor = AnchorStyles.Left,
                Margin = new Padding(3, 8, 8, 3),
            });
            layout.Controls.Add(control);
        }

        AddRow(UiLocalization.Get("Dialog_PairSatellite_ServerUrl"), serverUrlBox);
        AddRow(UiLocalization.Get("Dialog_PairSatellite_DeviceName"), deviceNameBox);
        AddRow(UiLocalization.Get("Dialog_PairSatellite_Code"), codeBox);
        AddRow(UiLocalization.Get("Dialog_PairSatellite_Totp"), totpBox);

        layout.Controls.Add(new Label { AutoSize = true });
        layout.Controls.Add(statusLabel);

        var buttonRow = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Height = 42,
            Padding = new Padding(8, 4, 8, 4),
            BackColor = DarkTheme.Background,
        };
        buttonRow.Controls.Add(cancelButton);
        buttonRow.Controls.Add(pairButton);

        Controls.Add(layout);
        Controls.Add(buttonRow);
        AcceptButton = pairButton;
        CancelButton = cancelButton;
        AccessibilityHelpers.ApplyFormAccessibility(this);
    }

    internal async Task<bool> SubmitAsync()
    {
        var urlCheck = SatelliteUrlPolicy.Validate(serverUrlBox.Text);
        if (!urlCheck.IsValid || urlCheck.NormalizedUrl is null)
        {
            ShowError(urlCheck.ErrorKey is not null ? UiLocalization.Get(urlCheck.ErrorKey) : urlCheck.ErrorMessage);
            return false;
        }
        var deviceName = deviceNameBox.Text.Trim();
        if (string.IsNullOrWhiteSpace(deviceName))
        {
            ShowError(UiLocalization.Get("Dialog_PairSatellite_ErrDeviceName"));
            return false;
        }
        var code = codeBox.Text.Trim();
        if (string.IsNullOrWhiteSpace(code))
        {
            ShowError(UiLocalization.Get("Dialog_PairSatellite_ErrCode"));
            return false;
        }
        var totp = string.IsNullOrWhiteSpace(totpBox.Text) ? null : totpBox.Text.Trim();

        pairButton.Enabled = false;
        statusLabel.ForeColor = DarkTheme.Muted;
        statusLabel.Text = UiLocalization.Get("Dialog_PairSatellite_Pairing");
        try
        {
            var result = await pairAsync(urlCheck.NormalizedUrl, code, deviceName, totp);
            ServerUrl = urlCheck.NormalizedUrl;
            PairingResult = result;
            DialogResult = DialogResult.OK;
            Close();
            return true;
        }
        catch (Exception ex)
        {
            ShowError(UiLocalization.Format("Dialog_PairSatellite_ErrFailedFormat", BackendError.Describe(ex)));
            return false;
        }
        finally
        {
            if (!IsDisposed)
            {
                pairButton.Enabled = true;
            }
        }
    }

    private void ShowError(string message)
    {
        statusLabel.ForeColor = Color.IndianRed;
        statusLabel.Text = message;
    }
}
