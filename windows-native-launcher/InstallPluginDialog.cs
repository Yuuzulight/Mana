using System.Windows.Forms;

namespace Mana.NativeLauncher;

// #561: modal dialog for installing a plugin by GitHub URL or local folder / .zip archive.
internal sealed class InstallPluginDialog : Form
{
    private readonly ComboBox sourceBox = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 300 };
    private readonly TextBox urlOrPathBox = new() { Width = 300, AccessibleName = "Plugin URL or local path" };
    private readonly Button browseFolderButton = new() { Text = "Folder…", AutoSize = true, AccessibleName = "Browse local plugin folder" };
    private readonly Button browseZipButton = new() { Text = ".zip…", AutoSize = true, AccessibleName = "Browse plugin zip or manifest" };

    public string SourceType => sourceBox.SelectedIndex == 1 ? "local" : "github";
    public string UrlOrPath => urlOrPathBox.Text.Trim();

    public InstallPluginDialog(string initialSourceType = "github")
    {
        Text = "Install Plugin";
        Width = 480;
        Height = 235;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterParent;
        MinimizeBox = false;
        MaximizeBox = false;
        DarkTheme.ApplyForm(this);

        sourceBox.AccessibleName = "Plugin source type";
        sourceBox.BackColor = DarkTheme.Panel2;
        sourceBox.ForeColor = DarkTheme.Text;
        sourceBox.Items.AddRange(new object[] { "GitHub URL", "Local folder or .zip" });
        sourceBox.SelectedIndex = string.Equals(initialSourceType, "local", StringComparison.OrdinalIgnoreCase) ? 1 : 0;

        urlOrPathBox.BackColor = DarkTheme.Panel2;
        urlOrPathBox.ForeColor = DarkTheme.Text;

        DarkTheme.ApplyButton(browseFolderButton);
        DarkTheme.ApplyButton(browseZipButton);

        void SyncSourceUi()
        {
            var isLocal = SourceType == "local";
            urlOrPathBox.PlaceholderText = isLocal
                ? @"C:\Users\you\my-plugin or .zip"
                : "https://github.com/owner/plugin-repo";
            browseFolderButton.Enabled = true;
            browseZipButton.Enabled = true;
        }

        sourceBox.SelectedIndexChanged += (_, _) => SyncSourceUi();
        SyncSourceUi();

        browseFolderButton.Click += (_, _) =>
        {
            using var folderDialog = new FolderBrowserDialog
            {
                Description = "Select a local plugin folder containing manifest.json",
                UseDescriptionForTitle = true,
            };
            if (folderDialog.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(folderDialog.SelectedPath))
            {
                sourceBox.SelectedIndex = 1;
                urlOrPathBox.Text = folderDialog.SelectedPath;
            }
        };

        browseZipButton.Click += (_, _) =>
        {
            using var fileDialog = new OpenFileDialog
            {
                Title = "Select a plugin .zip archive or manifest.json",
                Filter = "Plugin archives or manifests (*.zip;manifest.json)|*.zip;manifest.json|All files (*.*)|*.*",
                CheckFileExists = true,
            };
            if (fileDialog.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(fileDialog.FileName))
            {
                sourceBox.SelectedIndex = 1;
                urlOrPathBox.Text = fileDialog.FileName;
            }
        };

        var okButton = new Button { Text = "Install", DialogResult = DialogResult.OK };
        var cancelButton = new Button { Text = "Cancel", DialogResult = DialogResult.Cancel };
        DarkTheme.ApplyButton(okButton);
        DarkTheme.ApplyButton(cancelButton);
        okButton.Click += (_, _) =>
        {
            var validationError = ValidateInput(SourceType, UrlOrPath);
            if (validationError is not null)
            {
                MessageBox.Show(this, validationError, "Install Plugin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                DialogResult = DialogResult.None;
            }
        };

        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, Padding = new Padding(12), AutoSize = true, BackColor = DarkTheme.Background };
        void AddRow(string label, Control control)
        {
            layout.Controls.Add(new Label { Text = label, AutoSize = true, ForeColor = DarkTheme.Text, Anchor = AnchorStyles.Left, Margin = new Padding(3, 8, 8, 3) });
            layout.Controls.Add(control);
        }
        AddRow("Source", sourceBox);
        AddRow("URL or Path", urlOrPathBox);

        var browseRow = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.LeftToRight, BackColor = DarkTheme.Background, Margin = new Padding(0, 2, 0, 0) };
        browseRow.Controls.Add(browseFolderButton);
        browseRow.Controls.Add(browseZipButton);
        AddRow("Browse", browseRow);

        var buttonRow = new FlowLayoutPanel { Dock = DockStyle.Bottom, FlowDirection = FlowDirection.RightToLeft, Height = 42, Padding = new Padding(12, 4, 12, 4), BackColor = DarkTheme.Background };
        buttonRow.Controls.Add(okButton);
        buttonRow.Controls.Add(cancelButton);

        Controls.Add(layout);
        Controls.Add(buttonRow);
        AcceptButton = okButton;
        CancelButton = cancelButton;
        AccessibilityHelpers.ApplyFormAccessibility(this);
    }

    internal static string? ValidateInput(string sourceType, string urlOrPath)
    {
        if (!string.Equals(sourceType, "github", StringComparison.Ordinal) &&
            !string.Equals(sourceType, "local", StringComparison.Ordinal))
        {
            return "Choose either GitHub URL or Local folder or .zip.";
        }

        if (string.IsNullOrWhiteSpace(urlOrPath))
        {
            return sourceType == "github"
                ? "Enter a GitHub plugin URL."
                : "Enter or browse to a local plugin folder, .zip archive, or manifest.json.";
        }

        if (sourceType == "github")
        {
            if (!Uri.TryCreate(urlOrPath.Trim(), UriKind.Absolute, out var uri) ||
                !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                return "GitHub plugin URLs must use https:// (for example, https://github.com/owner/repo).";
            }
        }

        return null;
    }
}
