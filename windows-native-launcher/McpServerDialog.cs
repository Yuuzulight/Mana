using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows.Forms;

namespace Mana.NativeLauncher;

// #567: a small modal for registering an MCP server. Transport is a
// union server-side (mcp-client-registry.js's validateTransport: stdio
// needs command/args/envAllowlist, http needs a url) -- the relevant
// field group is shown/hidden as the Kind dropdown changes, rather than
// showing every field always and letting the server 400 on an
// irrelevant one being set.
internal sealed class McpServerDialog : Form
{
    private readonly TextBox nameBox = new() { Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_Name") };
    private readonly ComboBox kindBox = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_Transport") };
    private readonly TextBox commandBox = new() { Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_Command") };
    private readonly TextBox argsBox = new() { Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_Args") };
    private readonly TextBox envAllowlistBox = new() { Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_EnvAllowlistAccessible") };
    private readonly TextBox urlBox = new() { Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_Url") };
    private readonly TextBox allowedToolsBox = new() { Width = 260, AccessibleName = UiLocalization.Get("Dialog_McpServer_AllowedTools") };
    private readonly Label commandLabel;
    private readonly Label argsLabel;
    private readonly Label envAllowlistLabel;
    private readonly Label urlLabel;

    public string ServerName => nameBox.Text.Trim();
    public string TransportKind => (string)kindBox.SelectedItem!;
    public string? Command => string.IsNullOrWhiteSpace(commandBox.Text) ? null : commandBox.Text.Trim();
    public IReadOnlyList<string>? Args => SplitOrNull(argsBox.Text);
    public IReadOnlyList<string>? EnvAllowlist => SplitOrNull(envAllowlistBox.Text);
    public string? Url => string.IsNullOrWhiteSpace(urlBox.Text) ? null : urlBox.Text.Trim();
    public IReadOnlyList<string> AllowedTools => SplitOrNull(allowedToolsBox.Text) ?? Array.Empty<string>();

    public McpServerDialog()
    {
        Text = UiLocalization.Get("Dialog_McpServer_Title");
        Width = 420;
        Height = 400;
        StartPosition = FormStartPosition.CenterParent;
        MinimizeBox = false;
        MaximizeBox = false;
        DarkTheme.ApplyForm(this);

        foreach (var box in new[] { nameBox, commandBox, argsBox, envAllowlistBox, urlBox, allowedToolsBox })
        {
            box.BackColor = DarkTheme.Panel2;
            box.ForeColor = DarkTheme.Text;
        }
        kindBox.BackColor = DarkTheme.Panel2;
        kindBox.ForeColor = DarkTheme.Text;

        kindBox.Items.AddRange(new object[] { "stdio", "http" });
        kindBox.SelectedIndexChanged += (_, _) => UpdateFieldVisibility();

        var okButton = new Button { Text = UiLocalization.Get("Common_Register"), DialogResult = DialogResult.OK };
        var cancelButton = new Button { Text = UiLocalization.Get("Common_Cancel"), DialogResult = DialogResult.Cancel };
        DarkTheme.ApplyButton(okButton);
        DarkTheme.ApplyButton(cancelButton);
        okButton.Click += (_, _) =>
        {
            var error = GetValidationError();
            if (error is not null)
            {
                MessageBox.Show(this, error, UiLocalization.Get("Dialog_McpServer_Title"), MessageBoxButtons.OK, MessageBoxIcon.Warning);
                DialogResult = DialogResult.None;
            }
        };

        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, Padding = new Padding(12), AutoSize = true, BackColor = DarkTheme.Background };
        void AddRow(Label label, Control control)
        {
            label.AutoSize = true;
            label.ForeColor = DarkTheme.Text;
            label.Anchor = AnchorStyles.Left;
            label.Margin = new Padding(3, 8, 3, 3);
            layout.Controls.Add(label);
            layout.Controls.Add(control);
        }
        AddRow(new Label { Text = UiLocalization.Get("Dialog_McpServer_Name") }, nameBox);
        AddRow(new Label { Text = UiLocalization.Get("Dialog_McpServer_Transport") }, kindBox);
        commandLabel = new Label { Text = UiLocalization.Get("Dialog_McpServer_Command") };
        argsLabel = new Label { Text = UiLocalization.Get("Dialog_McpServer_Args") };
        envAllowlistLabel = new Label { Text = UiLocalization.Get("Dialog_McpServer_EnvAllowlist") };
        urlLabel = new Label { Text = UiLocalization.Get("Dialog_McpServer_Url") };
        AddRow(commandLabel, commandBox);
        AddRow(argsLabel, argsBox);
        AddRow(envAllowlistLabel, envAllowlistBox);
        AddRow(urlLabel, urlBox);
        AddRow(new Label { Text = UiLocalization.Get("Dialog_McpServer_AllowedTools") }, allowedToolsBox);

        var buttonRow = new FlowLayoutPanel { Dock = DockStyle.Bottom, FlowDirection = FlowDirection.RightToLeft, Height = 40, BackColor = DarkTheme.Background };
        buttonRow.Controls.Add(okButton);
        buttonRow.Controls.Add(cancelButton);

        Controls.Add(layout);
        Controls.Add(buttonRow);
        AcceptButton = okButton;
        CancelButton = cancelButton;

        kindBox.SelectedIndex = 0;
        AccessibilityHelpers.ApplyFormAccessibility(this);
    }

    private void UpdateFieldVisibility()
    {
        var isStdio = TransportKind == "stdio";
        commandLabel.Visible = commandBox.Visible = isStdio;
        argsLabel.Visible = argsBox.Visible = isStdio;
        envAllowlistLabel.Visible = envAllowlistBox.Visible = isStdio;
        urlLabel.Visible = urlBox.Visible = !isStdio;
    }

    private string? GetValidationError()
    {
        if (string.IsNullOrWhiteSpace(ServerName))
        {
            return UiLocalization.Get("Dialog_McpServer_ErrName");
        }
        if (TransportKind == "stdio" && string.IsNullOrWhiteSpace(Command))
        {
            return UiLocalization.Get("Dialog_McpServer_ErrCommand");
        }
        if (TransportKind == "http" && string.IsNullOrWhiteSpace(Url))
        {
            return UiLocalization.Get("Dialog_McpServer_ErrUrl");
        }
        if (AllowedTools.Count == 0)
        {
            return UiLocalization.Get("Dialog_McpServer_ErrAllowedTools");
        }
        return null;
    }

    private static IReadOnlyList<string>? SplitOrNull(string text)
    {
        return string.IsNullOrWhiteSpace(text)
            ? null
            : text.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    }
}
