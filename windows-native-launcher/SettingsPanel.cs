using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Mana.NativeLauncher;

// #529/#581/#582: a lean settings surface -- plugins (enable/disable),
// memory facts (view/archive), skills (view/edit/create/delete via
// SkillEditorDialog, #581), the approval-gate queue (approve/deny), and
// (#582) a live backend log tail. Most tabs are still a plain ListView
// with the one or two actions that matter most, not a full editor --
// see each feature issue's own PR description for the full reasoning.
internal sealed class SettingsPanel : UserControl
{
    private readonly ManaBackendClient backendClient;
    private readonly BackendLogBuffer backendLog;
    // Optional: lets the Perf tab request session-scoped token-budget data
    // (see RefreshPerfTabAsync) -- null in the one caller that doesn't have
    // a session concept (there isn't one today; kept optional so a future
    // caller isn't forced to plumb a session id it may not have).
    private readonly Func<string?>? getCurrentSessionId;
    private readonly ListeningPause? listeningPause; // #922
    private CancellationTokenSource? enrolmentCancel; // #922: set while teaching Mana my voice
    private readonly RowList pluginsList = new() { MaxVisibleRows = 10, NameWidth = 170, AccessibleName = "Plugins" };
    private readonly RowList factsList = new();
    // #688: search boxes over the last-loaded plugins/facts.
    private readonly TextBox pluginsSearch = new() { Dock = DockStyle.Fill, PlaceholderText = "Search plugins", AccessibleName = "Search plugins" };
    private readonly TextBox factsSearch = new() { Dock = DockStyle.Top, PlaceholderText = "Search memory", AccessibleName = "Search memory" };
    private System.Collections.Generic.IReadOnlyList<ManaPlugin> plugins = Array.Empty<ManaPlugin>();
    private System.Collections.Generic.IReadOnlyList<ManaMemoryFact> facts = Array.Empty<ManaMemoryFact>();
    // #935: Memory Facts' vault row.
    private readonly Label vaultStatusLabel = new() { AutoSize = true, MaximumSize = new Size(640, 0), ForeColor = DarkTheme.Muted, Anchor = AnchorStyles.Left };
    private readonly LinkLabel vaultSyncButton = new() { Text = "Sync now", AutoSize = true, Enabled = false };
    private readonly RowList skillsList = new() { NameWidth = 160 };
    // Q20: Settings > Skills' "Imported skills" choice, in node-bot's order.
    private static readonly string[] ImportedSkillUseModes = { "free", "each", "first" };
    private readonly ComboBox importedSkillUseBox = new SettingsCombo() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 180 };
    // #1154: remembered always/never answers, with Forget.
    private readonly RowList rememberedList = new() { MaxVisibleRows = 6, NameWidth = 70, AccessibleName = "Remembered answers" };
    // #669: index-aligned with ToolApprovalModes below.
    private readonly ComboBox toolApprovalModeCombo = new SettingsCombo() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 320 };
    private static readonly string[] ToolApprovalModes = { "smart", "ask", "off" };
    // #1191: "Git and GitHub" approval, one choice per tier; each combo is
    // index-aligned with GitApprovalModes.
    private static readonly string[] GitApprovalTiers = { "local", "github", "danger" };
    private static readonly string[] GitApprovalModes = { "ask", "once", "off" };
    private readonly ComboBox[] gitApprovalCombos = Array.ConvertAll(GitApprovalTiers, tier => new SettingsCombo { DropDownStyle = ComboBoxStyle.DropDownList, Width = 240, AccessibleName = $"Git approval: {tier}" });
    private readonly Label gitDangerWarning = new() { AutoSize = true, MaximumSize = new Size(640, 0), ForeColor = Color.OrangeRed, AccessibleName = "Git danger warning" };
    // #1265: Mana's daily Folio update PRs, through "GitHub writes".
    private readonly SettingsSwitch keepFolioCheck = new() { AccessibleName = "Keep Folio up to date" };
    private readonly Label folioStatusLabel = new() { AutoSize = true, ForeColor = DarkTheme.Muted, Margin = new Padding(3, 8, 3, 3), AccessibleName = "Folio check result" };
    private readonly ComboBox voiceProviderCombo = new SettingsCombo();
    private readonly Label voiceStatus = SettingsRows.Status();
    private readonly TextBox logsTextBox = new() { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill };
    private readonly System.Windows.Forms.Timer logRefreshTimer = new() { Interval = 1000 };
    private readonly Label perfSummaryLabel = new() { AutoSize = true };
    private readonly Label gamingStatusLabel = SettingsRows.Status();
    private readonly SettingsSwitch gamingModeCheck = new() { AccessibleName = "Gaming mode" };
    private readonly RowList perfOperationsList = new() { MaxVisibleRows = 8, NameWidth = 170, AccessibleName = "Operation timings" };
    private readonly RowList presetsList = new() { NameWidth = 160 };
    // #681: which preset replies actually use ("None" = index 0).
    private readonly ComboBox activePresetCombo = new SettingsCombo() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 200 };
    private bool populatingPresets;
    private readonly RowList mobileDevicesList = new() { MaxVisibleRows = 5, NameWidth = 170, AccessibleName = "Phones" };
    private readonly RowList accountsList = new() { MaxVisibleRows = 5, NameWidth = 220, AccessibleName = "Accounts" };
    private readonly RowList mcpServersList = new() { MaxVisibleRows = 5, NameWidth = 140, AccessibleName = "MCP servers" };
    private readonly RowList hooksList = new() { MaxVisibleRows = 6, NameWidth = 150, AccessibleName = "Hooks" };

    // #572: Model tab controls -- kept as fields (unlike most other tabs'
    // plain local variables in their Build*Tab methods) because Refresh
    // needs to repopulate them from a fresh GetModelStatusAsync call, the
    // same reason pluginsList/factsList/etc. above are fields too.
    private readonly ComboBox modelProfileCombo = new SettingsCombo() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 200 };
    private readonly Label selectedModelLabel = new() { AutoSize = true };
    private readonly TextBox visionModelPathBox = new SettingsField() { Width = 300 };
    private readonly TextBox visionMmprojPathBox = new SettingsField() { Width = 300 };
    // #693: llama.cpp build group. Update stays disabled until a check
    // finds a newer build -- nothing downloads without that click.
    private readonly Label llamaBuildLabel = new() { AutoSize = true, MaximumSize = new Size(560, 0) };
    private readonly Button llamaUpdateButton = new() { Text = "Update", Enabled = false };
    private readonly Button llamaRollbackButton = new() { Text = "Roll back", Enabled = false };
    private bool llamaUpdateAvailable;
    private string? llamaCheckNote;

    private readonly Func<string, bool> confirmApprovalOff;

    public SettingsPanel(ManaBackendClient backendClient, BackendLogBuffer backendLog, Func<string?>? getCurrentSessionId = null, Func<HotkeyAction, Keys?, string?>? bindHotkey = null, ListeningPause? listeningPause = null, string? settingsPath = null, Func<string, bool>? confirmApprovalOff = null)
    {
        this.confirmApprovalOff = confirmApprovalOff ?? ConfirmApprovalOff;
        this.bindHotkey = bindHotkey;
        this.listeningPause = listeningPause;
        this.backendClient = backendClient;
        this.backendLog = backendLog;
        this.getCurrentSessionId = getCurrentSessionId;
        SettingsPath = settingsPath;
        Dock = DockStyle.Fill;
        BackColor = DarkTheme.Background;
        ForeColor = DarkTheme.Text;

        // #1426: nine groups in a sidebar, each holding the pages that used to
        // be tabs of their own, and a search over every page's words. This is
        // stage 1 of the redesign: the pages are regrouped as they are, and
        // stage 2 redraws each group as one page of rows (every group now).
        AddGroup("general", "Settings_Group_General", "Settings_Group_General_Desc", BuildGeneralPage());
        AddGroup("voice", "Settings_Group_Voice", "Settings_Group_Voice_Desc", BuildVoicePage());
        AddGroup("checkins", "Settings_Group_CheckIns", "Settings_Group_CheckIns_Desc", BuildCheckInsPage());
        AddGroup("memory", "Settings_Group_Memory", "Settings_Group_Memory_Desc", BuildMemoryPage());
        AddGroup("models", "Settings_Group_Models", "Settings_Group_Models_Desc", BuildModelsPage());
        AddGroup("permissions", "Settings_Group_Permissions", "Settings_Group_Permissions_Desc", BuildPermissionsPage());
        AddGroup("privacy", "Settings_Group_Privacy", "Settings_Group_Privacy_Desc", BuildPrivacyPage()); // #1336
        AddGroup("connections", "Settings_Group_Connections", "Settings_Group_Connections_Desc", BuildConnectionsPage());
        AddGroup("advanced", "Settings_Group_Advanced", "Settings_Group_Advanced_Desc", BuildAdvancedPage());

        content.Dock = DockStyle.Fill;
        content.BackColor = DarkTheme.Background;
        foreach (var group in groups)
        {
            content.Controls.Add(group.Tabs);
        }
        searchResults.Dock = DockStyle.Fill;
        searchResults.View = View.Details;
        searchResults.FullRowSelect = true;
        searchResults.HeaderStyle = ColumnHeaderStyle.Nonclickable;
        searchResults.Columns.Add(UiLocalization.Get("Settings_SearchCol_Setting"), 300);
        searchResults.Columns.Add(UiLocalization.Get("Settings_SearchCol_Where"), 220);
        searchResults.AccessibleName = UiLocalization.Get("Settings_SearchResults");
        searchResults.Visible = false;
        DarkTheme.ApplyListView(searchResults);
        searchResults.ItemActivate += (_, _) => OpenResult(searchResults.FocusedItem);
        searchResults.MouseClick += (_, e) => OpenResult(searchResults.GetItemAt(e.X, e.Y));
        content.Controls.Add(searchResults);
        content.Controls.Add(BuildUndoBar());
        // Last added docks first: the header and its page pills sit above the page.
        content.Controls.Add(pagePills);
        content.Controls.Add(BuildHeader());
        Controls.Add(content);
        Controls.Add(BuildSidebar());

        // #922: leaving the Voice group mid-enrolment cancels it, like closing Settings.
        GroupChanged += previous =>
        {
            if (previous == "voice")
            {
                enrolmentCancel?.Cancel();
            }
        };
        // #1119: so does Settings being hidden.
        VisibleChanged += (_, _) =>
        {
            if (!Visible)
            {
                enrolmentCancel?.Cancel();
                changes.Clear(); // Ctrl+Z reaches back to when Settings opened
                undoBar.Visible = false;
            }
        };
        DarkTheme.Changed += UpdateNav;
        UiLocalization.Changed += OnUiLanguageChanged;
        Disposed += (_, _) =>
        {
            DarkTheme.Changed -= UpdateNav;
            UiLocalization.Changed -= OnUiLanguageChanged;
            groupFont.Dispose();
            activeGroupFont.Dispose();
            descriptionFont.Dispose();
            titleFont.Dispose();
        };
        ShowGroup("general");
        AccessibleName = UiLocalization.Get("Settings_WindowTitle");
        AccessibilityHelpers.ApplyContainerAccessibility(this);
    }

    internal sealed class SettingsGroup
    {
        public SettingsGroup(string id, string labelKey, string descriptionKey, TabControl tabs)
        {
            Id = id;
            LabelKey = labelKey;
            DescriptionKey = descriptionKey;
            Tabs = tabs;
            RefreshLocalization();
        }

        public string Id { get; }
        public string LabelKey { get; }
        public string DescriptionKey { get; }
        public string Label { get; private set; } = "";
        public string Description { get; private set; } = "";
        public TabControl Tabs { get; }

        public void RefreshLocalization()
        {
            Label = UiLocalization.Get(LabelKey);
            Description = UiLocalization.Get(DescriptionKey);
            Tabs.AccessibleName = Label;
            if (Tabs.TabPages.Count > 0)
            {
                Tabs.TabPages[0].Text = Label;
            }
        }
    }

    private readonly List<SettingsGroup> groups = new();
    private readonly List<Action> onLanguageChanged = new();
    private readonly Panel content = new();
    private readonly ListView nav = new();
    private readonly ImageList navRowHeight = new();
    private readonly TextBox searchBox = new();
    private readonly ListView searchResults = new();
    private readonly Label titleLabel = new();
    private readonly Label descriptionLabel = new();
    private readonly FlowLayoutPanel pagePills = new();
    private readonly ComboBox languageCombo = new SettingsCombo() { DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = UiLocalization.Get("Settings_General_Language") };
    private ListViewGroup? navMainGroup;
    private ListViewGroup? navMoreGroup;
    // #1426: the chat window's sidebar fonts, so its rows read the same.
    private readonly Font groupFont = new("Segoe UI", 9.75f);
    private readonly Font activeGroupFont = new("Segoe UI Semibold", 9.75f);
    private readonly Font descriptionFont = new("Segoe UI", 9f);
    private readonly Font titleFont = new("Segoe UI Semibold", 10.5f);
    private bool showingNav;

    internal IReadOnlyList<SettingsGroup> Groups => groups; // tests
    internal TextBox SearchBox => searchBox; // tests
    internal ListView SearchResults => searchResults; // tests
    internal ListView Nav => nav; // tests
    internal FlowLayoutPanel PagePills => pagePills; // tests
    internal ComboBox LanguageCombo => languageCombo; // tests
    internal string? SettingsPath { get; set; }
    internal string CurrentGroup { get; private set; } = "";

    // The group that was showing, each time another one opens.
    internal event Action<string>? GroupChanged;

    // A few words people search for that no label on the page says.
    private static readonly Dictionary<string, string> PageKeywords = new()
    {
    };

    private void AddGroup(string id, string labelKey, string descriptionKey, params TabPage[] pages)
    {
        var tabs = new TabControl { Dock = DockStyle.Fill, Visible = false, AccessibleName = UiLocalization.Get(labelKey) };
        DarkTheme.ApplyTabControl(tabs);
        foreach (var page in pages)
        {
            page.BackColor = DarkTheme.Background;
            page.AutoScroll = true;
            tabs.TabPages.Add(page);
        }
        // The pills under the header pick the page, so the strip folds away.
        tabs.SizeMode = TabSizeMode.Fixed;
        tabs.ItemSize = new Size(0, 1);
        tabs.SelectedIndexChanged += (_, _) => UpdatePills();
        groups.Add(new SettingsGroup(id, labelKey, descriptionKey, tabs));
    }

    private TabPage LocalizedPage(string titleKey, params Control[] controls)
    {
        var page = SettingsRows.Page(UiLocalization.Get(titleKey), controls);
        onLanguageChanged.Add(() => page.Text = UiLocalization.Get(titleKey));
        return page;
    }

    private Label SectionLabel(string key)
    {
        var label = SettingsRows.Section(UiLocalization.Get(key));
        onLanguageChanged.Add(() => label.Text = UiLocalization.Get(key));
        return label;
    }

    private Label NoteLabel(string key)
    {
        var label = SettingsRows.Note(UiLocalization.Get(key));
        onLanguageChanged.Add(() => label.Text = UiLocalization.Get(key));
        return label;
    }

    private Button ActionButton(string textKey, Action click, string? accessibleKey = null)
    {
        var button = SettingsRows.Action(UiLocalization.Get(textKey), click);
        if (accessibleKey is not null)
        {
            button.AccessibleName = UiLocalization.Get(accessibleKey);
        }
        onLanguageChanged.Add(() =>
        {
            button.Text = UiLocalization.Get(textKey);
            if (accessibleKey is not null)
            {
                button.AccessibleName = UiLocalization.Get(accessibleKey);
            }
        });
        return button;
    }

    private SettingsRow LocalizedRow(string nameKey, string? descKey, string keywords, params Control[] controls)
    {
        var row = new SettingsRow(UiLocalization.Get(nameKey), descKey is null ? null : UiLocalization.Get(descKey), keywords, controls);
        onLanguageChanged.Add(() => row.UpdateLocalization(UiLocalization.Get(nameKey), descKey is null ? null : UiLocalization.Get(descKey), keywords));
        return row;
    }

    private SettingsRow LocalizedRowBelow(string nameKey, string? descKey, string keywords, params Control[] controls)
    {
        var row = new SettingsRow(UiLocalization.Get(nameKey), descKey is null ? null : UiLocalization.Get(descKey), keywords, below: true, controls);
        onLanguageChanged.Add(() => row.UpdateLocalization(UiLocalization.Get(nameKey), descKey is null ? null : UiLocalization.Get(descKey), keywords));
        return row;
    }

    private SettingsRow LocalizedSwitchRow(string nameKey, string descKey, string keywords, bool value, Action<bool> save, Control? status = null, SettingsSwitch? flip = null)
    {
        var name = UiLocalization.Get(nameKey);
        flip ??= new SettingsSwitch { AccessibleName = name };
        flip.Checked = value;
        var control = flip;
        control.CheckedChanged += (_, _) =>
        {
            if (loadingRows)
            {
                return;
            }
            save(control.Checked);
            var currentName = UiLocalization.Get(nameKey);
            Changed(UiLocalization.Format(control.Checked ? "Settings_SwitchOnFormat" : "Settings_SwitchOffFormat", currentName), () => control.Checked = !control.Checked);
        };
        var row = status is null
            ? new SettingsRow(name, UiLocalization.Get(descKey), keywords, control)
            : new SettingsRow(name, UiLocalization.Get(descKey), keywords, status, control);
        onLanguageChanged.Add(() =>
        {
            var currentName = UiLocalization.Get(nameKey);
            control.AccessibleName = currentName;
            row.UpdateLocalization(currentName, UiLocalization.Get(descKey), keywords);
        });
        return row;
    }

    private SettingsRow LocalizedChoiceRow(string nameKey, string descKey, string keywords, string[] optionKeys, int index, Action<int> save, ComboBox? combo = null, Control? status = null, Func<int, bool>? confirm = null)
    {
        var name = UiLocalization.Get(nameKey);
        var box = SettingsRows.Choice(name, Array.ConvertAll(optionKeys, UiLocalization.Get), index, combo);
        var previous = box.SelectedIndex;
        void CommitSelection()
        {
            var before = previous;
            if (loadingRows || before == box.SelectedIndex || box.SelectedIndex < 0) return;
            if (confirm != null && !confirm(box.SelectedIndex))
            {
                box.SelectedIndex = before;
                return;
            }
            previous = box.SelectedIndex;
            save(previous);
            Changed($"{UiLocalization.Get(nameKey)} {box.Text}", () =>
            {
                box.SelectedIndex = before;
                // Undo must confirm restoring Off too.
                if (confirm != null) CommitSelection();
            });
        }

        // Binding and localization change SelectedIndex without a user commit.
        box.SelectedIndexChanged += (_, _) =>
        {
            if (loadingRows) previous = box.SelectedIndex;
            else if (confirm == null) CommitSelection();
        };
        if (confirm != null) box.SelectionChangeCommitted += (_, _) => CommitSelection();
        var row = status is null
            ? new SettingsRow(name, UiLocalization.Get(descKey), keywords, box)
            : new SettingsRow(name, UiLocalization.Get(descKey), keywords, status, box);
        onLanguageChanged.Add(() =>
        {
            var currentName = UiLocalization.Get(nameKey);
            box.AccessibleName = currentName;
            var selected = box.SelectedIndex;
            loadingRows = true;
            try
            {
                box.Items.Clear();
                var labels = Array.ConvertAll(optionKeys, UiLocalization.Get);
                box.Items.AddRange(labels);
                box.Width = Math.Max(150, labels.Max(o => TextRenderer.MeasureText(o, box.Font).Width) + 30);
                if (selected >= 0 && selected < box.Items.Count)
                {
                    box.SelectedIndex = selected;
                }
            }
            finally
            {
                loadingRows = false;
            }
            row.UpdateLocalization(currentName, UiLocalization.Get(descKey), keywords);
        });
        return row;
    }

    private void OnUiLanguageChanged()
    {
        if (IsDisposed)
        {
            return;
        }
        AccessibleName = UiLocalization.Get("Settings_WindowTitle");
        searchBox.PlaceholderText = UiLocalization.Get("Settings_SearchPlaceholder");
        searchBox.AccessibleName = searchBox.PlaceholderText;
        searchResults.Columns[0].Text = UiLocalization.Get("Settings_SearchCol_Setting");
        searchResults.Columns[1].Text = UiLocalization.Get("Settings_SearchCol_Where");
        searchResults.AccessibleName = UiLocalization.Get("Settings_SearchResults");
        nav.AccessibleName = UiLocalization.Get("Settings_GroupsAccessible");
        pagePills.AccessibleName = UiLocalization.Get("Settings_PagesAccessible");
        if (navMainGroup is not null) navMainGroup.Header = UiLocalization.Get("Settings_NavGroup_Settings");
        if (navMoreGroup is not null) navMoreGroup.Header = UiLocalization.Get("Settings_NavGroup_More");
        undoLink.Text = UiLocalization.Get("Settings_Undo");
        undoLink.AccessibleName = UiLocalization.Get("Settings_UndoAccessible");
        undoHint.Text = UiLocalization.Get("Settings_UndoHint");
        for (var i = 0; i < groups.Count; i++)
        {
            groups[i].RefreshLocalization();
            if (i < nav.Items.Count)
            {
                nav.Items[i].Text = groups[i].Label;
                nav.Items[i].SubItems[1].Text = groups[i].Description;
            }
        }
        foreach (var update in onLanguageChanged)
        {
            update();
        }
        UpdateNav();
        if (searchBox.Text.Trim().Length > 0)
        {
            Search(searchBox.Text);
        }
    }

    // #1426: the chat window's sidebar: its glass search field, then the
    // groups as its rows are drawn (a name over a muted line, the open one
    // on a card), under "Settings" and "More" headers.
    private Control BuildSidebar()
    {
        var sidebar = new Panel { Dock = DockStyle.Left, Width = 230, BackColor = DarkTheme.Background, Padding = new Padding(10) };
        searchBox.Dock = DockStyle.Top;
        searchBox.PlaceholderText = UiLocalization.Get("Settings_SearchPlaceholder");
        searchBox.AccessibleName = UiLocalization.Get("Settings_SearchPlaceholder");
        searchBox.BackColor = DarkTheme.IsLight ? Color.White : DarkTheme.Panel2;
        searchBox.ForeColor = DarkTheme.Text;
        searchBox.TextChanged += (_, _) => Search(searchBox.Text);
        searchBox.KeyDown += (_, e) =>
        {
            if (e.KeyCode == Keys.Enter && searchResults.Items.Count > 0)
            {
                OpenResult(searchResults.Items[0]);
                e.SuppressKeyPress = true;
            }
            else if (e.KeyCode == Keys.Escape)
            {
                searchBox.Clear();
                e.SuppressKeyPress = true;
            }
        };
        var searchField = GlassSurface.Field(searchBox, new Padding(10, 8, 10, 0));
        searchField.Dock = DockStyle.Top;
        searchField.Height = 32;

        nav.Dock = DockStyle.Fill;
        nav.View = View.Details;
        nav.HeaderStyle = ColumnHeaderStyle.None;
        nav.FullRowSelect = true;
        nav.HideSelection = false;
        nav.MultiSelect = false;
        nav.BorderStyle = BorderStyle.None;
        nav.BackColor = DarkTheme.Background;
        nav.ForeColor = DarkTheme.Text;
        nav.AccessibleName = UiLocalization.Get("Settings_GroupsAccessible");
        nav.Columns.Add("Group", 200);
        nav.OwnerDraw = true;
        nav.DrawItem += OnDrawGroupItem;
        nav.ClientSizeChanged += (_, _) => nav.Columns[0].Width = nav.ClientSize.Width;
        navRowHeight.ImageSize = new Size(1, LogicalToDeviceUnits(48));
        nav.SmallImageList = navRowHeight;
        navMainGroup = new ListViewGroup("main", UiLocalization.Get("Settings_NavGroup_Settings"));
        navMoreGroup = new ListViewGroup("more", UiLocalization.Get("Settings_NavGroup_More"));
        nav.Groups.Add(navMainGroup);
        nav.Groups.Add(navMoreGroup);
        foreach (var group in groups)
        {
            nav.Items.Add(new ListViewItem(new[] { group.Label, group.Description }, group.Id == "advanced" ? navMoreGroup : navMainGroup) { Tag = group.Id });
        }
        nav.SelectedIndexChanged += (_, _) =>
        {
            if (!showingNav && nav.SelectedItems.Count > 0 && nav.SelectedItems[0].Tag is string id)
            {
                ShowGroup(id);
            }
        };

        sidebar.Controls.Add(nav);
        sidebar.Controls.Add(new Panel { Dock = DockStyle.Top, Height = 8, BackColor = Color.Transparent });
        sidebar.Controls.Add(searchField);
        return sidebar;
    }

    // As SessionListForm.OnDrawSessionItem draws a chat: glass card under the
    // open group in the Mana preset, an accent tint elsewhere.
    private void OnDrawGroupItem(object? sender, DrawListViewItemEventArgs e)
    {
        var g = e.Graphics;
        var bounds = e.Bounds with { Width = nav.ClientSize.Width };
        var card = Rectangle.Inflate(bounds, 0, -1);
        var active = (string?)e.Item.Tag == CurrentGroup && !searchResults.Visible;
        if (DarkTheme.IsGlass)
        {
            GlassSurface.PaintGlowBehind(g, nav, bounds);
            if (active)
            {
                using var fill = new SolidBrush(Color.FromArgb(179, 255, 255, 255));
                g.FillRectangle(fill, card);
                GlassSurface.PaintGlassEdges(g, card, null);
            }
        }
        else
        {
            using var back = new SolidBrush(nav.BackColor);
            g.FillRectangle(back, bounds);
            if (active)
            {
                using var tint = new SolidBrush(Color.FromArgb(56, DarkTheme.Accent));
                g.FillRectangle(tint, card);
            }
        }
        var pad = LogicalToDeviceUnits(10);
        var font = active ? activeGroupFont : groupFont;
        var gap = LogicalToDeviceUnits(2);
        var top = card.Y + (card.Height - font.Height - gap - descriptionFont.Height) / 2;
        const TextFormatFlags flags = TextFormatFlags.Left | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine;
        TextRenderer.DrawText(g, e.Item.Text, font, new Rectangle(card.X + pad, top, card.Width - pad * 2, font.Height), active && !DarkTheme.IsGlass ? DarkTheme.Accent : DarkTheme.Text, flags);
        TextRenderer.DrawText(g, e.Item.SubItems[1].Text, descriptionFont, new Rectangle(card.X + pad, top + font.Height + gap, card.Width - pad * 2, descriptionFont.Height), DarkTheme.Muted, flags);
        if (e.Item.Focused && nav.Focused && GlassSurface.ShowsFocusCues(nav))
        {
            ControlPaint.DrawFocusRectangle(g, Rectangle.Inflate(card, -2, -1));
        }
    }

    // #1426: the chat window's 36px header: the group's name in its title
    // font, what it's for beside it, a hairline under.
    private Control BuildHeader()
    {
        var header = new Panel { Dock = DockStyle.Top, Height = 36, BackColor = DarkTheme.Background, Padding = new Padding(12, 4, 12, 4) };
        header.Paint += (_, e) =>
        {
            using var line = new Pen(DarkTheme.IsGlass ? GlassSurface.Outline : DarkTheme.Border);
            e.Graphics.DrawLine(line, 0, header.Height - 1, header.Width, header.Height - 1);
        };
        titleLabel.Dock = DockStyle.Left;
        titleLabel.AutoSize = true;
        titleLabel.Font = titleFont;
        titleLabel.ForeColor = DarkTheme.Text;
        titleLabel.Padding = new Padding(0, 5, 8, 0);
        descriptionLabel.Dock = DockStyle.Fill;
        descriptionLabel.TextAlign = ContentAlignment.MiddleLeft;
        descriptionLabel.ForeColor = DarkTheme.Muted;
        descriptionLabel.AutoEllipsis = true;
        header.Controls.Add(descriptionLabel);
        header.Controls.Add(titleLabel);

        pagePills.Dock = DockStyle.Top;
        pagePills.AutoSize = true;
        pagePills.WrapContents = true;
        pagePills.Padding = new Padding(10, 8, 10, 2);
        pagePills.BackColor = DarkTheme.Background;
        pagePills.AccessibleName = UiLocalization.Get("Settings_PagesAccessible");
        return header;
    }

    // One pill per page of the open group; none when it has one page.
    private void UpdatePills()
    {
        var group = groups.Find(g => g.Id == CurrentGroup);
        pagePills.SuspendLayout();
        foreach (Control old in pagePills.Controls.Cast<Control>().ToList())
        {
            old.Dispose();
        }
        if (group is not null && group.Tabs.TabCount > 1 && !searchResults.Visible)
        {
            foreach (TabPage page in group.Tabs.TabPages)
            {
                var on = group.Tabs.SelectedTab == page;
                var pill = new Button
                {
                    Text = page.Text,
                    AutoSize = true,
                    UseMnemonic = false,
                    Margin = new Padding(0, 0, 6, 6),
                    Padding = new Padding(8, 2, 8, 2),
                    AccessibleDescription = on ? "Showing" : null,
                };
                DarkTheme.ApplyButton(pill);
                if (on)
                {
                    pill.ForeColor = DarkTheme.Accent;
                    pill.FlatAppearance.BorderColor = DarkTheme.Accent;
                }
                var target = page;
                pill.Click += (_, _) => group.Tabs.SelectedTab = target;
                pagePills.Controls.Add(pill);
            }
        }
        pagePills.Visible = pagePills.Controls.Count > 0;
        pagePills.ResumeLayout();
    }

    internal void ShowGroup(string id)
    {
        var group = groups.Find(g => g.Id == id) ?? groups[0];
        if (searchBox.Text.Length > 0)
        {
            searchBox.Text = ""; // closes the results
        }
        var previous = CurrentGroup;
        CurrentGroup = group.Id;
        // Showing a group can create the sidebar's handle, which replays its
        // old selection; that isn't a click.
        showingNav = true;
        foreach (var g in groups)
        {
            g.Tabs.Visible = g == group;
        }
        showingNav = false;
        searchResults.Visible = false;
        UpdateNav();
        if (previous != group.Id && previous.Length > 0)
        {
            GroupChanged?.Invoke(previous);
        }
    }

    private void UpdateNav()
    {
        var group = groups.Find(g => g.Id == CurrentGroup);
        titleLabel.Text = searchResults.Visible ? UiLocalization.Get("Settings_SearchHeader_Title") : group?.Label ?? "";
        descriptionLabel.Text = searchResults.Visible ? UiLocalization.Get("Settings_SearchHeader_Description") : group?.Description ?? "";
        showingNav = true;
        foreach (ListViewItem item in nav.Items)
        {
            item.Selected = (string?)item.Tag == CurrentGroup && !searchResults.Visible;
        }
        showingNav = false;
        nav.Invalidate();
        UpdatePills();
    }

    // Every word a page shows (labels, checkboxes, buttons, box titles,
    // list columns) plus its keywords, matched as you type.
    internal void Search(string query)
    {
        var q = query.Trim();
        searchResults.BeginUpdate();
        searchResults.Items.Clear();
        if (q.Length > 0)
        {
            var seen = new HashSet<string>();
            foreach (var group in groups)
            {
                foreach (TabPage page in group.Tabs.TabPages)
                {
                    var where = group.Tabs.TabCount > 1 ? $"{group.Label} › {page.Text}" : group.Label;
                    foreach (var (text, matches, control) in SearchableTexts(page))
                    {
                        if (matches.Contains(q, StringComparison.OrdinalIgnoreCase) && seen.Add(where + "|" + text))
                        {
                            searchResults.Items.Add(new ListViewItem(new[] { text, where }) { Tag = (group.Id, page, control) });
                        }
                    }
                }
            }
            if (searchResults.Items.Count == 0)
            {
                searchResults.Items.Add(new ListViewItem(new[] { UiLocalization.Format("Settings_SearchNoMatchFormat", q), "" }) { ForeColor = DarkTheme.Muted });
            }
        }
        searchResults.EndUpdate();
        // Results take the group's place while there's a search.
        searchResults.Visible = q.Length > 0;
        foreach (var g in groups)
        {
            g.Tabs.Visible = !searchResults.Visible && g.Id == CurrentGroup;
        }
        UpdateNav();
    }

    // What a result shows, what it's matched against, and where it points.
    // A page's keywords match as the page itself.
    private static IEnumerable<(string Text, string Matches, Control Control)> SearchableTexts(TabPage page)
    {
        yield return (page.Text, page.Text + " " + PageKeywords.GetValueOrDefault(page.Text, ""), page);
        foreach (var control in Descendants(page))
        {
            if (control is SettingsRow row)
            {
                yield return (row.Title, row.SearchText, row);
                continue;
            }
            var text = control switch
            {
                Label or CheckBox or RadioButton or Button or GroupBox => control.Text,
                _ => control.AccessibleName,
            };
            if (!string.IsNullOrWhiteSpace(text))
            {
                var shown = text.Trim().ReplaceLineEndings(" ");
                yield return (shown, shown, control);
            }
            if (control is ListView list)
            {
                foreach (ColumnHeader column in list.Columns)
                {
                    yield return (column.Text, column.Text, list);
                }
            }
        }
    }

    private static IEnumerable<Control> Descendants(Control parent)
    {
        foreach (Control child in parent.Controls)
        {
            yield return child;
            if (child is SettingsRow)
            {
                continue; // matched as a whole
            }
            foreach (var grandchild in Descendants(child))
            {
                yield return grandchild;
            }
        }
    }

    // A result opens its group and page and points at the control.
    internal void OpenResult(ListViewItem? item)
    {
        if (item?.Tag is not ValueTuple<string, TabPage, Control> target)
        {
            return;
        }
        var (groupId, page, control) = target;
        ShowGroup(groupId);
        var tabs = groups.Find(g => g.Id == groupId)!.Tabs;
        tabs.SelectedTab = page;
        if (control == page)
        {
            return;
        }
        page.ScrollControlIntoView(control);
        if (control is SettingsRow row)
        {
            row.Flash();
            return;
        }
        if (control.CanFocus)
        {
            control.Focus();
        }
        var fore = control.ForeColor;
        control.ForeColor = DarkTheme.Accent;
        var timer = new System.Windows.Forms.Timer { Interval = 1500 };
        timer.Tick += (_, _) =>
        {
            timer.Dispose();
            if (!control.IsDisposed)
            {
                control.ForeColor = fore;
            }
        };
        timer.Start();
    }

    // #1119: Settings > Presets' active choice, as it's saved, so a
    // non-modal Settings applies it to the next reply.
    public Action<string?>? ActivePresetChanged { get; set; }

    public async Task RefreshAllAsync()
    {
        await RefreshPluginsAsync();
        await RefreshMemoryFactsAsync();
        await RefreshSkillsAsync();
        await RefreshRememberedAsync();
        await RefreshToolApprovalModeAsync();
        await RefreshGitApprovalModesAsync();
        await RefreshVoiceTabAsync();
        await (refreshSpeechWords?.Invoke() ?? Task.CompletedTask);
        await (refreshBriefing?.Invoke() ?? Task.CompletedTask);
        await (proactive?.ReloadAsync() ?? Task.CompletedTask);
        await (heartbeat?.ReloadAsync() ?? Task.CompletedTask);
        await (relationships?.ReloadAsync() ?? Task.CompletedTask);
        await (characterCards?.ReloadAsync() ?? Task.CompletedTask);
        await RefreshPerfTabAsync();
        await RefreshPresetsAsync();
        await RefreshModelTabAsync();
        await RefreshCodingModeAsync();
        await RefreshGroupModeAsync();
        await RefreshLlamaBuildAsync();
        await RefreshMobileDevicesAsync();
        await RefreshAccountsAsync();
        await RefreshMailCalendarAsync();
        await RefreshMcpServersAsync();
        await RefreshHooksAsync();
    }

    // #529 review: a failed load left its list untouched -- on first
    // open that renders as an empty list indistinguishable from "really
    // nothing here" (e.g. the memory-facts endpoint requires an admin
    // token when node-bot has MANA_ADMIN_SECRET configured, which this
    // client doesn't send -- there's no settings UI yet to enter one).
    // One visible placeholder row beats a silent, misleading empty state.
    private static void ShowLoadFailure(ListView list, string message)
    {
        // #1426: a row list sizes itself to the one line.
        if (list is RowList rows)
        {
            rows.ShowEntries([], null, $"Couldn't load: {message}");
            return;
        }
        list.Items.Clear();
        list.Items.Add(new ListViewItem($"Failed to load: {message}") { ForeColor = Color.Firebrick });
    }


    // #1426: a page holding one row that used to sit on another tab.
    private static TabPage OneRowPage(string title, Control row)
    {
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, AutoSize = true, Padding = new Padding(12) };
        layout.Controls.Add(row);
        return new TabPage(title) { Controls = { layout } };
    }

    // #1426: moved here from the tray. Starts or stops the 14B coding
    // engine (#1343); it can't run while a game does.
    private readonly SettingsSwitch codingModeCheck = new() { AccessibleName = "Coding mode" };
    private readonly Label codingModeStatus = SettingsRows.Status();
    private bool loadingCodingMode;


    private async Task RefreshCodingModeAsync()
    {
        try
        {
            var status = await backendClient.GetCodingSessionStatusAsync();
            loadingCodingMode = true;
            codingModeCheck.Checked = status.Active;
            codingModeCheck.Enabled = !status.IsGaming;
            codingModeStatus.Text = status.IsGaming ? $"Locked out while {status.Game ?? "a game"} is running."
                : status.Active ? "On: the 14B engine is loaded." : "Off.";
        }
        catch (Exception ex)
        {
            codingModeStatus.Text = $"Couldn't load: {BackendError.Describe(ex)}";
        }
        finally
        {
            loadingCodingMode = false;
        }
    }

    // #1426: moved here from the tray (#849). The launcher applies it live
    // through DictateAnywhereChanged.
    public Action<bool>? DictateAnywhereChanged { get; set; }


    private readonly SettingsSwitch groupModeCheck = new() { AccessibleName = "Group mode" };
    private readonly ComboBox groupPartnerCombo = new SettingsCombo() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 200, AccessibleName = "Group mode partner" };
    private readonly Label groupModeStatus = new() { AutoSize = true };
    private bool loadingGroupMode;

    internal CheckBox GroupModeCheck => groupModeCheck; // tests
    internal ComboBox GroupPartnerCombo => groupPartnerCombo; // tests
    internal Label GroupModeStatus => groupModeStatus; // tests


    private sealed record GroupPartner(string Id, string Name);

    internal async Task RefreshGroupModeAsync()
    {
        try
        {
            var (active, characters, group) = await backendClient.GetCharactersAsync();
            loadingGroupMode = true;
            groupPartnerCombo.Items.Clear();
            foreach (var (id, name) in characters.Where(c => c.Id != active))
            {
                groupPartnerCombo.Items.Add(new GroupPartner(id, name));
            }
            var partners = groupPartnerCombo.Items.Cast<GroupPartner>().ToList();
            groupPartnerCombo.SelectedItem = partners.FirstOrDefault(p => p.Id == group.Partner) ?? partners.FirstOrDefault();
            groupModeCheck.Checked = group.On;
            groupModeCheck.Enabled = groupPartnerCombo.Enabled = partners.Count > 0;
            var partnerName = (groupPartnerCombo.SelectedItem as GroupPartner)?.Name ?? UiLocalization.Get("Settings_Memory_GroupMode_FallbackPartner");
            groupModeStatus.Text = partners.Count == 0 ? UiLocalization.Get("Settings_Memory_GroupMode_NoPartner")
                : !group.On ? UiLocalization.Get("Common_OffPeriod")
                : group.Paused ? UiLocalization.Format("Settings_Memory_GroupMode_PausedFormat", partnerName)
                : UiLocalization.Format("Settings_Memory_GroupMode_OnFormat", partnerName);
        }
        catch (Exception ex)
        {
            groupModeStatus.Text = UiLocalization.Format("Common_CouldnLoadFormat", BackendError.Describe(ex));
        }
        finally
        {
            loadingGroupMode = false;
        }
    }

    private async Task SaveGroupModeAsync()
    {
        if (loadingGroupMode)
        {
            return;
        }
        try
        {
            await backendClient.SetGroupAsync(groupModeCheck.Checked, (groupPartnerCombo.SelectedItem as GroupPartner)?.Id);
        }
        catch (Exception ex)
        {
            groupModeStatus.Text = UiLocalization.Format("Settings_CouldNotSwitchFormat", BackendError.Describe(ex));
            return;
        }
        await RefreshGroupModeAsync();
    }

    // #1426: what Settings asks the launcher to do -- apply the avatar's
    // settings live, revert a merged PR. Set through SessionListForm.
    public Action? AvatarSettingsChanged { get; set; }
    public Action? RevertMergedPr { get; set; }

    private static readonly (string Id, string LabelKey)[] Framings =
    [
        ("full", "Settings_General_Framing_Full"),
        ("upperHalf", "Settings_General_Framing_UpperHalf"),
        ("bust", "Settings_General_Framing_Bust"),
    ];

    private sealed record LanguageChoice(string Code, string Label)
    {
        public override string ToString() => Label;
    }

    private SettingsRow BuildLanguageRow(ManaSettingsStore saved)
    {
        void Populate()
        {
            var currentCode = UiLocalization.NormalizeCode(saved.UiLanguage);
            if (string.IsNullOrEmpty(saved.UiLanguage) && !string.IsNullOrEmpty(UiLocalization.CurrentLanguageCode))
            {
                currentCode = UiLocalization.CurrentLanguageCode;
            }
            loadingRows = true;
            try
            {
                languageCombo.Items.Clear();
                foreach (var lang in UiLocalization.SupportedLanguages)
                {
                    var label = lang.Code == "" ? UiLocalization.Get("Language_System") : lang.DisplayName;
                    languageCombo.Items.Add(new LanguageChoice(lang.Code, label));
                }
                var idx = UiLocalization.SupportedLanguages
                    .Select((l, i) => (l, i))
                    .FirstOrDefault(x => string.Equals(x.l.Code, currentCode, StringComparison.OrdinalIgnoreCase))
                    .i;
                languageCombo.SelectedIndex = Math.Clamp(idx, 0, Math.Max(0, languageCombo.Items.Count - 1));
                languageCombo.Width = Math.Max(150, languageCombo.Items.Cast<LanguageChoice>().Max(o => TextRenderer.MeasureText(o.Label, languageCombo.Font).Width) + 30);
            }
            finally
            {
                loadingRows = false;
            }
        }

        Populate();
        languageCombo.AccessibleName = UiLocalization.Get("Settings_General_Language");
        var previous = languageCombo.SelectedIndex;
        void SelectLanguage(int index, bool recordUndo)
        {
            if (index < 0 || index >= languageCombo.Items.Count || languageCombo.Items[index] is not LanguageChoice choice)
            {
                return;
            }
            var before = previous;
            previous = index;
            var latest = ManaSettingsStore.Load(SettingsPath);
            latest.UiLanguage = string.IsNullOrEmpty(choice.Code) ? null : choice.Code;
            latest.Save(SettingsPath);
            saved.UiLanguage = latest.UiLanguage;
            UiLocalization.ApplyLanguage(choice.Code);
            if (recordUndo && before != index)
            {
                Changed($"{UiLocalization.Get("Settings_General_Language")} {choice.Label}", () =>
                {
                    loadingRows = true;
                    try
                    {
                        languageCombo.SelectedIndex = before;
                    }
                    finally
                    {
                        loadingRows = false;
                    }
                    SelectLanguage(before, recordUndo: false);
                });
            }
        }

        languageCombo.SelectedIndexChanged += (_, _) =>
        {
            if (loadingRows || previous == languageCombo.SelectedIndex)
            {
                return;
            }
            SelectLanguage(languageCombo.SelectedIndex, recordUndo: true);
        };

        var row = LocalizedRow("Settings_General_Language", "Settings_General_Language_Desc", "language locale interface ui", languageCombo);
        onLanguageChanged.Add(() =>
        {
            languageCombo.AccessibleName = UiLocalization.Get("Settings_General_Language");
            Populate();
            previous = languageCombo.SelectedIndex;
        });
        return row;
    }

    // #1426 stage 2: General as one page of rows -- startup, appearance, the
    // avatar (moved here from the tray), games and hotkeys. Each saves as
    // it's changed, the launcher applies it live, and Undo puts it back.
    private TabPage BuildGeneralPage()
    {
        var saved = ManaSettingsStore.Load(SettingsPath);
        void SaveAvatar(Action<ManaSettingsStore> change)
        {
            var latest = ManaSettingsStore.Load(SettingsPath);
            change(latest);
            latest.Save(SettingsPath);
            AvatarSettingsChanged?.Invoke();
        }

        var presets = DarkTheme.Presets.ToArray();
        void ApplyTheme(string preset, string? accentHex)
        {
            var theme = ManaThemeSettings.Load();
            theme.Preset = preset;
            theme.AccentHex = accentHex;
            theme.Save();
            DarkTheme.ApplyPresetLive(preset, accentHex); // every open window, no restart (#688)
        }
        var themeRow = ChoiceRow(UiLocalization.Get("Settings_General_Theme"), UiLocalization.Get("Settings_General_Theme_Desc"), "dark light color colour preset",
            Array.ConvertAll(presets, p => p.Label), Math.Max(0, Array.FindIndex(presets, p => p.Id == ManaThemeSettings.Load().Preset)),
            i => ApplyTheme(presets[i].Id, ManaThemeSettings.Load().AccentHex));
        onLanguageChanged.Add(() => themeRow.UpdateLocalization(UiLocalization.Get("Settings_General_Theme"), UiLocalization.Get("Settings_General_Theme_Desc"), "dark light color colour preset"));

        var accentNow = SettingsRows.Status();
        void ShowAccent() => accentNow.Text = ManaThemeSettings.Load().AccentHex ?? UiLocalization.Get("Settings_General_AccentColour_ThemesOwn");
        void SetAccent(string? hex)
        {
            var theme = ManaThemeSettings.Load();
            var before = theme.AccentHex;
            if (before == hex)
            {
                return;
            }
            ApplyTheme(theme.Preset, hex);
            ShowAccent();
            Changed(hex is null ? UiLocalization.Get("Settings_General_AccentColour_ResetUndo") : UiLocalization.Format("Settings_General_AccentColour_SetUndoFormat", hex), () => SetAccent(before));
        }
        ShowAccent();
        onLanguageChanged.Add(ShowAccent);
        var accentRow = LocalizedRow("Settings_General_AccentColour", "Settings_General_AccentColour_Desc", "color accent highlight", accentNow,
            ActionButton("Settings_General_AccentColour_Pick", () =>
            {
                using var picker = new ColorDialog { FullOpen = true, Color = DarkTheme.Accent };
                if (picker.ShowDialog(this) == DialogResult.OK)
                {
                    SetAccent($"#{picker.Color.R:x2}{picker.Color.G:x2}{picker.Color.B:x2}");
                }
            }),
            ActionButton("Common_Default", () => SetAccent(null)));

        gamingModeCheck.Checked = saved.GamingModeDetection;
        var gamingRow = LocalizedSwitchRow("Settings_General_GamingMode", "Settings_General_GamingMode_Desc", "game fullscreen detection", saved.GamingModeDetection, on =>
        {
            var latest = ManaSettingsStore.Load(SettingsPath);
            latest.GamingModeDetection = on;
            latest.Save(SettingsPath); // the launcher's 5s poll picks it up
            _ = RefreshPerfTabAsync();
        }, gamingStatusLabel, gamingModeCheck);

        var parts = new List<Control>
        {
            SectionLabel("Settings_General_Section_You"),
            BuildUserNameRow(),
            SectionLabel("Settings_General_Section_Startup"),
            BuildStartWithWindowsRow(changed: Changed),
            BuildLanguageRow(saved),
            SectionLabel("Settings_General_Section_Appearance"),
            themeRow,
            accentRow,
            LocalizedSwitchRow("Settings_General_WallpaperGlass", "Settings_General_WallpaperGlass_Desc", "mica wallpaper glass backdrop glow",
                ManaThemeSettings.Load().WallpaperGlass, on =>
                {
                    var theme = ManaThemeSettings.Load();
                    theme.WallpaperGlass = on;
                    theme.Save();
                    GlassSurface.WallpaperGlass = on;
                    DarkTheme.ApplyPresetLive(theme.Preset, theme.AccentHex); // redraws every open window's glass
                }),
            SectionLabel("Settings_General_Section_Avatar"),
            LocalizedSwitchRow("Settings_General_HideWithChat", "Settings_General_HideWithChat_Desc", "overlay hide",
                saved.AvatarHidesWithChat, on => SaveAvatar(s => s.AvatarHidesWithChat = on)),
            LocalizedSwitchRow("Settings_General_ClickThrough", "Settings_General_ClickThrough_Desc", "click through overlay mouse",
                saved.AvatarClickThrough, on => SaveAvatar(s => s.AvatarClickThrough = on)),
            LocalizedChoiceRow("Settings_General_Framing", "Settings_General_Framing_Desc", "body bust upper half crop",
                Array.ConvertAll(Framings, f => f.LabelKey), Array.FindIndex(Framings, f => f.Id == (saved.OverlayFraming ?? "upperHalf")),
                i => SaveAvatar(s => s.OverlayFraming = Framings[i].Id)),
            ChoiceRow(UiLocalization.Get("Settings_General_Size"), UiLocalization.Get("Settings_General_Size_Desc"), "scale zoom bigger smaller",
                Array.ConvertAll(AvatarOverlayForm.OverlayScales, scale => $"{scale * 100:0}%"), Array.IndexOf(AvatarOverlayForm.OverlayScales, saved.OverlayScale ?? 1.5f),
                i => SaveAvatar(s => s.OverlayScale = AvatarOverlayForm.OverlayScales[i])),
            LocalizedSwitchRow("Settings_General_Captions", "Settings_General_Captions_Desc", "subtitles text",
                saved.CaptionsShown(), on => SaveAvatar(s => s.Captions = on)),
            LocalizedSwitchRow("Settings_General_ChatBubbles", "Settings_General_ChatBubbles_Desc", "speech bubble",
                saved.ChatBubbles, on => SaveAvatar(s =>
                {
                    s.Captions ??= s.CaptionsShown(); // keep captions as they're showing now
                    s.ChatBubbles = on;
                })),
            LocalizedRow("Settings_General_VTubeStudio", "Settings_General_VTubeStudio_Desc", "vtube vts live2d model",
                ActionButton("Common_OpenEllipsis", () => new VTubeStudioForm(backendClient).Show())),
            SectionLabel("Settings_General_Section_Games"),
            gamingRow,
            SectionLabel("Settings_General_Section_Hotkeys"),
        };
        foreach (var action in HotkeyBindings.Actions)
        {
            parts.Add(BuildHotkeyRow(action));
        }
        parts.Add(NoteLabel("Settings_General_Hotkeys_Note"));
        return SettingsRows.Page(UiLocalization.Get("Settings_Group_General"), parts.ToArray());
    }

    // A row with a switch that saves on each flip; Undo flips it back.
    private SettingsRow SwitchRow(string name, string explanation, string keywords, bool value, Action<bool> save, Control? status = null, SettingsSwitch? flip = null)
    {
        flip ??= new SettingsSwitch { AccessibleName = name };
        flip.Checked = value;
        var control = flip;
        control.CheckedChanged += (_, _) =>
        {
            if (loadingRows)
            {
                return;
            }
            save(control.Checked);
            Changed($"{name} {(control.Checked ? "on" : "off")}", () => control.Checked = !control.Checked);
        };
        return status is null ? new SettingsRow(name, explanation, keywords, control) : new SettingsRow(name, explanation, keywords, status, control);
    }

    // #1426 stage 2: Memory as one page of rows -- the facts she keeps about
    // you, each character's own notes (#914), group mode, skills, presets
    // and the memory tools. Character cards and "Tell Mana what to remember"
    // come in their own PRs.
    private RelationshipPanel? relationships;
    private CharactersPanel? characterCards;

    // #1426: the launcher's character switch, which also speaks her handoff line.
    public Func<string, Task>? SwitchCharacter { get; set; }

    internal CharactersPanel? CharacterCards => characterCards; // tests

    private TabPage BuildMemoryPage()
    {
        relationships = new RelationshipPanel(backendClient, loadNow: false);
        characterCards = new CharactersPanel(backendClient, async id =>
        {
            if (SwitchCharacter is { } switchTo)
            {
                await switchTo(id);
            }
            else
            {
                await backendClient.SetCharacterAsync(id);
            }
        });
        // Who's active, or who exists, changed: the rows that list them follow.
        characterCards.Changed += () =>
        {
            _ = RefreshGroupModeAsync();
            _ = relationships.ReloadAsync();
        };
        var parts = new List<Control>
        {
            SectionLabel("Settings_Memory_Section_WhatSheKnows"),
            BuildFactsRow(),
            SectionLabel("Settings_Memory_Section_Characters"),
        };
        parts.AddRange(characterCards.Rows);
        parts.AddRange(relationships.Rows);
        parts.AddRange(BuildGroupModeRows());
        parts.Add(SectionLabel("Settings_Memory_Section_Skills"));
        parts.AddRange(BuildSkillsRows());
        parts.Add(SectionLabel("Settings_Memory_Section_Presets"));
        parts.AddRange(BuildPresetsRows());
        parts.Add(SectionLabel("Settings_Memory_Section_Tools"));
        parts.Add(LocalizedRow("Settings_Memory_MemoryGraph", "Settings_Memory_MemoryGraph_Desc", "graph map links",
            ActionButton("Common_OpenEllipsis", () => new MemoryGraphForm(backendClient).Show())));
        parts.Add(LocalizedRow("Settings_Memory_EditSnapshots", "Settings_Memory_EditSnapshots_Desc", "snapshots undo rollback history",
            ActionButton("Common_OpenEllipsis", () => new SnapshotsForm(backendClient).Show())));
        return LocalizedPage("Settings_Group_Memory", parts.ToArray());
    }

    // #1426: the facts she keeps about you, like Claude's memory tab: a
    // rounded search and pills to filter by state (with counts) over the
    // facts grouped by what they're about, one line each, the picked one's
    // actions as icons at its end. Facts sync both ways with the Obsidian
    // vault (#935), whose state is the quiet line under the list.
    private static readonly (string State, string LabelKey)[] FactFilters =
    [
        ("active", "Settings_Memory_Filter_Active"),
        ("pending", "Settings_Memory_Filter_Waiting"),
        ("archived", "Settings_Memory_Filter_Archived"),
    ];
    private string factFilter = "active";
    private readonly List<SettingsPill> factChips = new();
    private readonly LinkLabel openVaultLink = new() { Text = UiLocalization.Get("Settings_Memory_OpenVault"), AutoSize = true };
    private readonly VaultDot vaultDot = new();
    private ManaVaultStatus? vault;

    internal RowList FactsList => factsList; // tests
    internal IReadOnlyList<SettingsPill> FactChips => factChips; // tests

    // #1426: node-bot's FACT_CATEGORIES, in the order the list shows them.
    internal static (string Id, string Label)[] FactCategories =>
        [
            ("about-you", UiLocalization.Get("Settings_Memory_Cat_AboutYou")),
            ("projects", UiLocalization.Get("Settings_Memory_Cat_Projects")),
            ("hobbies", UiLocalization.Get("Settings_Memory_Cat_Hobbies")),
            ("people", UiLocalization.Get("Settings_Memory_Cat_People")),
            ("other", UiLocalization.Get("Settings_Memory_Cat_Other")),
        ];

    internal static string FactState(ManaMemoryFact fact) => fact.Status is "pending" or "archived" ? fact.Status : "active";

    // "Today", "3 Oct", or "3 Oct 2025" from another year.
    internal static string UpdatedText(string? iso, DateTimeOffset now)
    {
        if (!DateTimeOffset.TryParse(iso, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out var at))
        {
            return "";
        }
        var local = at.ToOffset(now.Offset);
        if (local.Date == now.Date)
        {
            return UiLocalization.Get("Common_Today");
        }
        if (UiLocalization.CurrentUICulture.TwoLetterISOLanguageName == "en")
        {
            return local.Year == now.Year
                ? local.ToString("d MMM", System.Globalization.CultureInfo.InvariantCulture)
                : local.ToString("d MMM yyyy", System.Globalization.CultureInfo.InvariantCulture);
        }
        return UiLocalization.FormatDate(local);
    }

    // The vault line: whether the sync works and when it last ran.
    internal static string VaultLine(ManaVaultStatus status, DateTimeOffset now) =>
        status.VaultDir is null ? UiLocalization.Get("Settings_Memory_Vault_Off")
        : status.Error is not null ? UiLocalization.Get("Settings_Memory_Vault_SyncFailed")
        : status.LastSyncAt is { } at ? UiLocalization.Format("Settings_Memory_Vault_SyncedFormat", Ago(now - at))
        : UiLocalization.Get("Settings_Memory_Vault_NotSyncedYet");

    private static string Ago(TimeSpan span) =>
        span.TotalMinutes < 1 ? UiLocalization.Get("Common_JustNow")
        : span.TotalHours < 1 ? UiLocalization.Format("Common_MinutesAgoFormat", (int)span.TotalMinutes)
        : span.TotalDays < 1 ? UiLocalization.Format("Common_HoursAgoFormat", (int)span.TotalHours)
        : UiLocalization.Format("Common_DaysAgoFormat", (int)span.TotalDays);

    private SettingsRow BuildFactsRow()
    {
        factsList.MaxVisibleRows = 9; // about seven facts and their groups; then it scrolls, so the page doesn't grow
        factsList.ActionsFor = FactActionsFor;
        factsList.ItemActivate += async (_, _) =>
        {
            if (SelectedFact is { } fact && FactState(fact) != "archived")
            {
                await EditSelectedFactAsync();
            }
        };

        StyleSearchBox(factsSearch);
        factsSearch.Dock = DockStyle.Fill;
        factsSearch.PlaceholderText = UiLocalization.Get("Settings_Memory_SearchFacts");
        factsSearch.TextChanged += (_, _) => ShowFacts();
        var search = SettingsRows.RoundField(factsSearch, 200);
        var top = SettingsRows.Line(search);
        top.Margin = Padding.Empty;
        foreach (var (state, labelKey) in FactFilters)
        {
            var chip = new SettingsPill { Text = UiLocalization.Get(labelKey), Tag = (state, labelKey), Checked = state == factFilter, Margin = new Padding(6, 0, 0, 0) };
            chip.CheckedChanged += (_, _) =>
            {
                if (chip.Checked)
                {
                    factFilter = state;
                    ShowFacts();
                }
            };
            factChips.Add(chip);
            top.Controls.Add(chip);
        }
        var add = ActionButton("Settings_Memory_AddButton", () => _ = AddFactAsync());
        SettingsRows.MakePrimary(add);
        add.Margin = new Padding(10, 0, 0, 0);
        top.Controls.Add(add);

        // #935: the vault's state, opening it, and a sync right now.
        LinkLabel Link(LinkLabel link)
        {
            link.LinkColor = link.ActiveLinkColor = DarkTheme.Accent;
            link.DisabledLinkColor = DarkTheme.Muted;
            link.LinkBehavior = LinkBehavior.HoverUnderline;
            link.BackColor = Color.Transparent;
            link.Margin = new Padding(6, 1, 0, 0);
            link.Enabled = false;
            return link;
        }
        Link(openVaultLink).LinkClicked += (_, _) =>
        {
            if (vault?.VaultDir is not { } dir)
            {
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo($"obsidian://open?path={Uri.EscapeDataString(dir)}") { UseShellExecute = true });
            }
            catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
            {
                vaultStatusLabel.Text = UiLocalization.Format("Settings_Memory_Vault_OpenErrFormat", ex.Message);
            }
        };
        Link(vaultSyncButton).LinkClicked += async (_, _) =>
        {
            vaultSyncButton.Enabled = false;
            try
            {
                ShowVaultStatus(await backendClient.SyncMemoryVaultAsync());
                await RefreshMemoryFactsAsync();
            }
            catch (Exception ex)
            {
                Console.WriteLine($"SettingsPanel: vault sync failed. {ex.Message}");
                if (!IsDisposed)
                {
                    vaultStatusLabel.Text = UiLocalization.Format("Settings_Memory_Vault_SyncFailedDetailFormat", BackendError.Describe(ex));
                    vaultSyncButton.Enabled = true;
                }
            }
        };
        vaultStatusLabel.BackColor = Color.Transparent;
        vaultStatusLabel.MaximumSize = new Size(420, 0);
        vaultStatusLabel.Margin = new Padding(2, 1, 0, 0);
        var listPanel = SettingsRows.RoundPanel(factsList);
        var askLine = BuildAskLine();
        onLanguageChanged.Add(() =>
        {
            factsSearch.PlaceholderText = UiLocalization.Get("Settings_Memory_SearchFacts");
            openVaultLink.Text = UiLocalization.Get("Settings_Memory_OpenVault");
            vaultSyncButton.Text = UiLocalization.Get("Settings_Memory_SyncNow");
            askBox.PlaceholderText = UiLocalization.Get("Settings_Memory_AskPlaceholder");
            askBox.AccessibleName = askBox.PlaceholderText;
            saveAnswer.Text = UiLocalization.Get("Settings_Memory_SaveAnswer");
            dropAnswer.Text = pendingAnswer is null ? UiLocalization.Get("Settings_Memory_Okay") : UiLocalization.Get("Settings_Memory_NotThat");
            if (vault is not null) ShowVaultStatus(vault);
            ShowFacts();
        });
        return LocalizedRowBelow("Settings_Memory_FactsAboutYou", "Settings_Memory_FactsAboutYou_Desc", "memory remember knowledge facts obsidian vault pin ask tell change",
            top, listPanel, askLine, answer, SettingsRows.Line(vaultDot, vaultStatusLabel, openVaultLink, vaultSyncButton));
    }

    // #1426: "Tell Mana what to remember or change" under the facts: she
    // answers with the change she'd make ("I'll change ... Okay?"), saved
    // only by Save it.
    private readonly TextBox askBox = new() { PlaceholderText = UiLocalization.Get("Settings_Memory_AskPlaceholder"), AccessibleName = UiLocalization.Get("Settings_Memory_AskPlaceholder"), Dock = DockStyle.Fill };
    private readonly Label answerReply = new() { AutoSize = true, MaximumSize = new Size(620, 0), ForeColor = DarkTheme.Text, BackColor = Color.Transparent, UseMnemonic = false };
    private readonly FlowLayoutPanel answerChanges = SettingsRows.Stack();
    private readonly Button saveAnswer = SettingsRows.Action(UiLocalization.Get("Settings_Memory_SaveAnswer"), () => { });
    private readonly LinkLabel dropAnswer = new() { Text = UiLocalization.Get("Settings_Memory_NotThat"), AutoSize = true };
    private Control answer = SettingsRows.Stack();
    private ManaMemoryAnswer? pendingAnswer;

    internal TextBox AskBox => askBox; // tests
    internal Label AnswerReply => answerReply; // tests
    internal FlowLayoutPanel AnswerChanges => answerChanges; // tests
    internal Button SaveAnswerButton => saveAnswer; // tests

    private Control BuildAskLine()
    {
        askBox.BackColor = DarkTheme.Panel;
        askBox.ForeColor = DarkTheme.Text;
        askBox.KeyDown += (_, e) =>
        {
            if (e.KeyCode == Keys.Enter)
            {
                e.SuppressKeyPress = true;
                _ = AskMemoryAsync();
            }
        };
        SettingsRows.MakePrimary(saveAnswer);
        saveAnswer.Click += async (_, _) => await SaveAnswerAsync();
        dropAnswer.LinkColor = dropAnswer.ActiveLinkColor = DarkTheme.Muted;
        dropAnswer.LinkBehavior = LinkBehavior.HoverUnderline;
        dropAnswer.BackColor = Color.Transparent;
        dropAnswer.Margin = new Padding(10, 7, 0, 0);
        dropAnswer.LinkClicked += (_, _) =>
        {
            pendingAnswer = null;
            answer.Visible = false;
        };
        // Her answer: a tinted bubble beside her letter, like a chat reply.
        answerChanges.Margin = new Padding(0, 4, 0, 2);
        var buttons = SettingsRows.Line(saveAnswer, dropAnswer);
        buttons.Margin = new Padding(0, 6, 0, 0);
        answer = SettingsRows.Bubble("M", SettingsRows.Stack(answerReply, answerChanges, buttons));
        answer.Visible = false;
        return SettingsRows.AskField(askBox, "\uE8BD", () => _ = AskMemoryAsync());
    }

    internal async Task AskMemoryAsync()
    {
        var text = askBox.Text.Trim();
        if (text.Length == 0)
        {
            return;
        }
        pendingAnswer = null;
        answerReply.Text = UiLocalization.Get("Settings_Memory_Thinking");
        answerReply.ForeColor = DarkTheme.Muted;
        ShowChanges([]);
        saveAnswer.Visible = dropAnswer.Visible = false;
        answer.Visible = true;
        ManaMemoryAnswer reply;
        try
        {
            reply = await backendClient.AskMemoryAsync(text);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            if (!IsDisposed)
            {
                answerReply.Text = BackendError.Describe(ex);
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        answerReply.Text = reply.Reply;
        answerReply.ForeColor = DarkTheme.Text;
        ShowChanges(reply.Changes);
        pendingAnswer = reply.Changes.Count > 0 ? reply : null;
        saveAnswer.Visible = pendingAnswer is not null;
        dropAnswer.Visible = true;
        dropAnswer.Text = pendingAnswer is null ? UiLocalization.Get("Settings_Memory_Okay") : UiLocalization.Get("Settings_Memory_NotThat");
    }

    // Each change on its own line: what changes, the old words struck
    // through, the new ones after an arrow.
    private void ShowChanges(IReadOnlyList<ManaMemoryChange> changes)
    {
        foreach (var old in answerChanges.Controls.Cast<Control>().ToList())
        {
            old.Dispose();
        }
        foreach (var change in changes)
        {
            Label Part(string text, Color color, FontStyle style = FontStyle.Regular) =>
                new() { Text = text, AutoSize = true, ForeColor = color, BackColor = Color.Transparent, UseMnemonic = false, Margin = new Padding(0, 0, 4, 0), Font = style == FontStyle.Regular ? Font : new Font(Font, style) };
            var line = SettingsRows.Line();
            line.Margin = new Padding(0, 2, 0, 0);
            var (verb, color) = change.Action switch
            {
                "add" => (UiLocalization.Get("Settings_Memory_Change_Remember"), DarkTheme.Green),
                "change" => (UiLocalization.Get("Settings_Memory_Change_Change"), DarkTheme.Accent),
                "archive" => (UiLocalization.Get("Settings_Memory_Change_Archive"), DarkTheme.Muted),
                _ => (UiLocalization.Get("Settings_Memory_Change_Forget"), Color.IndianRed),
            };
            line.Controls.Add(Part(verb, color, FontStyle.Bold));
            line.Controls.Add(Part(change.Key, DarkTheme.Text));
            if (change.Action == "change" && change.Was.Length > 0)
            {
                line.Controls.Add(Part(change.Was, DarkTheme.Muted, FontStyle.Strikeout));
                line.Controls.Add(Part("→", DarkTheme.Muted));
            }
            if (change.Text.Length > 0)
            {
                line.Controls.Add(Part(change.Text, DarkTheme.Text));
            }
            answerChanges.Controls.Add(line);
        }
        answerChanges.Visible = changes.Count > 0;
    }

    internal async Task SaveAnswerAsync()
    {
        if (pendingAnswer is not { } saving)
        {
            return;
        }
        try
        {
            await backendClient.ApplyMemoryAnswerAsync(saving);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            if (!IsDisposed)
            {
                answerReply.Text = UiLocalization.Format("Settings_CouldNotSaveItFormat", BackendError.Describe(ex));
            }
            return;
        }
        pendingAnswer = null;
        askBox.Clear();
        answer.Visible = false;
        await RefreshMemoryFactsAsync();
    }

    private ManaMemoryFact? SelectedFact => factsList.SelectedItems.Count > 0 ? factsList.SelectedItems[0].Tag as ManaMemoryFact : null;

    // What can be done with a fact, by its state: the icons on its row and
    // its right-click menu.
    private IReadOnlyList<RowList.RowAction> FactActionsFor(object value)
    {
        if (value is not ManaMemoryFact fact)
        {
            return [];
        }
        RowList.RowAction Act(string glyph, string name, Func<Task> run) => new(glyph, name, run);
        var move = Act("", UiLocalization.Get("Settings_Memory_Action_MoveTo"), () => ShowMoveMenu(fact));
        return FactState(fact) switch
        {
            "pending" =>
            [
                Act("", UiLocalization.Get("Settings_Memory_Action_Confirm"), ConfirmSelectedFactAsync),
                Act("", UiLocalization.Get("Common_Edit"), EditSelectedFactAsync),
                move,
                Act("", UiLocalization.Get("Settings_Memory_Action_NotTrue"), DeleteSelectedFactAsync),
            ],
            "archived" =>
            [
                Act("", UiLocalization.Get("Settings_Memory_Action_Restore"), RestoreSelectedFactAsync),
                Act("", UiLocalization.Get("Common_Delete"), DeleteSelectedFactAsync),
            ],
            _ => new[]
            {
                Act("", UiLocalization.Get("Common_Edit"), EditSelectedFactAsync),
                Act(fact.Pinned ? "" : "", UiLocalization.Get(fact.Pinned ? "Settings_Memory_Action_Unpin" : "Settings_Memory_Action_Pin"), TogglePinSelectedFactAsync),
                fact.Trigger == "" ? null : Act(fact.Paused ? "" : "", UiLocalization.Get(fact.Paused ? "Settings_Memory_Action_ResumeReminder" : "Settings_Memory_Action_PauseReminder"), TogglePauseSelectedFactAsync),
                move,
                Act("", UiLocalization.Get("Settings_Memory_Action_Archive"), ArchiveSelectedFactAsync),
                Act("", UiLocalization.Get("Common_Delete"), DeleteSelectedFactAsync),
            }.OfType<RowList.RowAction>().ToArray(),
        };
    }

    // #1426: moves the fact to another group, picked from a menu at the pointer.
    private Task ShowMoveMenu(ManaMemoryFact fact)
    {
        var menu = new ContextMenuStrip();
        foreach (var (id, label) in FactCategories)
        {
            var item = new ToolStripMenuItem(label) { Checked = id == fact.Category };
            item.Click += async (_, _) => await MoveFactAsync(fact, id);
            menu.Items.Add(item);
        }
        menu.Closed += (_, _) => BeginInvoke(menu.Dispose);
        menu.Show(Cursor.Position);
        return Task.CompletedTask;
    }

    internal async Task MoveFactAsync(ManaMemoryFact fact, string category)
    {
        if (category == fact.Category)
        {
            return;
        }
        try
        {
            await backendClient.SetMemoryFactCategoryAsync(fact.Key, category);
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                vaultStatusLabel.Text = UiLocalization.Format("Settings_Memory_CouldNotMoveFormat", fact.Key, BackendError.Describe(ex));
            }
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    private async Task RestoreSelectedFactAsync()
    {
        if (SelectedFact is not { } fact)
        {
            return;
        }
        try
        {
            await backendClient.RestoreMemoryFactAsync(fact.Key);
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                vaultStatusLabel.Text = UiLocalization.Format("Settings_Memory_CouldNotRestoreFormat", fact.Key, BackendError.Describe(ex));
            }
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    // #1426: group mode (#914) moved here from the tray: a second character
    // replies alongside the active one, and her avatar stands beside Mana's.
    private Control[] BuildGroupModeRows()
    {
        groupModeStatus.ForeColor = DarkTheme.Muted;
        groupModeStatus.BackColor = Color.Transparent;
        groupModeStatus.MaximumSize = new Size(260, 0);
        groupPartnerCombo.BackColor = DarkTheme.Panel;
        groupPartnerCombo.ForeColor = DarkTheme.Text;
        groupPartnerCombo.DisplayMember = nameof(GroupPartner.Name);
        groupModeCheck.AccessibleName = UiLocalization.Get("Settings_Memory_GroupMode");
        groupPartnerCombo.AccessibleName = UiLocalization.Get("Settings_Memory_Partner");
        groupModeCheck.CheckedChanged += async (_, _) => await SaveGroupModeAsync();
        groupPartnerCombo.SelectedIndexChanged += async (_, _) =>
        {
            if (groupModeCheck.Checked)
            {
                await SaveGroupModeAsync();
            }
        };
        onLanguageChanged.Add(() =>
        {
            groupModeCheck.AccessibleName = UiLocalization.Get("Settings_Memory_GroupMode");
            groupPartnerCombo.AccessibleName = UiLocalization.Get("Settings_Memory_Partner");
        });
        return new Control[]
        {
            LocalizedRow("Settings_Memory_GroupMode", "Settings_Memory_GroupMode_Desc", "group partner duo evil mana second character",
                groupModeStatus, groupModeCheck),
            LocalizedRow("Settings_Memory_Partner", "Settings_Memory_Partner_Desc", "group partner", groupPartnerCombo),
        };
    }

    private Control[] BuildSkillsRows()
    {
        skillsList.MaxVisibleRows = 6;
        skillsList.ActionsFor = _ =>
        [
            new("\uE70F", UiLocalization.Get("Common_Edit"), EditSelectedSkillAsync),
            new("\uE74D", UiLocalization.Get("Common_Delete"), DeleteSelectedSkillAsync),
        ];
        skillsList.ItemActivate += async (_, _) => await EditSelectedSkillAsync();
        return new Control[]
        {
            LocalizedRowBelow("Settings_Memory_HerSkills", "Settings_Memory_HerSkills_Desc", "skills know-how abilities",
                SettingsRows.RoundPanel(skillsList), SettingsRows.Line(
                    ActionButton("Settings_Memory_NewEllipsis", () => _ = CreateSkillAsync()),
                    ActionButton("Settings_Memory_ImportFolder", () => _ = ImportSkillFolderAsync()),
                    ActionButton("Settings_Memory_ImportZip", () => _ = ImportSkillZipAsync()),
                    ActionButton("Settings_Memory_ImportLink", () => _ = ImportSkillLinkAsync()))),
            // Q20: how Mana may use imported skills (default: ask the first time).
            LocalizedChoiceRow("Settings_Memory_ImportedSkills", "Settings_Memory_ImportedSkills_Desc", "import skill openclaw agentskills",
                ["Settings_Memory_ImportedSkills_Free", "Settings_Memory_ImportedSkills_Each", "Settings_Memory_ImportedSkills_First"], 2, i => _ = SaveImportedSkillUseAsync(i), importedSkillUseBox),
        };
    }

    private async Task SaveImportedSkillUseAsync(int index)
    {
        try
        {
            await backendClient.SetImportedSkillUseAsync(ImportedSkillUseModes[index]);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to save the imported-skills setting. {ex.Message}");
        }
    }

    // #573: full CRUD -- New and Edit share PresetDialog, Edit pre-filled
    // from the item's ManaPreset (its Tag). #681: the active one reaches
    // every reply.
    private Control[] BuildPresetsRows()
    {
        presetsList.MaxVisibleRows = 4;
        presetsList.ActionsFor = _ =>
        [
            new("\uE70F", UiLocalization.Get("Common_Edit"), EditSelectedPresetAsync),
            new("\uE74D", UiLocalization.Get("Common_Delete"), DeleteSelectedPresetAsync),
        ];
        presetsList.ItemActivate += async (_, _) => await EditSelectedPresetAsync();

        activePresetCombo.BackColor = DarkTheme.Panel;
        activePresetCombo.ForeColor = DarkTheme.Text;
        activePresetCombo.AccessibleName = UiLocalization.Get("Settings_Memory_ActivePreset");
        activePresetCombo.SelectedIndexChanged += (_, _) =>
        {
            if (!populatingPresets)
            {
                SaveActivePresetId((activePresetCombo.SelectedItem as ManaPreset)?.Id);
            }
        };
        onLanguageChanged.Add(() => activePresetCombo.AccessibleName = UiLocalization.Get("Settings_Memory_ActivePreset"));
        return new Control[]
        {
            LocalizedRow("Settings_Memory_ActivePreset", "Settings_Memory_ActivePreset_Desc", "preset style persona instructions", activePresetCombo),
            LocalizedRowBelow("Settings_Memory_YourPresets", "Settings_Memory_YourPresets_Desc", "presets instructions",
                SettingsRows.RoundPanel(presetsList), SettingsRows.Line(
                    ActionButton("Settings_Memory_NewEllipsis", () => _ = CreatePresetAsync()))),
        };
    }

    // #1426: Permissions as one page of rows -- the rules for her tools and
    // her git and GitHub work, the answers she remembers, and the folders and
    // camera she may use. What's waiting is the chat window's "Waiting for
    // you" (stage 3).
    private DesktopFoldersPanel? desktopFolders;

    internal RowList RememberedList => rememberedList; // tests
    internal Label GitDangerWarning => gitDangerWarning; // tests

    private TabPage BuildPermissionsPage()
    {
        rememberedList.ActionsFor = _ => [new("", UiLocalization.Get("Settings_Permissions_ForgetAction"), ForgetSelectedAsync)];

        var toolRow = LocalizedChoiceRow("Settings_Permissions_AskTools", "Settings_Permissions_AskTools_Desc", "approval approvals ask tools",
            ["Settings_Permissions_AskTools_Smart", "Settings_Permissions_AskTools_Every", "Settings_Permissions_AskTools_Destructive"],
            0, picked => _ = SaveToolApprovalModeAsync(), toolApprovalModeCombo,
            confirm: picked => picked != Array.IndexOf(ToolApprovalModes, "off") ||
                confirmApprovalOff("Tools may change files, run commands or send data without asking. Destructive commands still require approval."));

        (string NameKey, string ExplanationKey, string Keywords)[] tiers =
        [
            ("Settings_Permissions_GitLocal", "Settings_Permissions_GitLocal_Desc", "git local branch commit"),
            ("Settings_Permissions_GitHub", "Settings_Permissions_GitHub_Desc", "github push pr issue comment"),
            ("Settings_Permissions_GitDanger", "Settings_Permissions_GitDanger_Desc", "git merge force push main delete"),
        ];
        var gitRows = new List<Control>();
        for (var i = 0; i < gitApprovalCombos.Length; i++)
        {
            var tier = GitApprovalTiers[i];
            var combo = gitApprovalCombos[i];
            var row = LocalizedChoiceRow(tiers[i].NameKey, tiers[i].ExplanationKey, tiers[i].Keywords,
                ["Settings_Permissions_GitOpt_Ask", "Settings_Permissions_GitOpt_Once", "Settings_Permissions_GitOpt_Off"],
                0, picked => _ = SaveGitApprovalModeAsync(tier, combo), combo,
                confirm: picked => tier != "danger" || picked != Array.IndexOf(GitApprovalModes, "off") ||
                    confirmApprovalOff("Mana may merge pull requests, force-push, push to main or delete branches without asking. Work may be lost."));
            gitRows.Add(tier == "danger" ? Said(gitDangerWarning, row, DarkTheme.Warn) : row);
        }

        // #1265: Mana's daily Folio update PRs, through "GitHub writes".
        keepFolioCheck.AccessibleName = UiLocalization.Get("Settings_Permissions_KeepFolio");
        keepFolioCheck.CheckedChanged += async (_, _) =>
        {
            if (!loadingRows)
            {
                await SaveKeepFolioAsync();
            }
        };
        onLanguageChanged.Add(() => keepFolioCheck.AccessibleName = UiLocalization.Get("Settings_Permissions_KeepFolio"));
        folioStatusLabel.ForeColor = DarkTheme.Muted;
        folioStatusLabel.BackColor = Color.Transparent;
        folioStatusLabel.MaximumSize = new Size(240, 0);
        var checkFolio = ActionButton("Settings_Permissions_CheckNow", () => _ = CheckFolioAsync(), "Settings_Permissions_CheckFolioAccessible");

        desktopFolders = new DesktopFoldersPanel();
        var saved = ManaSettingsStore.Load();
        var parts = new List<Control>
        {
            SectionLabel("Settings_Permissions_Section_Tools"),
            toolRow,
            SectionLabel("Settings_Permissions_Section_Git"),
        };
        parts.AddRange(gitRows);
        parts.Add(LocalizedRow("Settings_Permissions_KeepFolio", "Settings_Permissions_KeepFolio_Desc", "folio update pr",
            folioStatusLabel, checkFolio, keepFolioCheck));
        parts.Add(SectionLabel("Settings_Permissions_Section_Remembered"));
        parts.Add(LocalizedRowBelow("Settings_Permissions_AlwaysNever", "Settings_Permissions_AlwaysNever_Desc", "approval remembered always never forget",
            SettingsRows.RoundPanel(rememberedList)));
        parts.Add(SectionLabel("Settings_Permissions_Section_FilesCamera"));
        parts.AddRange(desktopFolders.Rows);
        // #912: off by default; read at each snapshot (the camera hotkey, or
        // Mana's vision__camera when I ask her to look at something).
        parts.Add(LocalizedSwitchRow("Settings_Permissions_CameraSnapshots", "Settings_Permissions_CameraSnapshots_Desc", "camera webcam photo look",
            saved.CameraSnapshots, on =>
            {
                var latest = ManaSettingsStore.Load();
                latest.CameraSnapshots = on;
                latest.Save();
            }));
        parts.Add(BuildSnapshotFolderRow());
        return LocalizedPage("Settings_Group_Permissions", parts.ToArray());
    }

    private async Task CheckFolioAsync()
    {
        folioStatusLabel.Text = UiLocalization.Get("Settings_Permissions_Checking");
        string text;
        try
        {
            text = await backendClient.CheckFolioNowAsync();
        }
        catch (Exception ex)
        {
            text = UiLocalization.Format("Settings_Permissions_CouldNotCheckFormat", BackendError.Describe(ex));
        }
        if (!IsDisposed)
        {
            folioStatusLabel.Text = text;
        }
    }

    // A row with a dropdown that saves on each pick; Undo picks the one before.
    // combo: one the page keeps to show a fresh load in (inside loadingRows).
    private SettingsRow ChoiceRow(string name, string explanation, string keywords, string[] options, int index, Action<int> save, ComboBox? combo = null, Control? status = null)
    {
        var box = SettingsRows.Choice(name, options, index, combo);
        var previous = box.SelectedIndex;
        box.SelectedIndexChanged += (_, _) =>
        {
            var before = previous;
            previous = box.SelectedIndex;
            if (loadingRows || before == box.SelectedIndex)
            {
                return;
            }
            save(box.SelectedIndex);
            Changed($"{name} {box.Text}", () => box.SelectedIndex = before);
        };
        return status is null ? new SettingsRow(name, explanation, keywords, box) : new SettingsRow(name, explanation, keywords, status, box);
    }

    private bool loadingRows; // showing what the backend has, not a change

    // #1426 stage 2: Voice as one page of rows. The microphone's settings
    // are read each time listening starts; the vocabulary applies to the
    // next thing you say.
    private TabPage BuildVoicePage()
    {
        var saved = ManaSettingsStore.Load();
        var inv = System.Globalization.CultureInfo.InvariantCulture;
        void Save(Action<ManaSettingsStore> change)
        {
            var latest = ManaSettingsStore.Load();
            change(latest);
            latest.Save();
        }

        var parts = new List<Control>
        {
            NoteLabel("Settings_Voice_Note"),
            SectionLabel("Settings_Voice_Section_Microphone"),
            LocalizedSwitchRow("Settings_Voice_EchoCancellation", "Settings_Voice_EchoCancellation_Desc", "aec feedback speakers",
                saved.EchoCancellation ?? true, on => Save(s => s.EchoCancellation = on), EnvironmentWins("MANA_VOICE_AEC")),
            SectionLabel("Settings_Voice_Section_Listening"),
            LocalizedSwitchRow("Settings_Voice_WakeWord", "Settings_Voice_WakeWord_Desc", "wake word name hotword always on sleep",
                saved.WakeWordRequired ?? false, on => Save(s => s.WakeWordRequired = on), EnvironmentWins("MANA_WAKE_WORD")),
            LocalizedChoiceRow("Settings_Voice_WakeFilter", "Settings_Voice_WakeFilter_Desc", "wake word hotword prefilter",
                ["Common_Off", "Settings_Voice_WakeFilter_Loose", "Settings_Voice_WakeFilter_Normal"], Math.Max(0, Array.IndexOf(WakePrefilterModes, saved.WakePrefilter)),
                i => Save(s => s.WakePrefilter = i == 0 ? null : WakePrefilterModes[i]), status: EnvironmentWins("MANA_WAKE_PREFILTER")),
            LocalizedSliderRow("Settings_Voice_SpeechDetection", "Settings_Voice_SpeechDetection_Desc", "threshold vad sensitivity noise",
                0.05, 0.95, 0.05, SileroVadRunner.ResolveThreshold(null, saved.VadThreshold), SileroVadRunner.ResolveThreshold(null, null),
                "Settings_Voice_SpeechDetection_Low", "Settings_Voice_SpeechDetection_High", v => v.ToString("0.00", inv), v => Save(s => s.VadThreshold = (float)v), EnvironmentWins("MANA_VAD_THRESHOLD")),
            LocalizedSwitchRow("Settings_Voice_DictateAnywhere", "Settings_Voice_DictateAnywhere_Desc", "dictation dictate type right ctrl",
                saved.DictateAnywhere, on =>
                {
                    Save(s => s.DictateAnywhere = on);
                    DictateAnywhereChanged?.Invoke(on);
                }),
            SectionLabel("Settings_Voice_Section_Answering"),
            LocalizedSliderRow("Settings_Voice_PauseBeforeAnswering", "Settings_Voice_PauseBeforeAnswering_Desc", "silence delay timeout end of turn",
                0.3, 10, 0.1, RecordingSegmenter.ResolveSilenceBufferMs(null, saved.SilenceBufferMs) / 1000.0, RecordingSegmenter.ResolveSilenceBufferMs(null, null) / 1000.0,
                "Settings_Voice_PauseBeforeAnswering_Low", "Settings_Voice_PauseBeforeAnswering_High", v => v.ToString("0.0 s", inv), v => Save(s => s.SilenceBufferMs = (long)Math.Round(v * 1000)), EnvironmentWins("MANA_SILENCE_BUFFER_MS")),
        };
        parts.AddRange(BuildSmartTurnRows(saved, Save, inv));
        parts.AddRange(new Control[]
        {
            LocalizedChoiceRow("Settings_Voice_TalkingOverMana", "Settings_Voice_TalkingOverMana_Desc", "interrupt barge in",
                ["Settings_Voice_TalkingOverMana_TwoWords", "Settings_Voice_TalkingOverMana_StraightAway", "Settings_Voice_TalkingOverMana_Never"], (int)BargeInPolicy.Resolve(null, saved.BargeInMode),
                i => Save(s => s.BargeInMode = i == 0 ? null : BargeInModes[i]), status: EnvironmentWins("MANA_BARGE_IN_MODE")),
            BuildVoiceEngineRow(),
            BuildFishAudioKeyRow(),
            SectionLabel("Settings_Voice_Section_YourVoice"),
            LocalizedChoiceRow("Settings_Voice_OnlyYourVoice", "Settings_Voice_OnlyYourVoice_Desc", "voiceprint speaker gate only me",
                ["Settings_Voice_OnlyYourVoice_Opt0", "Settings_Voice_OnlyYourVoice_Opt1", "Settings_Voice_OnlyYourVoice_Opt2", "Settings_Voice_OnlyYourVoice_Opt3"],
                (int)SpeakerGate.ResolveMode(null, saved.VoiceprintGate),
                i => Save(s => s.VoiceprintGate = i == 0 ? null : SpeakerGate.ModeNames[i]), status: EnvironmentWins("MANA_SPEAKER_GATE")),
            BuildVoiceprintRow(),
            BuildVoiceMatchRow(saved),
            SectionLabel("Settings_Voice_Section_Vocabulary"),
        });
        parts.AddRange(BuildSpeechWordsRows());
        parts.Add(SectionLabel("Settings_Voice_Section_Troubleshooting"));
        parts.Add(BuildSpeechLogRow());
        return LocalizedPage("Settings_Group_Voice", parts.ToArray());
    }

    private SettingsRow BuildVoiceEngineRow()
    {
        string[] Labels() => [UiLocalization.Get("Common_Automatic"), "Kokoro", "Fish Audio", "GPT-SoVITS", "Qwen3-TTS", "CosyVoice3", UiLocalization.Get("Settings_Voice_VoiceEngine_Cli")];
        var box = SettingsRows.Choice(UiLocalization.Get("Settings_Voice_VoiceEngine"), Labels(), 0, voiceProviderCombo);
        var previous = box.SelectedIndex;
        box.SelectedIndexChanged += (_, _) =>
        {
            var before = previous;
            previous = box.SelectedIndex;
            if (loadingRows || before == box.SelectedIndex)
            {
                return;
            }
            _ = SaveVoiceProviderAsync(box.SelectedIndex);
            Changed($"{UiLocalization.Get("Settings_Voice_VoiceEngine")} {box.Text}", () => box.SelectedIndex = before);
        };
        var row = LocalizedRow("Settings_Voice_VoiceEngine", "Settings_Voice_VoiceEngine_Desc", "tts text to speech fish kokoro sovits", voiceStatus, box);
        onLanguageChanged.Add(() =>
        {
            box.AccessibleName = UiLocalization.Get("Settings_Voice_VoiceEngine");
            var selected = box.SelectedIndex;
            loadingRows = true;
            try
            {
                var labels = Labels();
                box.Items.Clear();
                box.Items.AddRange(labels);
                box.Width = Math.Max(150, labels.Max(o => TextRenderer.MeasureText(o, box.Font).Width) + 30);
                if (selected >= 0 && selected < box.Items.Count)
                {
                    box.SelectedIndex = selected;
                }
            }
            finally
            {
                loadingRows = false;
            }
        });
        return row;
    }

    private SettingsRow BuildFishAudioKeyRow()
    {
        const string name = "FISH_TTS_API_KEY";
        var path = ManaPaths.EnvFilePath(ManaApplicationContext.FindRootDirectory());
        var field = new SettingsField { UseSystemPasswordChar = true, AccessibleName = UiLocalization.Get("Settings_Voice_FishApiKey") };
        var status = SettingsRows.Status();
        status.Text = string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(name))
            ? UiLocalization.Get("Settings_Voice_FishKeyNone")
            : UiLocalization.Get("Settings_Voice_FishKeySet");
        field.PlaceholderText = UiLocalization.Get("Settings_Voice_FishKeyPlaceholder");
        void SaveKey()
        {
            var key = field.Text.Trim();
            if (!System.Text.RegularExpressions.Regex.IsMatch(key, @"\A[A-Za-z0-9_.~-]{20,512}\z"))
            {
                status.Text = UiLocalization.Get("Settings_Voice_FishKeyInvalid");
                return;
            }
            try
            {
                DotEnvFile.SetValue(path, name, key);
                field.Clear();
                status.Text = UiLocalization.Get("Settings_Voice_FishKeySaved");
            }
            catch (Exception error) when (error is System.IO.IOException or UnauthorizedAccessException)
            {
                status.Text = UiLocalization.Get("Settings_Voice_FishKeySaveErr");
            }
        }
        onLanguageChanged.Add(() =>
        {
            field.AccessibleName = UiLocalization.Get("Settings_Voice_FishApiKey");
            field.PlaceholderText = UiLocalization.Get("Settings_Voice_FishKeyPlaceholder");
        });
        return LocalizedRow("Settings_Voice_FishApiKey", "Settings_Voice_FishApiKey_Desc", "fish audio api secret key",
            status, SettingsRows.RoundField(field, 260), ActionButton("Common_Save", SaveKey));
    }

    // What a row says when Mana's environment sets the value instead.
    private static Label? EnvironmentWins(string name)
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(name)))
        {
            return null;
        }
        var status = SettingsRows.Status();
        status.Text = UiLocalization.Get("Settings_EnvironmentWins");
        return status;
    }

    // #965: how close to my voiceprint speech has to be (SpeakerGate), with
    // the recent match scores beside it to pick it by, re-read each second
    // while the page shows.
    private SettingsRow BuildVoiceMatchRow(ManaSettingsStore saved)
    {
        var recent = SettingsRows.Status();
        recent.Text = SpeakerScoresText();
        logRefreshTimer.Tick += (_, _) =>
        {
            if (recent.Visible)
            {
                recent.Text = SpeakerScoresText();
            }
        };
        return LocalizedSliderRow("Settings_Voice_VoiceMatch", "Settings_Voice_VoiceMatch_Desc", "speaker threshold voiceprint",
            0.10, 0.90, 0.01, SpeakerGate.ResolveThreshold(null, saved.SpeakerThreshold), SpeakerGate.ResolveThreshold(null),
            "Settings_Voice_VoiceMatch_Low", "Settings_Voice_VoiceMatch_High", v => v.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture),
            v =>
            {
                var latest = ManaSettingsStore.Load();
                latest.SpeakerThreshold = (float)v;
                latest.Save();
            }, EnvironmentWins("MANA_SPEAKER_THRESHOLD") ?? recent);
    }

    internal static string SpeakerScoresText(string? logPath = null)
    {
        var scores = VoiceDebugLog.RecentSpeakerScores(path: logPath);
        return scores.Count == 0
            ? ""
            : UiLocalization.Format("Settings_Voice_RecentScoresFormat", string.Join(", ", scores.Select(s => s.ToString("F2", System.Globalization.CultureInfo.InvariantCulture))));
    }

    // What she calls you in the chat's welcome; blank = no name.
    private SettingsRow BuildUserNameRow()
    {
        var box = new TextBox
        {
            Width = 200,
            PlaceholderText = UiLocalization.Get("Settings_General_YourName"),
            Text = ManaSettingsStore.Load().UserName ?? "",
            BackColor = DarkTheme.Panel,
            ForeColor = DarkTheme.Text,
            AccessibleName = UiLocalization.Get("Settings_General_YourName"),
        };
        box.TextChanged += (_, _) =>
        {
            var latest = ManaSettingsStore.Load();
            latest.UserName = string.IsNullOrWhiteSpace(box.Text) ? null : box.Text.Trim();
            latest.Save();
            ChatView.UserName = latest.UserName;
        };
        onLanguageChanged.Add(() =>
        {
            box.PlaceholderText = UiLocalization.Get("Settings_General_YourName");
            box.AccessibleName = UiLocalization.Get("Settings_General_YourName");
        });
        return LocalizedRow("Settings_General_YourName", "Settings_General_YourName_Desc", "name call me greeting welcome", box);
    }

    // #962: where "save that" puts a snapshot; blank = Pictures\Mana.
    private SettingsRow BuildSnapshotFolderRow()
    {
        var folder = new TextBox
        {
            Width = 200,
            PlaceholderText = UiLocalization.Get("Settings_Permissions_SnapshotPlaceholder"),
            Text = ManaSettingsStore.Load().CameraSnapshotFolder ?? "",
            BackColor = DarkTheme.Panel,
            ForeColor = DarkTheme.Text,
            AccessibleName = UiLocalization.Get("Settings_Permissions_SnapshotAccessible"),
        };
        folder.TextChanged += (_, _) =>
        {
            var latest = ManaSettingsStore.Load();
            latest.CameraSnapshotFolder = string.IsNullOrWhiteSpace(folder.Text) ? null : folder.Text.Trim();
            latest.Save();
        };
        var browse = ActionButton("Common_BrowseEllipsis", () =>
        {
            using var dialog = new FolderBrowserDialog { Description = UiLocalization.Get("Settings_Permissions_SnapshotBrowseDesc"), UseDescriptionForTitle = true };
            if (dialog.ShowDialog() == DialogResult.OK)
            {
                folder.Text = dialog.SelectedPath;
            }
        });
        onLanguageChanged.Add(() =>
        {
            folder.PlaceholderText = UiLocalization.Get("Settings_Permissions_SnapshotPlaceholder");
            folder.AccessibleName = UiLocalization.Get("Settings_Permissions_SnapshotAccessible");
        });
        folder.Dock = DockStyle.Fill;
        return LocalizedRow("Settings_Permissions_SnapshotFolder", "Settings_Permissions_SnapshotFolder_Desc", "camera folder save pictures", SettingsRows.RoundField(folder, 220), browse);
    }

    // #682: what the wake-word filter and voice match decided, for fixing problems.
    private SettingsRow BuildSpeechLogRow()
    {
        var status = SettingsRows.Status();
        var open = ActionButton("Common_Open", () =>
        {
            if (!File.Exists(VoiceDebugLog.DefaultPath))
            {
                status.Text = UiLocalization.Get("Settings_Voice_SpeechLogEmpty");
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo(VoiceDebugLog.DefaultPath) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                status.Text = UiLocalization.Format("Settings_Voice_SpeechLogOpenErrFormat", ex.Message);
            }
        });
        return LocalizedRow("Settings_Voice_SpeechLog", "Settings_Voice_SpeechLog_Desc", "debug log speech", status, open);
    }

    // #909: Smart Turn semantic end-of-turn toggle, certainty threshold slider,
    // and on-disk model availability status.
    private Control[] BuildSmartTurnRows(ManaSettingsStore saved, Action<Action<ManaSettingsStore>> save, System.Globalization.CultureInfo inv)
    {
        var envOverrides = !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("MANA_SMART_TURN"));
        var turnModelPath = Path.Combine(ManaApplicationContext.FindRootDirectory(), "windows-native-launcher", "assets", "turn", SmartTurnRunner.ModelFileName);
        var modelPresent = File.Exists(turnModelPath);

        var modelStatus = SettingsRows.Status();
        string ModelStatusText() => UiLocalization.Get(modelPresent ? "Settings_Voice_SmartTurn_ModelReady" : "Settings_Voice_SmartTurn_ModelMissing");
        modelStatus.Text = ModelStatusText();
        onLanguageChanged.Add(() => modelStatus.Text = ModelStatusText());

        var envStatus = EnvironmentWins("MANA_SMART_TURN");
        var toggleStatus = envStatus is null
            ? (Control)modelStatus
            : SettingsRows.Line(modelStatus, envStatus);

        var toggle = new SettingsSwitch
        {
            AccessibleName = UiLocalization.Get("Settings_Voice_SmartTurn"),
            Enabled = !envOverrides,
        };
        var slider = new SettingsSlider
        {
            AccessibleName = UiLocalization.Get("Settings_Voice_SmartTurnCertainty"),
        };
        var reset = ActionButton("Common_Default", () => { });

        void SyncEnabled(bool enabled)
        {
            var active = !envOverrides && enabled;
            slider.Enabled = active;
            reset.Enabled = active;
        }

        var toggleRow = LocalizedSwitchRow(
            "Settings_Voice_SmartTurn",
            "Settings_Voice_SmartTurn_Desc",
            "smart turn semantic end of turn pause intonation",
            saved.SmartTurnEnabled ?? true,
            on =>
            {
                save(s => s.SmartTurnEnabled = on);
                SyncEnabled(on);
            },
            toggleStatus,
            toggle);

        var thresholdValue = SmartTurnRunner.ResolveThreshold(null, true, saved.SmartTurnThreshold) ?? SmartTurnRunner.DefaultThreshold;
        var certaintyRow = LocalizedSliderRow(
            "Settings_Voice_SmartTurnCertainty",
            "Settings_Voice_SmartTurnCertainty_Desc",
            "smart turn certainty threshold confidence pause",
            0.2,
            0.8,
            0.05,
            thresholdValue,
            SmartTurnRunner.DefaultThreshold,
            "Settings_Voice_SmartTurnCertainty_Low",
            "Settings_Voice_SmartTurnCertainty_High",
            v => v.ToString("0.00", inv),
            v => save(s => s.SmartTurnThreshold = Math.Round(v, 2)),
            EnvironmentWins("MANA_SMART_TURN"),
            slider,
            reset);

        SyncEnabled(toggle.Checked);
        return [toggleRow, certaintyRow];
    }

    private SettingsRow LocalizedSliderRow(string nameKey, string descKey, string keywords, double min, double max, double step, double value, double fallback,
        string lowKey, string highKey, Func<double, string> format, Action<double> save, Control? status = null, SettingsSlider? sliderControl = null, Button? resetButton = null)
    {
        var slider = sliderControl ?? new SettingsSlider();
        var row = SliderRow(UiLocalization.Get(nameKey), UiLocalization.Get(descKey), keywords, min, max, step, value, fallback,
            UiLocalization.Get(lowKey), UiLocalization.Get(highKey), format, save, status, slider, resetButton);
        onLanguageChanged.Add(() =>
        {
            var name = UiLocalization.Get(nameKey);
            slider.AccessibleName = name;
            row.UpdateLocalization(name, UiLocalization.Get(descKey), keywords);
        });
        return row;
    }

    // A row with a slider: plain words at each end, the value in real units,
    // and Default. Saves as it moves; one drag or key press is one Undo.
    internal SettingsRow SliderRow(string name, string explanation, string keywords, double min, double max, double step, double value, double fallback,
        string low, string high, Func<double, string> format, Action<double> save, Control? status = null, SettingsSlider? sliderControl = null, Button? resetButton = null)
    {
        int Ticks(double v) => (int)Math.Round((Math.Clamp(v, min, max) - min) / step);
        double ValueAt(int ticks) => Math.Round(min + (ticks * step), 6);
        var slider = sliderControl ?? new SettingsSlider();
        slider.Maximum = Ticks(max);
        slider.Value = Ticks(value);
        slider.LargeChange = Math.Max(1, Ticks(max) / 10);
        slider.AccessibleName = name;
        Label Words(string text, Color color) => new() { Text = text, AutoSize = true, ForeColor = color, BackColor = Color.Transparent, Anchor = AnchorStyles.Left, UseMnemonic = false };
        var shown = Words(format(ValueAt(slider.Value)), DarkTheme.Text);
        shown.MinimumSize = new Size(44, 0);
        var committed = slider.Value;
        slider.ValueChanged += (_, _) =>
        {
            shown.Text = format(ValueAt(slider.Value));
            save(ValueAt(slider.Value));
        };
        void Commit()
        {
            if (slider.Value == committed)
            {
                return;
            }
            var before = committed;
            committed = slider.Value;
            Changed($"{name} {shown.Text}", () =>
            {
                slider.Value = before;
                committed = before;
            });
        }
        slider.MouseUp += (_, _) => Commit();
        slider.KeyUp += (_, _) => Commit();
        var reset = resetButton ?? ActionButton("Common_Default", () => { });
        reset.Click += (_, _) =>
        {
            slider.Value = Ticks(fallback);
            Commit();
        };
        var controls = new List<Control>();
        if (status is not null)
        {
            controls.Add(status);
        }
        controls.AddRange(new Control[] { Words(low, DarkTheme.Muted), slider, Words(high, DarkTheme.Muted), shown, reset });
        return new SettingsRow(name, explanation, keywords, controls.ToArray());
    }


    // #1426: changes save as they're made. The bar under the page says what
    // was saved and offers Undo until the next change; Ctrl+Z steps back
    // through every change since Settings opened.
    private readonly List<(string What, Action Undo)> changes = new();
    private bool undoing;
    private readonly Panel undoBar = new() { Dock = DockStyle.Bottom, Height = 30, Visible = false, Padding = new Padding(14, 0, 14, 0) };
    private readonly Label undoText = new() { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true, UseMnemonic = false };
    private readonly LinkLabel undoLink = new() { Text = UiLocalization.Get("Settings_Undo"), Dock = DockStyle.Right, AutoSize = true, TextAlign = ContentAlignment.MiddleRight, Padding = new Padding(0, 7, 6, 0) };
    private readonly Label undoHint = new() { Text = UiLocalization.Get("Settings_UndoHint"), Dock = DockStyle.Right, AutoSize = true, Padding = new Padding(0, 8, 0, 0) };

    internal Label UndoText => undoText; // tests

    private Control BuildUndoBar()
    {
        undoBar.BackColor = DarkTheme.Panel;
        undoText.ForeColor = DarkTheme.Text;
        undoHint.ForeColor = DarkTheme.Muted;
        undoLink.LinkColor = undoLink.ActiveLinkColor = DarkTheme.Accent;
        undoLink.LinkBehavior = LinkBehavior.HoverUnderline;
        undoLink.AccessibleName = UiLocalization.Get("Settings_UndoAccessible");
        undoLink.LinkClicked += (_, _) => Undo();
        undoBar.Paint += (_, e) =>
        {
            using var line = new Pen(DarkTheme.Border);
            e.Graphics.DrawLine(line, 0, 0, undoBar.Width, 0);
        };
        undoBar.Controls.Add(undoText);
        undoBar.Controls.Add(undoLink);
        undoBar.Controls.Add(undoHint);
        return undoBar;
    }

    internal void Changed(string what, Action undo)
    {
        if (undoing)
        {
            return;
        }
        changes.Add((what, undo));
        ShowUndo(UiLocalization.Format("Settings_SavedPrefixFormat", what));
    }

    internal void Undo()
    {
        if (changes.Count == 0)
        {
            return;
        }
        var (what, undo) = changes[^1];
        changes.RemoveAt(changes.Count - 1);
        undoing = true;
        try
        {
            undo();
        }
        finally
        {
            undoing = false;
        }
        ShowUndo(changes.Count > 0
            ? UiLocalization.Format("Settings_UndoneFormat", what)
            : UiLocalization.Format("Settings_UndoneLastFormat", what));
    }

    private void ShowUndo(string text)
    {
        undoText.Text = text;
        undoLink.Visible = undoHint.Visible = changes.Count > 0;
        undoBar.Visible = true;
    }

    // Ctrl+Z anywhere in Settings but a text box, which keeps its own undo
    // (and the hotkey boxes, where it's a combination to bind).
    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Control | Keys.Z) && ActiveControl is not TextBoxBase && changes.Count > 0)
        {
            Undo();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    // #1426: a page of buttons that open a window -- what the tray's Tools
    // used to hold, each beside the settings it belongs with.
    private static TabPage ButtonsPage(string title, string hint, params (string Text, Action Click)[] buttons)
    {
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, AutoSize = true, Padding = new Padding(12) };
        layout.Controls.Add(new Label { Text = hint, AutoSize = true, MaximumSize = new Size(460, 0), ForeColor = DarkTheme.Muted, Margin = new Padding(3, 0, 3, 8) });
        var row = new FlowLayoutPanel { AutoSize = true, BackColor = DarkTheme.Background };
        foreach (var (text, click) in buttons)
        {
            var button = new Button { Text = text, AutoSize = true, UseMnemonic = false };
            DarkTheme.ApplyButton(button);
            button.Click += (_, _) => click();
            row.Controls.Add(button);
        }
        layout.Controls.Add(row);
        return new TabPage(title) { Controls = { layout } };
    }

    // Saved at once, straight to the Run key (StartWithWindows).
    internal static SettingsRow BuildStartWithWindowsRow(string runKeyPath = StartWithWindows.RunKeyPath, Action<string, Action>? changed = null)
    {
        var name = UiLocalization.Get("Settings_General_StartWithWindows");
        var flip = new SettingsSwitch { Checked = StartWithWindows.IsOn(runKeyPath), AccessibleName = name };
        var status = SettingsRows.Status();
        flip.CheckedChanged += (_, _) =>
        {
            try
            {
                StartWithWindows.Set(flip.Checked, StartWithWindows.LauncherExe, runKeyPath);
                status.Text = "";
                var currentName = UiLocalization.Get("Settings_General_StartWithWindows");
                changed?.Invoke(UiLocalization.Format(flip.Checked ? "Settings_SwitchOnFormat" : "Settings_SwitchOffFormat", currentName), () => flip.Checked = !flip.Checked);
            }
            catch (Exception ex) when (ex is UnauthorizedAccessException or System.Security.SecurityException or IOException)
            {
                status.Text = UiLocalization.Format("Settings_General_StartWithWindows_ErrFormat", ex.Message);
            }
        };
        return new SettingsRow(name, UiLocalization.Get("Settings_General_StartWithWindows_Desc"), "login boot startup sign in", status, flip);
    }



    private static void StyleSearchBox(TextBox box)
    {
        box.BorderStyle = BorderStyle.FixedSingle;
        box.BackColor = DarkTheme.Panel2;
        box.ForeColor = DarkTheme.Text;
    }

    // #688: case-insensitive match of the search text in any field; blank matches all.
    internal static bool MatchesSearch(string query, params string?[] fields) =>
        string.IsNullOrWhiteSpace(query) || fields.Any(f => f?.Contains(query.Trim(), StringComparison.OrdinalIgnoreCase) == true);

    private void OpenPluginGuide() => OpenRepoDoc("plugins", "README.md");

    // #1127: a Mana doc (a path under the repo), drawn by Folio in the chat
    // window's tool panel -- or its own window when nothing set OpenDoc.
    public Action<string>? OpenDoc { get; set; }

    private void OpenRepoDoc(params string[] parts)
    {
        var root = ManaApplicationContext.FindRootDirectory();
        var doc = Path.Combine([root, .. parts]);
        if (OpenDoc is { } open)
        {
            open(doc);
        }
        else
        {
            DocsPanel.OpenWindow(root, doc);
        }
    }


    private async Task RefreshPluginsAsync()
    {
        try
        {
            plugins = await backendClient.GetPluginsAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load plugins. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(pluginsList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        ShowPlugins();
    }

    // #1426 stage 2: Connections as one page of rows -- the email and
    // calendar she reads, the phones paired with her, the accounts that reach
    // her, her plugins and add-ons, and the MCP servers she uses.
    internal RowList PluginsList => pluginsList; // tests
    internal RowList DevicesList => mobileDevicesList; // tests
    private readonly Label pairingLabel = SettingsRows.Status();
    private readonly Label satelliteStatusLabel = SettingsRows.Status();
    private Button? satelliteTestButton;
    private Button? satelliteClaimButton;
    private Button? satelliteDisconnectButton;

    // The plugins she counts as add-ons: installed by you, so they ask
    // first, the first time they're switched on.
    private const string AddOnCategory = "User Installed";

    private TabPage BuildConnectionsPage()
    {
        pluginsList.ActionsFor = value => value is ManaPlugin plugin
            ? [new(plugin.Enabled ? "" : "", plugin.Enabled ? "Turn off" : "Turn on", () => SetPluginAsync(plugin, !plugin.Enabled))]
            : [];
        pluginsList.ItemActivate += async (_, _) =>
        {
            if (pluginsList.SelectedItems.Count > 0 && pluginsList.SelectedItems[0].Tag is ManaPlugin plugin)
            {
                await SetPluginAsync(plugin, !plugin.Enabled);
            }
        };
        StyleSearchBox(pluginsSearch);
        pluginsSearch.Dock = DockStyle.Fill;
        pluginsSearch.PlaceholderText = "Search plugins";
        pluginsSearch.TextChanged += (_, _) => ShowPlugins();

        mobileDevicesList.ActionsFor = value => value is ManaMobileDevice { Revoked: false } device
            ? [new("", "New token", () => RotateDeviceTokenAsync(device)), new("", "Revoke", () => RevokeDeviceAsync(device))]
            : [];
        accountsList.ActionsFor = value => value is ManaAccount account ? [new("", UiLocalization.Get("Settings_Connections_Revoke"), () => DeleteAccountAsync(account))] : [];
        mcpServersList.ActionsFor = value => value is ManaMcpServer server ? [new("", UiLocalization.Get("Common_Remove"), () => DeleteMcpServerAsync(server))] : [];
        pairingLabel.MaximumSize = new Size(300, 0);
        pluginsSearch.PlaceholderText = UiLocalization.Get("Settings_Connections_SearchPlugins");
        pluginsSearch.AccessibleName = pluginsSearch.PlaceholderText;
        onLanguageChanged.Add(() =>
        {
            pluginsSearch.PlaceholderText = UiLocalization.Get("Settings_Connections_SearchPlugins");
            pluginsSearch.AccessibleName = pluginsSearch.PlaceholderText;
            ShowPlugins();
        });

        var pairButton = ActionButton("Settings_Connections_PairPhone", () => _ = GeneratePairingCodeAsync());
        satelliteStatusLabel.MaximumSize = new Size(380, 0);
        var pairSatelliteButton = ActionButton("Settings_Connections_Satellite_Pair", () => _ = PairSatelliteAsync());
        satelliteTestButton = ActionButton("Settings_Connections_Satellite_Test", () => _ = TestSatelliteConnectionAsync());
        satelliteClaimButton = ActionButton("Settings_Connections_Satellite_ClaimVoice", () => _ = ClaimSatelliteVoiceAsync());
        satelliteDisconnectButton = ActionButton("Settings_Connections_Satellite_Disconnect", DisconnectSatellite);
        RefreshSatelliteStatus();
        onLanguageChanged.Add(RefreshSatelliteStatus);
        return LocalizedPage("Settings_Group_Connections",
            SectionLabel("Settings_Connections_Section_CalendarEmail"),
            BuildAccountRow("Settings_Connections_Email", "Settings_Connections_Email_Desc", "imap mail email inbox", "email",
                [("Settings_Connections_Field_Server", mailHostBox), ("Settings_Connections_Field_Port", mailPortBox), ("Settings_Connections_Field_Username", mailUserBox), ("Settings_Connections_Field_AppPassword", mailPasswordBox), ("Settings_Connections_Field_Mailbox", mailMailboxBox)],
                mailStatusLabel,
                () => new { kind = "email", host = mailHostBox.Text.Trim(), port = mailPortBox.Text.Trim(), user = mailUserBox.Text.Trim(), password = mailPasswordBox.Text, mailbox = mailMailboxBox.Text.Trim() }),
            BuildAccountRow("Settings_Connections_Calendar", "Settings_Connections_Calendar_Desc", "ical caldav calendar google outlook", "calendar",
                [("Settings_Connections_Field_Address", calendarUrlBox), ("Settings_Connections_Field_Username", calendarUserBox), ("Settings_Connections_Field_AppPassword", calendarPasswordBox)],
                calendarStatusLabel,
                () => new { kind = "calendar", url = calendarUrlBox.Text.Trim(), user = calendarUserBox.Text.Trim(), password = calendarPasswordBox.Text }),
            LocalizedRow("Settings_Connections_SetupSteps", "Settings_Connections_SetupSteps_Desc", "help guide gmail outlook",
                ActionButton("Common_Open", () => OpenRepoDoc("docs", "mail_calendar_setup.md"))), // #1127
            SectionLabel("Settings_Connections_Section_DevicesAccounts"),
            LocalizedRowBelow("Settings_Connections_Phones", "Settings_Connections_Phones_Desc", "mobile phone device pair token satellite",
                SettingsRows.RoundPanel(mobileDevicesList), SettingsRows.Line(pairButton, pairingLabel)),
            LocalizedRowBelow("Settings_Connections_Satellite", "Settings_Connections_Satellite_Desc", "satellite remote laptop tailscale cloudflare tunnel pair voice",
                satelliteStatusLabel,
                SettingsRows.Line(pairSatelliteButton, satelliteTestButton, satelliteClaimButton, satelliteDisconnectButton)),
            LocalizedRowBelow("Settings_Connections_Accounts", "Settings_Connections_Accounts_Desc", "accounts api keys users",
                SettingsRows.RoundPanel(accountsList), SettingsRows.Line(ActionButton("Settings_Connections_CreateEllipsis", () => _ = CreateAccountAsync()))),
            SectionLabel("Settings_Connections_Section_Plugins"),
            LocalizedRowBelow("Settings_Connections_PluginsAddons", "Settings_Connections_PluginsAddons_Desc", "plugins addon add-on extension enable disable install",
                SettingsRows.Line(
                    SettingsRows.RoundField(pluginsSearch, 220),
                    ActionButton("Settings_Connections_InstallEllipsis", () => _ = InstallPluginAsync()),
                    ActionButton("Settings_Connections_HowToAdd", OpenPluginGuide)),
                SettingsRows.RoundPanel(pluginsList)),
            SectionLabel("Settings_Connections_Section_Mcp"),
            LocalizedRowBelow("Settings_Connections_McpServers", "Settings_Connections_McpServers_Desc", "mcp servers tools clients",
                SettingsRows.RoundPanel(mcpServersList), SettingsRows.Line(ActionButton("Settings_Connections_RegisterEllipsis", () => _ = RegisterMcpServerAsync()))));
    }

    // Email or calendar: what's set up on the row's own line, the fields
    // behind "Change", and Save and test.
    private SettingsRow BuildAccountRow(string nameKey, string descKey, string keywords, string kind, (string LabelKey, TextBox Box)[] fields, Label status, Func<object> change)
    {
        var grid = new TableLayoutPanel { ColumnCount = 2, AutoSize = true, BackColor = Color.Transparent, Margin = new Padding(0, 4, 0, 0), Visible = false };
        var fieldLabels = new List<(string LabelKey, Label Label, TextBox Box)>();
        foreach (var (labelKey, box) in fields)
        {
            var labelText = UiLocalization.Get(labelKey);
            box.AccessibleName = labelText;
            var label = new Label { Text = labelText, AutoSize = true, ForeColor = DarkTheme.Muted, BackColor = Color.Transparent, Anchor = AnchorStyles.Left, Margin = new Padding(0, 6, 12, 3) };
            fieldLabels.Add((labelKey, label, box));
            grid.Controls.Add(label);
            grid.Controls.Add(box);
        }
        var save = ActionButton("Settings_Connections_SaveAndTest", () => _ = SaveMailCalendarAsync(kind, change(), status, test: true));
        SettingsRows.MakePrimary(save);
        grid.Controls.Add(new Label { AutoSize = true, BackColor = Color.Transparent });
        grid.Controls.Add(SettingsRows.Line(save, ActionButton("Common_Remove", () => _ = SaveMailCalendarAsync(kind, new { kind, clear = true }, status, test: false))));
        var toggle = SettingsRows.Action(UiLocalization.Get("Common_Change"), () => { });
        toggle.Click += (_, _) =>
        {
            grid.Visible = !grid.Visible;
            toggle.Text = UiLocalization.Get(grid.Visible ? "Common_Done" : "Common_Change");
        };
        onLanguageChanged.Add(() =>
        {
            foreach (var (labelKey, label, box) in fieldLabels)
            {
                var labelText = UiLocalization.Get(labelKey);
                label.Text = labelText;
                box.AccessibleName = labelText;
            }
            toggle.Text = UiLocalization.Get(grid.Visible ? "Common_Done" : "Common_Change");
        });
        status.ForeColor = DarkTheme.Muted;
        status.BackColor = Color.Transparent;
        status.MaximumSize = new Size(320, 0);
        status.Margin = new Padding(0, 7, 10, 0);
        return LocalizedRowBelow(nameKey, descKey, keywords, SettingsRows.Line(status, toggle), grid);
    }

    // #688: plugins grouped by their category, an add-on marked as one.
    private void ShowPlugins()
    {
        var shown = plugins.Where(p => MatchesSearch(pluginsSearch.Text, p.Name, p.Description, p.Key)).ToList();
        var groups = shown.Select(p => p.Category).Distinct().Select(c => (c, c)).ToList();
        var onText = UiLocalization.Get("Common_On");
        var offText = UiLocalization.Get("Common_Off");
        var addonTag = UiLocalization.Get("Settings_Connections_AddonTag");
        pluginsList.ShowEntries(
            shown.Select(p => new RowList.Entry(p, p.Name, p.Description ?? "", p.Enabled ? onText : offText,
                Tag: p.Category == AddOnCategory ? addonTag : null, Group: p.Category)),
            groups, UiLocalization.Get(pluginsSearch.Text.Trim().Length > 0 ? "Common_NothingMatches" : "Settings_Connections_NoPlugins"));
    }

    // An add-on asks the first time it's switched on: it runs code you installed.
    internal async Task SetPluginAsync(ManaPlugin plugin, bool enabled)
    {
        if (enabled && plugin.Category == AddOnCategory && !(ManaSettingsStore.Load().AddOnsAllowed ?? []).Contains(plugin.Key))
        {
            if (MessageBox.Show(FindForm(), UiLocalization.Format("Settings_Connections_AddonConfirmFormat", plugin.Name), UiLocalization.Get("Settings_Connections_AddonConfirmTitle"), MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                return;
            }
            var settings = ManaSettingsStore.Load();
            settings.AddOnsAllowed = [.. settings.AddOnsAllowed ?? [], plugin.Key];
            settings.Save();
        }
        try
        {
            await backendClient.SetPluginEnabledAsync(plugin.Key, enabled);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to toggle plugin '{plugin.Key}'. {ex.Message}");
            return;
        }
        await RefreshPluginsAsync();
    }

    // #561: install a plugin by GitHub URL or local folder / .zip path.
    internal async Task<ManaPluginInstallResult> InstallPluginFromSourceAsync(string sourceType, string urlOrPath)
    {
        var result = await backendClient.InstallPluginAsync(sourceType, urlOrPath);
        await RefreshPluginsAsync();
        return result;
    }

    private async Task InstallPluginAsync()
    {
        using var dialog = new InstallPluginDialog();
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        ManaPluginInstallResult result;
        try
        {
            result = await InstallPluginFromSourceAsync(dialog.SourceType, dialog.UrlOrPath);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to install plugin: {ex.Message}", "Install Plugin", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        if (!IsDisposed)
        {
            var name = string.IsNullOrWhiteSpace(result.Name) ? dialog.UrlOrPath : result.Name;
            var versionSuffix = string.IsNullOrWhiteSpace(result.Version) ? "" : $" (v{result.Version})";
            MessageBox.Show(
                this,
                $"Installed {name}{versionSuffix}. Switch it on under User Installed when you are ready to run it.",
                "Install Plugin",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information);
        }
    }


    private async Task TogglePinSelectedFactAsync()
    {
        // The "Failed to load" row has no fact behind it.
        if (factsList.SelectedItems.Count == 0 || factsList.SelectedItems[0].Tag is not ManaMemoryFact fact)
        {
            return;
        }
        try
        {
            await backendClient.SetMemoryFactPinnedAsync(fact.Key, !fact.Pinned);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to pin fact '{fact.Key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    // #1331: type a fact in yourself; a reminder also gets a "when" part.
    private async Task AddFactAsync()
    {
        using var keyDialog = new TextPromptDialog("Add fact", "Name (a short key, e.g. favorite-color):", "");
        if (keyDialog.ShowDialog(this) != DialogResult.OK || keyDialog.Value.Trim() == "")
        {
            return;
        }
        using var textDialog = new TextPromptDialog("Add fact", "Fact:", "");
        if (textDialog.ShowDialog(this) != DialogResult.OK || textDialog.Value.Trim() == "")
        {
            return;
        }
        using var whenDialog = new TextPromptDialog("Add fact", "Optional -- only bring it up when this comes up:", "");
        if (whenDialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        try
        {
            await backendClient.CreateMemoryFactAsync(keyDialog.Value.Trim(), textDialog.Value.Trim(), whenDialog.Value.Trim());
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to add fact '{keyDialog.Value.Trim()}'. {ex.Message}");
            if (!IsDisposed)
            {
                MessageBox.Show(this, $"Couldn't add that fact (is the name already used?): {ex.Message}", "Add Fact", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    // #1331: asks once, then really removes the fact (Archive keeps it).
    private async Task DeleteSelectedFactAsync()
    {
        if (factsList.SelectedItems.Count == 0 || factsList.SelectedItems[0].Tag is not ManaMemoryFact fact)
        {
            return;
        }
        var confirmed = MessageBox.Show(
            this,
            $"Delete the fact \"{fact.Key}\"? This removes it completely and cannot be undone. (Archive keeps it instead.)",
            "Delete Fact",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }
        try
        {
            await backendClient.DeleteMemoryFactAsync(fact.Key);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to delete fact '{fact.Key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    private async Task EditSelectedFactAsync()
    {
        if (factsList.SelectedItems.Count == 0 || factsList.SelectedItems[0].Tag is not ManaMemoryFact fact)
        {
            return;
        }
        string? trigger = null;
        if (fact.Trigger != "")
        {
            using var whenDialog = new TextPromptDialog("Edit reminder", "When this comes up:", fact.Trigger);
            if (whenDialog.ShowDialog(this) != DialogResult.OK || whenDialog.Value.Trim() == "")
            {
                return;
            }
            trigger = whenDialog.Value.Trim();
        }
        using var textDialog = new TextPromptDialog("Edit fact", fact.Trigger == "" ? "Fact:" : "Mention:", fact.Text);
        if (textDialog.ShowDialog(this) != DialogResult.OK || textDialog.Value.Trim() == "")
        {
            return;
        }
        try
        {
            await backendClient.UpdateMemoryFactAsync(fact.Key, textDialog.Value.Trim(), trigger);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to edit fact '{fact.Key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    private async Task TogglePauseSelectedFactAsync()
    {
        if (factsList.SelectedItems.Count == 0 || factsList.SelectedItems[0].Tag is not ManaMemoryFact fact || fact.Trigger == "")
        {
            return;
        }
        try
        {
            await backendClient.SetMemoryFactPausedAsync(fact.Key, !fact.Paused);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to pause reminder '{fact.Key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    private async Task ConfirmSelectedFactAsync()
    {
        if (factsList.SelectedItems.Count == 0 || factsList.SelectedItems[0].Tag is not ManaMemoryFact fact)
        {
            return;
        }
        try
        {
            await backendClient.ConfirmMemoryFactAsync(fact.Key);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to confirm fact '{fact.Key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    private async Task ArchiveSelectedFactAsync()
    {
        if (factsList.SelectedItems.Count == 0 || factsList.SelectedItems[0].Tag is not ManaMemoryFact fact)
        {
            return;
        }
        var key = fact.Key;
        try
        {
            await backendClient.ArchiveMemoryFactAsync(key);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to archive fact '{key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMemoryFactsAsync();
        }
    }

    private async Task RefreshVaultStatusAsync()
    {
        try
        {
            ShowVaultStatus(await backendClient.GetMemoryVaultStatusAsync());
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load the vault status. {ex.Message}");
            if (!IsDisposed)
            {
                vaultStatusLabel.Text = UiLocalization.Get("Settings_Memory_Vault_CheckFailed");
                vaultDot.Color = DarkTheme.Muted;
            }
        }
    }

    private void ShowVaultStatus(ManaVaultStatus status)
    {
        if (IsDisposed)
        {
            return;
        }
        vault = status;
        vaultStatusLabel.Text = VaultLine(status, DateTimeOffset.Now);
        // The full story (the folder, notes skipped and why) on hover.
        railTips.SetToolTip(vaultStatusLabel, DescribeVault(status, DateTimeOffset.Now));
        vaultDot.Color = status.VaultDir is null ? DarkTheme.Muted : status.Error is not null ? Color.IndianRed : DarkTheme.Green;
        vaultSyncButton.Enabled = openVaultLink.Enabled = status.VaultDir is not null;
    }

    // #935: the Memory Facts tab's vault line, in Doctor's terms.
    private readonly ToolTip railTips = new();

    internal static string DescribeVault(ManaVaultStatus status, DateTimeOffset now)
    {
        if (status.VaultDir is null)
        {
            return "Obsidian vault sync is off. Set MANA_VAULT_DIR in node-bot/.env to turn it on.";
        }
        var mode = status.Mode switch
        {
            "watching" => "watching for changes",
            "polling" => "file watcher down, checking every 60 s",
            _ => "not running",
        };
        var last = status.LastSyncAt is { } at ? $"last sync {Math.Max(0, (int)(now - at).TotalSeconds)} s ago" : "not synced yet";
        var text = $"Vault: {status.VaultDir} -- {mode}, {status.Notes} notes, {last}.";
        if (status.Error is not null)
        {
            text += $"\nError: {status.Error}";
        }
        if (status.Skipped.Count > 0)
        {
            text += $"\nSkipped {status.Skipped.Count}: " + string.Join("; ", status.Skipped.Select(s => $"{s.File} ({s.Reason})"));
        }
        return text;
    }

    internal async Task RefreshMemoryFactsAsync()
    {
        await RefreshVaultStatusAsync();
        try
        {
            facts = await backendClient.GetMemoryFactsAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load memory facts. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(factsList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        ShowFacts();
    }

    private void ShowFacts()
    {
        foreach (var chip in factChips)
        {
            var (state, labelKey) = ((string, string))chip.Tag!;
            chip.Text = $"{UiLocalization.Get(labelKey)} {facts.Count(f => FactState(f) == state)}";
        }
        var keep = SelectedFact?.Key;
        var now = DateTimeOffset.Now;
        var pausedSuffix = UiLocalization.Get("Settings_Memory_PausedSuffix");
        var shown = facts
            .Where(f => FactState(f) == factFilter && MatchesSearch(factsSearch.Text, f.Key, f.Text, f.Trigger))
            .Select(f => new RowList.Entry(f, f.Key, f.Text + (f.Paused ? pausedSuffix : ""), UpdatedText(f.UpdatedAt, now),
                Tag: f.Trigger == "" ? null : f.Trigger.Length > 24 ? f.Trigger[..23] + "…" : f.Trigger,
                Pinned: f.Pinned, Group: f.Category));
        factsList.ShowEntries(shown, FactCategories, UiLocalization.Get(factsSearch.Text.Trim().Length > 0 ? "Common_NothingMatches" : "Common_NothingHere"), v => ((ManaMemoryFact)v).Key == keep);
    }


    private async Task ImportSkillFolderAsync()
    {
        using var dialog = new FolderBrowserDialog { Description = "Pick a skill folder (one with a SKILL.md in it)", UseDescriptionForTitle = true };
        if (dialog.ShowDialog(this) == DialogResult.OK)
        {
            await SubmitSkillImportAsync(dialog.SelectedPath);
        }
    }

    private async Task ImportSkillZipAsync()
    {
        using var dialog = new OpenFileDialog { Title = "Pick a zipped skill (a SKILL.md folder)", Filter = "Zip files (*.zip)|*.zip" };
        if (dialog.ShowDialog(this) == DialogResult.OK)
        {
            await SubmitSkillImportAsync(dialog.FileName);
        }
    }

    private async Task ImportSkillLinkAsync()
    {
        using var dialog = new TextPromptDialog("Import Skill", "Link (github.com or clawhub.ai):", "");
        if (dialog.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dialog.Value))
        {
            await SubmitSkillImportAsync(dialog.Value.Trim());
        }
    }

    private async Task SubmitSkillImportAsync(string path)
    {
        string? error;
        try
        {
            error = await backendClient.ImportSkillAsync(path);
        }
        catch (Exception ex)
        {
            error = ex.Message;
        }
        if (IsDisposed)
        {
            return;
        }
        if (error is null)
        {
            MessageBox.Show(this, "Import submitted -- review and approve it in Waiting for you, in the chat window. Nothing in it runs.", "Import Skill", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        else
        {
            MessageBox.Show(this, $"Couldn't import that skill: {error}", "Import Skill", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private async Task CreateSkillAsync()
    {
        using var dialog = new SkillEditorDialog("New Skill", isNew: true);
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        // #688: a skill you typed in yourself that neither the content scan
        // nor Guardian flagged is approved straight away; a flagged one
        // waits in Approvals.
        string? note = null;
        try
        {
            var result = await backendClient.CreateSkillAsync(dialog.SkillName, dialog.Description, dialog.Body, dialog.Category);
            if (!result.Created && result.PendingId is { } id && result.Flags.Count == 0)
            {
                try
                {
                    await backendClient.DecideApprovalAsync(id, "allow-once");
                }
                catch (Exception ex)
                {
                    note = $"Skill submitted, but approving it failed ({ex.Message}) -- approve it in Waiting for you, in the chat window.";
                }
            }
            else if (!result.Created)
            {
                note = result.Flags.Count > 0
                    ? $"Flagged: {string.Join(", ", result.Flags)}. Review and approve it in Waiting for you, in the chat window."
                    : "Skill submitted -- approve it in Waiting for you, in the chat window.";
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to create skill: {ex.Message}", "New Skill", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        if (note is not null)
        {
            MessageBox.Show(this, note, "New Skill", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        await RefreshSkillsAsync();
    }

    private async Task EditSelectedSkillAsync()
    {
        if (skillsList.SelectedItems.Count == 0)
        {
            return;
        }
        var name = (string)skillsList.SelectedItems[0].Tag!;

        ManaSkillDetail detail;
        try
        {
            detail = await backendClient.GetSkillDetailAsync(name);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to load skill: {ex.Message}", "Edit Skill", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        using var dialog = new SkillEditorDialog("Edit Skill", isNew: false, detail.Name, detail.Description, detail.Body, detail.Category);
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        try
        {
            await backendClient.UpdateSkillAsync(name, dialog.Description, dialog.Body, dialog.Category);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to update skill: {ex.Message}", "Edit Skill", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            await RefreshSkillsAsync();
        }
    }

    private async Task DeleteSelectedSkillAsync()
    {
        if (skillsList.SelectedItems.Count == 0)
        {
            return;
        }
        var name = (string)skillsList.SelectedItems[0].Tag!;
        var confirmed = MessageBox.Show(
            this,
            $"Delete skill \"{name}\"? This cannot be undone.",
            "Delete Skill",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }

        try
        {
            await backendClient.DeleteSkillAsync(name);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to delete skill '{name}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshSkillsAsync();
        }
    }

    private async Task RefreshSkillsAsync()
    {
        System.Collections.Generic.IReadOnlyList<ManaSkill> skills;
        try
        {
            skills = await backendClient.GetSkillsAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load skills. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(skillsList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        try
        {
            var mode = Array.IndexOf(ImportedSkillUseModes, await backendClient.GetImportedSkillUseAsync());
            if (!IsDisposed && mode >= 0)
            {
                loadingRows = true;
                importedSkillUseBox.SelectedIndex = mode;
                loadingRows = false;
            }
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load the imported-skills setting. {ex.Message}");
        }
        if (IsDisposed)
        {
            return;
        }

        skillsList.ShowEntries(skills.Select(s => new RowList.Entry(s.Name, s.Name, s.Description ?? "", s.Status ?? "")), null, "No skills yet");
    }


    internal async Task RefreshRememberedAsync()
    {
        IReadOnlyList<ManaRememberedApproval> remembered;
        try
        {
            remembered = await backendClient.GetRememberedApprovalsAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load remembered approvals. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(rememberedList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        rememberedList.ShowEntries(remembered.Select(entry => new RowList.Entry(entry.Key, entry.Answer == "never" ? "Never" : "Always", entry.Label)),
            null, "Nothing remembered: she asks each time");
    }

    private async Task ForgetSelectedAsync()
    {
        if (rememberedList.SelectedItems.Count == 0)
        {
            return;
        }
        var key = (string)rememberedList.SelectedItems[0].Tag!;
        try
        {
            await backendClient.ForgetApprovalAsync(key);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to forget '{key}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshRememberedAsync();
        }
    }

    internal async Task RefreshToolApprovalModeAsync()
    {
        string? mode;
        try
        {
            mode = await backendClient.GetToolApprovalModeAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load the tool approval mode. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            loadingRows = true;
            toolApprovalModeCombo.SelectedIndex = Array.IndexOf(ToolApprovalModes, mode);
            loadingRows = false;
        }
    }

    internal async Task RefreshGitApprovalModesAsync()
    {
        IReadOnlyDictionary<string, string> modes;
        try
        {
            modes = await backendClient.GetGitApprovalModesAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load the git approval modes. {ex.Message}");
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        loadingRows = true;
        for (var i = 0; i < GitApprovalTiers.Length; i++)
        {
            gitApprovalCombos[i].SelectedIndex = modes.TryGetValue(GitApprovalTiers[i], out var mode) ? Array.IndexOf(GitApprovalModes, mode) : -1;
        }
        loadingRows = false;
        UpdateGitDangerWarning();
        try
        {
            var keep = await backendClient.GetKeepFolioUpdatedAsync();
            if (!IsDisposed)
            {
                loadingRows = true;
                keepFolioCheck.Checked = keep;
                loadingRows = false;
            }
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load Keep Folio up to date. {ex.Message}");
        }
    }

    private async Task SaveKeepFolioAsync()
    {
        try
        {
            await backendClient.SetKeepFolioUpdatedAsync(keepFolioCheck.Checked);
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                MessageBox.Show(this, $"Failed to save Keep Folio up to date: {ex.Message}", "Approvals", MessageBoxButtons.OK, MessageBoxIcon.Error);
                await RefreshGitApprovalModesAsync();
            }
        }
    }

    private void UpdateGitDangerWarning()
    {
        var off = gitApprovalCombos[Array.IndexOf(GitApprovalTiers, "danger")].SelectedIndex == Array.IndexOf(GitApprovalModes, "off");
        gitDangerWarning.Text = off
            ? "Warning: Mana can merge PRs, push to main, force-push and delete branches without asking you. Each one is still logged."
            : "";
    }

    private bool ConfirmApprovalOff(string risk) =>
        MessageBox.Show(this, risk + "\n\nDo you understand and accept this risk and want to turn approval off?",
            "Turn approval off?", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
            MessageBoxDefaultButton.Button2) == DialogResult.Yes;

    private async Task SaveGitApprovalModeAsync(string tier, ComboBox combo)
    {
        if (combo.SelectedIndex < 0)
        {
            return;
        }
        UpdateGitDangerWarning();
        try
        {
            await backendClient.SetGitApprovalModeAsync(tier, GitApprovalModes[combo.SelectedIndex]);
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                MessageBox.Show(this, $"Failed to save the git approval setting: {ex.Message}", "Approvals", MessageBoxButtons.OK, MessageBoxIcon.Error);
                await RefreshGitApprovalModesAsync();
            }
        }
    }

    private async Task SaveToolApprovalModeAsync()
    {
        if (toolApprovalModeCombo.SelectedIndex < 0)
        {
            return;
        }
        try
        {
            await backendClient.SetToolApprovalModeAsync(ToolApprovalModes[toolApprovalModeCombo.SelectedIndex]);
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                MessageBox.Show(this, $"Failed to save the approval mode: {ex.Message}", "Approvals", MessageBoxButtons.OK, MessageBoxIcon.Error);
                await RefreshToolApprovalModeAsync();
            }
        }
    }

    // #583: "Auto" (null override) plus the providers server.js's
    // TTS_OVERRIDE_PROVIDERS allow-lists -- selecting it clears the
    // override rather than sending an invalid extra value.
    private const string AutoProviderLabel = "Auto (gaming-based)";
    private static readonly string[] TtsProviders = { AutoProviderLabel, "qwen3tts", "fish", "kokoro", "gpt_sovits", "cli" };
    private static readonly string[] TtsProviderLabels = { "Automatic", "Qwen3-TTS", "Fish Speech", "Kokoro", "GPT-SoVITS", "Command line" };

    // Starts the chosen local voice (and stops the other one) before the
    // backend is told to use it; false when it didn't come up. Set by
    // ManaApplicationContext, which owns the voice services.
    public Func<string?, Task<bool>>? EnsureVoiceService { get; set; }

    // "ready", "warming", "off" or "n/a" for a voice engine (ManaProcessManager.TtsServiceStateAsync).
    public Func<string?, Task<string>>? VoiceServiceState { get; set; }
    private int voiceStatusRound;

    // The status beside the Voice engine dropdown. Keeps reading while the voice
    // warms up; a newer pick or refresh takes over from an older one.
    private async Task ShowVoiceStatusAsync(string? provider)
    {
        var round = ++voiceStatusRound;
        while (!IsDisposed && round == voiceStatusRound)
        {
            var state = "n/a";
            try
            {
                state = VoiceServiceState is { } read ? await read(provider) : "n/a";
            }
            catch (Exception ex)
            {
                Console.WriteLine($"SettingsPanel: voice status failed. {ex.Message}");
            }
            if (IsDisposed || round != voiceStatusRound)
            {
                return;
            }
            SetVoiceStatus(state);
            if (state != "warming")
            {
                return;
            }
            await Task.Delay(3000);
        }
    }

    private void SetVoiceStatus(string state)
    {
        (voiceStatus.Text, voiceStatus.ForeColor) = state switch
        {
            "ready" => ("\u2713 Ready", Color.SeaGreen),
            "warming" => ("Warming up\u2026", DarkTheme.Muted),
            "off" => ("Not running", Color.OrangeRed),
            _ => ("", DarkTheme.Muted),
        };
    }

    private readonly Func<HotkeyAction, Keys?, string?>? bindHotkey;

    // #689: each global hotkey's combination -- click the box and press the
    // new one (Backspace turns it off). A combination another Mana hotkey
    // or another app already uses is refused. Rebinds live when the
    // launcher wired bindHotkey; saved either way.

    private SettingsRow BuildHotkeyRow(HotkeyAction action)
    {
        var box = new SettingsField { ReadOnly = true, Width = 140, AccessibleName = UiLocalization.Format("Settings_General_Hotkey_AccessibleFormat", action.Label), ShortcutsEnabled = false };
        var status = SettingsRows.Status();
        var current = HotkeyBindings.Resolve(ManaSettingsStore.Load().Hotkeys, action);
        box.Text = current is null ? UiLocalization.Get("Common_Off") : HotkeyBindings.Format(current);
        onLanguageChanged.Add(() =>
        {
            box.AccessibleName = UiLocalization.Format("Settings_General_Hotkey_AccessibleFormat", action.Label);
            if (current is null)
            {
                box.Text = UiLocalization.Get("Common_Off");
            }
        });

        void Apply(Keys? keys)
        {
            if (keys == current)
            {
                return;
            }
            var settings = ManaSettingsStore.Load();
            if (keys is Keys k && HotkeyBindings.ConflictFor(settings.Hotkeys, action, k) is { } other)
            {
                status.Text = UiLocalization.Format("Settings_General_Hotkey_ConflictFormat", other.Label);
                return;
            }
            if (bindHotkey?.Invoke(action, keys) is { } error)
            {
                // The old combination is off now too; put it back.
                bindHotkey(action, HotkeyBindings.Resolve(settings.Hotkeys, action));
                status.Text = error;
                return;
            }
            settings.Hotkeys ??= new();
            settings.Hotkeys[action.Key] = keys is Keys set ? HotkeyBindings.Format(set) : "";
            settings.Save();
            var before = current;
            current = keys;
            box.Text = keys is null ? UiLocalization.Get("Common_Off") : HotkeyBindings.Format(keys);
            status.Text = bindHotkey is null ? UiLocalization.Get("Settings_General_Hotkey_NextLaunch") : "";
            Changed($"{action.Label} {(keys is null ? UiLocalization.Get("Common_Off").ToLowerInvariant() : HotkeyBindings.Format(keys))}", () => Apply(before));
        }

        box.KeyDown += (_, e) =>
        {
            e.SuppressKeyPress = true;
            e.Handled = true;
            if (e.KeyData is Keys.Back or Keys.Delete)
            {
                Apply(null);
            }
            else if (HotkeyBindings.IsValid(e.KeyData))
            {
                Apply(e.KeyData);
            }
            else if ((e.KeyCode & Keys.KeyCode) is not (Keys.ControlKey or Keys.ShiftKey or Keys.Menu))
            {
                status.Text = UiLocalization.Get("Settings_General_Hotkey_Hint");
            }
        };
        return new SettingsRow(action.Label, null, "hotkey shortcut keyboard keys", status, box, ActionButton("Common_Default", () => Apply(action.Default)));
    }


    // #907: node-bot's daily briefing (GET/POST /briefing). "Brief me" in
    // chat gives it on demand whatever's set here.
    private static readonly (string Key, string LabelKey, string ExplanationKey)[] BriefingSections =
    {
        ("reminders", "Settings_CheckIns_Sec_Reminders", "Settings_CheckIns_Sec_Reminders_Desc"),
        ("memory", "Settings_CheckIns_Sec_Memory", "Settings_CheckIns_Sec_Memory_Desc"),
        ("news", "Settings_CheckIns_Sec_News", "Settings_CheckIns_Sec_News_Desc"),
        ("games", "Settings_CheckIns_Sec_Games", "Settings_CheckIns_Sec_Games_Desc"),
        ("calendar", "Settings_CheckIns_Sec_Calendar", "Settings_CheckIns_Sec_Calendar_Desc"),
    };
    private Func<Task>? refreshBriefing;

    // #1426 stage 2: Check-ins as one page of rows -- the daily briefing,
    // when she speaks up on her own (#697, #700) and her background checks
    // (#699). What the backend holds loads with the rest of Settings.
    private ProactivePanel? proactive;
    private HeartbeatPanel? heartbeat;

    private TabPage BuildCheckInsPage()
    {
        proactive = new ProactivePanel(backendClient, loadNow: false, Changed);
        heartbeat = new HeartbeatPanel(backendClient, loadNow: false);
        var parts = new List<Control> { SectionLabel("Settings_CheckIns_Section_DailyBriefing") };
        parts.AddRange(BuildBriefingRows());
        parts.Add(SectionLabel("Settings_CheckIns_Section_SpeakingUp"));
        // Part of #700: the backend reads it when the launcher next starts it.
        parts.Add(LocalizedSwitchRow("Settings_CheckIns_CheckInDown", "Settings_CheckIns_CheckInDown_Desc", "mood sad check in wellbeing",
            !ManaSettingsStore.Load().NoCheckIns, on =>
            {
                var latest = ManaSettingsStore.Load();
                latest.NoCheckIns = !on;
                latest.Save();
            }));
        parts.AddRange(proactive.Rows);
        parts.Add(SectionLabel("Settings_CheckIns_Section_BackgroundChecks"));
        parts.AddRange(heartbeat.Rows);
        return LocalizedPage("Settings_Group_CheckIns", parts.ToArray());
    }

    // Each switch saves the whole briefing at once; a box saves when it's left changed.
    private Control[] BuildBriefingRows()
    {
        var time = SettingsRows.Box(UiLocalization.Get("Settings_CheckIns_BriefingTimeAccessible"), 50, "09:00");
        var topics = SettingsRows.Box(UiLocalization.Get("Settings_CheckIns_NewsTopics"), 240, UiLocalization.Get("Settings_CheckIns_CommaSeparated"));
        var games = SettingsRows.Box(UiLocalization.Get("Settings_CheckIns_Games"), 240, UiLocalization.Get("Settings_CheckIns_CommaSeparated"));
        var status = SettingsRows.Status();
        var enabled = new SettingsSwitch { AccessibleName = UiLocalization.Get("Settings_CheckIns_DailyBriefing") };
        var sections = BriefingSections.Select(s => new SettingsSwitch { AccessibleName = UiLocalization.Get(s.LabelKey), Tag = s.Key }).ToArray();
        ManaBriefingSettings? shown = null;

        void Render(ManaBriefingSettings settings)
        {
            if (enabled.IsDisposed)
            {
                return;
            }
            shown = settings;
            loadingRows = true;
            try
            {
                enabled.Checked = settings.Enabled;
                foreach (var check in sections)
                {
                    check.Checked = settings.Sections.Contains((string)check.Tag!);
                }
            }
            finally
            {
                loadingRows = false;
            }
            time.Text = settings.Time;
            topics.Text = settings.Topics;
            games.Text = settings.Games;
        }

        async Task SaveAsync()
        {
            try
            {
                Render(await backendClient.UpdateBriefingAsync(new ManaBriefingSettings
                {
                    Enabled = enabled.Checked,
                    Time = time.Text.Trim(),
                    Sections = sections.Where(c => c.Checked).Select(c => (string)c.Tag!).ToList(),
                    Topics = topics.Text,
                    Games = games.Text,
                }));
                status.Text = "";
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                if (!status.IsDisposed)
                {
                    status.Text = UiLocalization.Format("Settings_CouldNotSaveFormat", BackendError.Describe(ex));
                }
            }
        }
        foreach (var box in new[] { time, topics, games })
        {
            box.Leave += (_, _) =>
            {
                if (shown is { } now && (time.Text.Trim() != now.Time || topics.Text != now.Topics || games.Text != now.Games))
                {
                    _ = SaveAsync();
                }
            };
        }
        refreshBriefing = async () =>
        {
            try
            {
                Render(await backendClient.GetBriefingAsync());
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                Console.WriteLine($"SettingsPanel: failed to load the briefing settings. {ex.Message}");
            }
        };

        var afterLabel = SettingsRows.Words(UiLocalization.Get("Settings_CheckIns_After"));
        onLanguageChanged.Add(() =>
        {
            time.AccessibleName = UiLocalization.Get("Settings_CheckIns_BriefingTimeAccessible");
            topics.AccessibleName = UiLocalization.Get("Settings_CheckIns_NewsTopics");
            topics.PlaceholderText = UiLocalization.Get("Settings_CheckIns_CommaSeparated");
            games.AccessibleName = UiLocalization.Get("Settings_CheckIns_Games");
            games.PlaceholderText = UiLocalization.Get("Settings_CheckIns_CommaSeparated");
            afterLabel.Text = UiLocalization.Get("Settings_CheckIns_After");
        });
        var rows = new List<Control>
        {
            LocalizedSwitchRow("Settings_CheckIns_DailyBriefing", "Settings_CheckIns_DailyBriefing_Desc", "briefing morning summary",
                false, on => _ = SaveAsync(), SettingsRows.Line(status, afterLabel, time), enabled),
        };
        for (var i = 0; i < sections.Length; i++)
        {
            var (key, labelKey, descKey) = BriefingSections[i];
            rows.Add(LocalizedSwitchRow(labelKey, descKey, $"briefing {key}", false, on => _ = SaveAsync(), flip: sections[i]));
        }
        rows.Add(LocalizedRow("Settings_CheckIns_NewsTopics", "Settings_CheckIns_NewsTopics_Desc", "briefing news topics", topics));
        rows.Add(LocalizedRow("Settings_CheckIns_Games", "Settings_CheckIns_Games_Desc", "briefing games patch", games));
        return rows.ToArray();
    }


    // #923/#925/#926: node-bot's speech words (whisper listens for them),
    // mishearing fixes (applied to every transcript) and whisper's language,
    // through GET/POST /speech. Each change is saved at once and applies to
    // the next thing I say.
    private Func<Task>? refreshSpeechWords;

    private Control[] BuildSpeechWordsRows()
    {
        TextBox Box(string placeholderKey, int width)
        {
            var text = UiLocalization.Get(placeholderKey);
            return SettingsRows.Box(text, width, text);
        }
        var words = new RowList { MaxVisibleRows = 5, NameWidth = 220, AccessibleName = UiLocalization.Get("Settings_Voice_SpeechWordsAccessible") };
        var word = Box("Settings_Voice_WordOrName", 160);
        var addWord = ActionButton("Common_Add", () => { });
        var fixes = new RowList { MaxVisibleRows = 5, NameWidth = 140, AccessibleName = UiLocalization.Get("Settings_Voice_MishearingFixes") };
        var heard = Box("Settings_Voice_SheHeard", 100);
        var meant = Box("Settings_Voice_YouSaid", 100);
        var addFix = ActionButton("Common_Add", () => { });
        var language = new SettingsCombo();
        var status = SettingsRows.Status();

        void Render(ManaSpeechVocabulary speech)
        {
            if (words.IsDisposed)
            {
                return;
            }
            var noneYet = UiLocalization.Get("Settings_Voice_NoneYet");
            words.ShowEntries(speech.Words.Select(w => new RowList.Entry(w, w, "")), null, noneYet);
            fixes.ShowEntries(speech.Corrections.Select(pair =>
            {
                var (from, to) = pair;
                return new RowList.Entry(from, from, $"→ {to}");
            }), null, noneYet);
            loadingRows = true;
            language.SelectedIndex = speech.Language == "auto" ? 1 : 0;
            loadingRows = false;
            language.Enabled = speech.EnvLanguage is null;
            status.Text = speech.EnvLanguage is null ? "" : UiLocalization.Get("Settings_EnvironmentWins");
        }

        // confirmed: the same change with confirm = true, offered when
        // node-bot says heard may be an ordinary word.
        async Task<bool> Save(object change, object? confirmed = null)
        {
            try
            {
                Render(await backendClient.UpdateSpeechAsync(change));
                return true;
            }
            catch (HttpRequestException ex) when (ex.StatusCode == System.Net.HttpStatusCode.Conflict && confirmed is not null)
            {
                return !IsDisposed
                    && MessageBox.Show(this, $"{ex.Message}.\n\nAdd the fix anyway?", UiLocalization.Get("Settings_Voice_MishearingFixes"), MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes
                    && await Save(confirmed);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                if (!status.IsDisposed)
                {
                    status.Text = UiLocalization.Format("Settings_CouldNotSaveFormat", BackendError.Describe(ex));
                }
                return false;
            }
        }

        addWord.Click += async (_, _) =>
        {
            if (await Save(new { addWord = word.Text }))
            {
                word.Clear();
            }
        };
        words.ActionsFor = value => value is string w ? [new("\uE74D", UiLocalization.Get("Common_Remove"), () => Save(new { removeWord = w }))] : [];
        addFix.Click += async (_, _) =>
        {
            if (await Save(new { heard = heard.Text, term = meant.Text }, new { heard = heard.Text, term = meant.Text, confirm = true }))
            {
                heard.Clear();
                meant.Clear();
            }
        };
        fixes.ActionsFor = value => value is string from ? [new("\uE74D", UiLocalization.Get("Common_Remove"), () => Save(new { removeCorrection = from }))] : [];
        refreshSpeechWords = async () =>
        {
            try
            {
                Render(await backendClient.GetSpeechAsync());
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                Console.WriteLine($"SettingsPanel: failed to load speech words. {ex.Message}");
            }
        };
        onLanguageChanged.Add(() =>
        {
            words.AccessibleName = UiLocalization.Get("Settings_Voice_SpeechWordsAccessible");
            word.PlaceholderText = word.AccessibleName = UiLocalization.Get("Settings_Voice_WordOrName");
            fixes.AccessibleName = UiLocalization.Get("Settings_Voice_MishearingFixes");
            heard.PlaceholderText = heard.AccessibleName = UiLocalization.Get("Settings_Voice_SheHeard");
            meant.PlaceholderText = meant.AccessibleName = UiLocalization.Get("Settings_Voice_YouSaid");
        });

        return new Control[]
        {
            LocalizedChoiceRow("Settings_Voice_SpeechLanguage", "Settings_Voice_SpeechLanguage_Desc", "whisper language english auto detect",
                ["Settings_Voice_SpeechLanguage_EnOnly", "Settings_Voice_SpeechLanguage_Detect"], 0, i => _ = Save(new { language = i == 1 ? "auto" : "en" }), language, status),
            LocalizedRowBelow("Settings_Voice_WordsSheShouldKnow", "Settings_Voice_WordsSheShouldKnow_Desc", "vocabulary names words",
                SettingsRows.RoundPanel(words), SettingsRows.Line(word, addWord)),
            LocalizedRowBelow("Settings_Voice_MishearingFixes", "Settings_Voice_MishearingFixes_Desc", "corrections mishear",
                SettingsRows.RoundPanel(fixes), SettingsRows.Line(heard, SettingsRows.Words("→"), meant, addFix)),
        };
    }

    // #1107: keep my real spoken turns (VoiceData) for a Whisper fine-tune
    // later; off by default, read at each turn. The count and delete cover
    // #1112's training lines too, which "Record lines" records with
    // listening paused, like the enrolment.
    private Control[] BuildVoiceClipsRows()
    {
        var totals = SettingsRows.Status();
        (int Clips, double Minutes) Totals()
        {
            var all = VoiceData.AllFolders.Select(VoiceData.Totals).ToList();
            return (all.Sum(t => t.Clips), all.Sum(t => t.Minutes));
        }
        void ShowTotals()
        {
            var (clips, minutes) = Totals();
            totals.Text = UiLocalization.Format("Settings_Privacy_ClipsSummaryFormat",
                UiLocalization.FormatNumber(clips, "N0"),
                UiLocalization.FormatDecimal(minutes, 1));
        }
        ShowTotals();

        var record = ActionButton("Settings_Privacy_RecordLines", () =>
        {
            listeningPause?.Pause();
            try
            {
                using var form = new TrainingLinesForm(backendClient);
                form.ShowDialog(FindForm());
            }
            finally
            {
                listeningPause?.Resume();
            }
            ShowTotals();
        });
        var delete = ActionButton("Settings_Privacy_DeleteEllipsis", () =>
        {
            var (clips, _) = Totals();
            if (clips == 0
                || MessageBox.Show(this, $"Delete all {clips} of your voice clips? This can't be undone.", UiLocalization.Get("Settings_Privacy_YourVoiceClips"), MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
            {
                return;
            }
            try
            {
                foreach (var folder in VoiceData.AllFolders)
                {
                    VoiceData.Delete(folder);
                }
                ShowTotals();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                totals.Text = $"Couldn't delete them all: {ex.Message}";
            }
        });
        var clipsRow = LocalizedRow("Settings_Privacy_YourVoiceClips", "Settings_Privacy_YourVoiceClips_Desc", "voice data training whisper fine-tune", totals, record, delete);
        clipsRow.VisibleChanged += (_, _) =>
        {
            if (clipsRow.Visible)
            {
                ShowTotals();
            }
        };
        onLanguageChanged.Add(ShowTotals);
        return new Control[]
        {
            LocalizedSwitchRow("Settings_Privacy_KeepVoiceClips", "Settings_Privacy_KeepVoiceClips_Desc", "voice data training record keep",
                ManaSettingsStore.Load().KeepVoiceClips, on =>
                {
                    var latest = ManaSettingsStore.Load();
                    latest.KeepVoiceClips = on;
                    latest.Save();
                }),
            clipsRow,
        };
    }

    // #678: which speech has to be my voice (SpeakerGate), and teaching Mana
    // my voice: each prompt is recorded for EnrollClipMs from the default
    // mic, embedded, and the average saved as ManaSettingsStore.Voiceprint.
    // Read each time listening starts; MANA_SPEAKER_GATE overrides the mode.
    // #922: listening pauses while it records, until it ends, I leave the
    // Voice tab (which cancels it, nothing saved) or Settings closes.
    private static readonly string[] EnrollPrompts =
    {
        "The quick brown fox jumps over the lazy dog.",
        "Could you remind me about the meeting tomorrow morning?",
        "I'd like a cup of tea and some toast, please.",
        "Seven silver swans swam slowly down the river.",
        "Let's put some music on and check the weather later.",
    };
    private const int EnrollClipMs = 5000;

    private SettingsRow BuildVoiceprintRow()
    {
        var teach = ActionButton("Settings_Voice_TeachHer", () => { });
        var forget = ActionButton("Common_Delete", () => { });
        var row = new SettingsRow(UiLocalization.Get("Settings_Voice_YourVoice"), "", "voiceprint enrol teach speaker", teach, forget);
        var status = row.Explanation!;
        void ShowEnrolled() => status.Text = ManaSettingsStore.Load().Voiceprint is null
            ? UiLocalization.Get("Settings_Voice_VoiceprintNotTaught")
            : UiLocalization.Get("Settings_Voice_VoiceprintSaved");
        ShowEnrolled();
        onLanguageChanged.Add(() =>
        {
            row.UpdateLocalization(UiLocalization.Get("Settings_Voice_YourVoice"), status.Text, "voiceprint enrol teach speaker");
            ShowEnrolled();
        });

        forget.Click += (_, _) =>
        {
            var latest = ManaSettingsStore.Load();
            latest.Voiceprint = null;
            latest.Save();
            status.Text = UiLocalization.Get("Settings_Voice_VoiceprintDeleted");
        };
        teach.Click += async (_, _) =>
        {
            var modelPath = SpeakerEmbedder.ResolveModelPath(ManaApplicationContext.FindRootDirectory());
            if (!File.Exists(modelPath))
            {
                status.Text = UiLocalization.Get("Settings_Voice_VoiceprintModelMissing");
                return;
            }
            using var cancel = new CancellationTokenSource();
            enrolmentCancel = cancel;
            bool Stopped()
            {
                if (status.IsDisposed)
                {
                    return true; // Settings closed mid-way: nothing saved
                }
                if (cancel.IsCancellationRequested)
                {
                    status.Text = "Stopped when you left Voice, nothing saved";
                }
                return cancel.IsCancellationRequested;
            }
            teach.Enabled = forget.Enabled = false;
            try
            {
                listeningPause?.Pause();
                using var embedder = await Task.Run(() => new SpeakerEmbedder(modelPath));
                var embeddings = new List<float[]>();
                for (var i = 0; i < EnrollPrompts.Length; i++)
                {
                    status.Text = $"{i + 1}/{EnrollPrompts.Length}: read aloud now, \"{EnrollPrompts[i]}\"";
                    var clip = await RecordAsync(EnrollClipMs, cancel.Token);
                    if (Stopped())
                    {
                        return;
                    }
                    var (boosted, _) = SpeechFilters.ApplySpeechGain(clip, SpeechFilters.GainTargetPeak, SpeechFilters.GainMaxBoost);
                    if (SpeechFilters.GetSpeechRejectReason(boosted, SpeechFilters.MinSpeechRms, SpeechFilters.MinSpeechPeak, SpeechFilters.MaxClickyZcr) is { } reason)
                    {
                        status.Text = $"I couldn't hear you clearly ({reason}). Check the mic and try again.";
                        return;
                    }
                    embeddings.Add(await Task.Run(() => embedder.Embed(SpeakerGate.SpeechSpan(clip))));
                }
                if (Stopped())
                {
                    return;
                }
                var latest = ManaSettingsStore.Load();
                latest.Voiceprint = SpeakerGate.Voiceprint(embeddings);
                latest.Save();
                status.Text = "Learned your voice";
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                status.Text = $"Couldn't learn your voice: {ex.Message}";
            }
            finally
            {
                enrolmentCancel = null;
                listeningPause?.Resume();
                if (!teach.IsDisposed)
                {
                    teach.Enabled = forget.Enabled = true;
                }
            }
        };
        row.Disposed += (_, _) =>
        {
            enrolmentCancel?.Cancel();
            listeningPause?.Resume();
        };
        return row;
    }

    // 16kHz mono from the default mic, like VoiceLoop's segments.
    private static async Task<short[]> RecordAsync(int ms, CancellationToken cancel)
    {
        var samples = new List<short>();
        using var waveIn = new NAudio.Wave.WaveInEvent { DeviceNumber = -1, WaveFormat = new NAudio.Wave.WaveFormat(SileroVadRunner.SampleRate, 16, 1) };
        var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        waveIn.DataAvailable += (_, e) =>
        {
            lock (samples)
            {
                for (var i = 0; i + 1 < e.BytesRecorded; i += 2)
                {
                    samples.Add(BitConverter.ToInt16(e.Buffer, i));
                }
            }
        };
        waveIn.RecordingStopped += (_, e) =>
        {
            if (e.Exception is { } ex)
            {
                stopped.TrySetException(ex);
            }
            else
            {
                stopped.TrySetResult();
            }
        };
        waveIn.StartRecording();
        try
        {
            await Task.Delay(ms, cancel);
        }
        catch (OperationCanceledException)
        {
            // #922: cut short; the caller discards the clip.
        }
        waveIn.StopRecording();
        await stopped.Task;
        lock (samples)
        {
            return samples.ToArray();
        }
    }


    // #665: what talking over Mana does (BargeInPolicy), read each time
    // listening starts; MANA_BARGE_IN_MODE overrides it.
    private static readonly string[] BargeInModes = { "minWords", "always", "notWhileSpeaking" };







    // #682: the #342 acoustic wake-word pre-filter (read once at startup,
    // so it applies on next launch; MANA_WAKE_PREFILTER overrides it) and
    // a shortcut to speech-debug.log, which shows what it decided.
    private static readonly string[] WakePrefilterModes = { "off", "loose", "normal" };


    private async Task SaveVoiceProviderAsync(int index)
    {
        var provider = index == 0 ? null : TtsProviders[index];
        voiceProviderCombo.Enabled = false; // a local voice can take a minute to load
        UseWaitCursor = true;
        voiceStatusRound++; // stops an older status read from overwriting this
        if (provider is null or "qwen3tts")
        {
            SetVoiceStatus("warming");
        }
        try
        {
            if (EnsureVoiceService is { } ensure && !await ensure(provider))
            {
                MessageBox.Show(this, "That voice didn't start. Its log is in tools\\qwen3-tts (service.err.log) or logs.", "Voice", MessageBoxButtons.OK, MessageBoxIcon.Error);
                await RefreshVoiceTabAsync();
                return;
            }
            await backendClient.SetTtsOverrideAsync(provider);
            _ = ShowVoiceStatusAsync(provider);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Couldn't change her voice: {BackendError.Describe(ex)}", "Voice", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        finally
        {
            UseWaitCursor = false;
            voiceProviderCombo.Enabled = true;
        }
    }

    private async Task RefreshVoiceTabAsync()
    {
        string? overrideProvider;
        try
        {
            overrideProvider = await backendClient.GetTtsOverrideAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load voice provider override. {ex.Message}");
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        loadingRows = true;
        voiceProviderCombo.SelectedIndex = Math.Max(0, Array.IndexOf(TtsProviders, overrideProvider ?? AutoProviderLabel));
        loadingRows = false;
        _ = ShowVoiceStatusAsync(overrideProvider);
    }

    // #582: "live" -- a self-driving 1s timer, not just a refresh-on-open
    // snapshot like every other tab here, since the whole point of a log
    // tail is watching it update while the dialog stays open. The buffer
    // itself (BackendLogBuffer, fed by ManaProcessManager) only has
    // content when this launcher actually spawned the backend process --
    // an externally-already-running backend has nothing to redirect from.

    private void RefreshLogsTab()
    {
        if (IsDisposed)
        {
            return;
        }
        var lines = backendLog.Snapshot();
        logsTextBox.Text = lines.Count == 0
            ? UiLocalization.Get("Settings_Advanced_NoLogsCaptured")
            : string.Join(Environment.NewLine, lines);
        logsTextBox.SelectionStart = logsTextBox.Text.Length;
        logsTextBox.ScrollToCaret();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            logRefreshTimer.Stop();
            logRefreshTimer.Dispose();
        }
        base.Dispose(disposing);
    }



    // #688: like Electron's gaming status line.
    internal static string GamingStatusText(bool enabled, bool running, IReadOnlyList<string> processes) =>
        !enabled ? UiLocalization.Get("Common_Off")
        : running ? UiLocalization.Format("Settings_General_GamingMode_ActiveFormat", string.Join(", ", processes))
        : UiLocalization.Get("Settings_General_GamingMode_None");

    private async Task RefreshPerfTabAsync()
    {
        ManaPerformanceStatus status;
        try
        {
            status = await backendClient.GetPerformanceStatusAsync(getCurrentSessionId?.Invoke());
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load performance status. {ex.Message}");
            if (!IsDisposed)
            {
                perfSummaryLabel.Text = $"Couldn't load: {BackendError.Describe(ex)}";
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        var uptime = TimeSpan.FromSeconds(status.UptimeSeconds);
        var summary =
            $"Uptime: {uptime:d\\.hh\\:mm\\:ss}\n" +
            $"Memory: {status.TotalMemoryMb} MB    TTS: {status.TtsProvider}    Game detected: {status.GamingAppRunning}\n" +
            $"Whisper threads: {status.WhisperThreads}    Llama threads: {status.LlamaThreads}    Llama max tokens: {status.LlamaMaxTokens}\n" +
            $"Screen context: {(status.ScreenContextEnabled ? "enabled" : "disabled")}";

        // Issue #421 (backend): only present when remote AI is on for a
        // real session -- a local-only session has no cost to meter, so
        // the backend omits "tokenUsage" entirely rather than sending
        // zeros, and this line stays omitted here too rather than showing
        // a misleading "0 tokens".
        if (status.TokenUsage is { } usage)
        {
            var thresholdText = usage.WarnThreshold is { } warn || usage.StopThreshold is { } stop
                ? $" (warn at {usage.WarnThreshold?.ToString() ?? "-"}, stop at {usage.StopThreshold?.ToString() ?? "-"})"
                : "";
            var exceededText = usage.StopExceeded ? " -- STOP THRESHOLD EXCEEDED"
                : usage.WarnExceeded ? " -- warn threshold exceeded"
                : "";
            summary +=
                $"\nSession tokens: {usage.TotalTokens} total ({usage.PromptTokens} prompt + {usage.CompletionTokens} completion, {usage.Calls} calls){thresholdText}{exceededText}";
        }

        perfSummaryLabel.Text = summary;
        gamingStatusLabel.Text = GamingStatusText(gamingModeCheck.Checked, status.GamingAppRunning, status.MatchedProcesses);

        perfOperationsList.ShowEntries(status.Operations.Select(o => new RowList.Entry(o.Key, o.Key, o.Value)), null, "Nothing timed yet");
    }


    private void SaveActivePresetId(string? presetId)
    {
        var settings = ManaSettingsStore.Load();
        if (settings.ActivePresetId == presetId)
        {
            return;
        }
        settings.ActivePresetId = presetId;
        settings.Save();
        ActivePresetChanged?.Invoke(presetId);
    }

    private async Task CreatePresetAsync()
    {
        using var dialog = new PresetDialog("New Preset");
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        try
        {
            await backendClient.CreatePresetAsync(dialog.PresetName, dialog.Instructions);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to create preset: {ex.Message}", "New Preset", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            await RefreshPresetsAsync();
        }
    }

    private async Task EditSelectedPresetAsync()
    {
        if (presetsList.SelectedItems.Count == 0)
        {
            return;
        }
        var preset = (ManaPreset)presetsList.SelectedItems[0].Tag!;
        using var dialog = new PresetDialog("Edit Preset", preset.Name, preset.Instructions);
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        try
        {
            await backendClient.UpdatePresetAsync(preset.Id, dialog.PresetName, dialog.Instructions);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to update preset: {ex.Message}", "Edit Preset", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            await RefreshPresetsAsync();
        }
    }

    private async Task DeleteSelectedPresetAsync()
    {
        if (presetsList.SelectedItems.Count == 0)
        {
            return;
        }
        var preset = (ManaPreset)presetsList.SelectedItems[0].Tag!;
        var confirmed = MessageBox.Show(
            this,
            $"Delete preset \"{preset.Name}\"? This cannot be undone.",
            "Delete Preset",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }

        try
        {
            await backendClient.DeletePresetAsync(preset.Id);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to delete preset '{preset.Id}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshPresetsAsync();
        }
    }

    private async Task RefreshPresetsAsync()
    {
        System.Collections.Generic.IReadOnlyList<ManaPreset> presets;
        try
        {
            presets = await backendClient.GetPresetsAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load presets. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(presetsList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        // #681: a stored id that no longer exists (deleted) falls back to
        // None and is cleared, same as windows-launcher's renderPresetSelect.
        var activeId = ManaSettingsStore.Load().ActivePresetId;
        presetsList.ShowEntries(presets.Select(p => new RowList.Entry(p, p.Name, p.Instructions.ReplaceLineEndings(" "), p.Id == activeId ? "Active" : "")), null, "No presets yet");
        populatingPresets = true;
        try
        {
            activePresetCombo.Items.Clear();
            activePresetCombo.Items.Add("None");
            object selected = "None";
            foreach (var preset in presets)
            {
                activePresetCombo.Items.Add(preset);
                if (preset.Id == activeId)
                {
                    selected = preset;
                }
            }
            activePresetCombo.SelectedItem = selected;
        }
        finally
        {
            populatingPresets = false;
        }
        SaveActivePresetId((activePresetCombo.SelectedItem as ManaPreset)?.Id);
    }

    // #572: the largest tab in this batch -- 4 grouped sections
    // (profile/local model/brain provider/vision) in one AutoScroll
    // panel rather than sub-tabs, keeping this a single Settings tab per
    // the issue's own scope, matching windows-launcher's own single
    // "Model" settings panel covering the same 4 concerns.
    // #1426 stage 2: Models as one page of rows -- the providers (each API
    // account once), what uses them (the main model, the cloud fallback,
    // self-work escalation), this PC's own model, what it has cost, and the
    // engine underneath.
    private ProvidersPanel? providersPanel;
    private readonly ComboBox mainSource = new SettingsCombo() { AccessibleName = "Main model" };
    private readonly TextBox mainModelBox = SettingsRows.Box("Main model's name", 180, "Its model name");
    private readonly Button mainSwitch = SettingsRows.Action("Switch", () => { });
    private readonly Label mainStatus = SettingsRows.Status();
    private readonly ComboBox fallbackSource = new SettingsCombo() { AccessibleName = UiLocalization.Get("Settings_Models_CloudFallback") };
    private readonly TextBox fallbackModelBox = SettingsRows.Box(UiLocalization.Get("Settings_Models_CloudFallbackModel"), 180, UiLocalization.Get("Settings_Models_ItsModelName"));
    private readonly ComboBox fallbackWait = new SettingsCombo() { AccessibleName = UiLocalization.Get("Settings_Models_FallBack") };
    private readonly Label fallbackStatus = SettingsRows.Status();
    private readonly ComboBox escalationSource = new SettingsCombo() { AccessibleName = UiLocalization.Get("Settings_Models_Escalation") };
    private readonly Label escalationStatus = SettingsRows.Status();
    // #1441: the models escalation tries, picked from the provider's list.
    private readonly ComboBox escalationFirst = new SettingsCombo() { AccessibleName = UiLocalization.Get("Settings_Models_EscalationFirstAccessible") };
    private readonly ComboBox escalationSecond = new SettingsCombo() { AccessibleName = UiLocalization.Get("Settings_Models_EscalationSecondAccessible") };
    private readonly Label escalationFirstSaid = SettingsRows.Words("");
    private readonly Label escalationSecondSaid = SettingsRows.Words("");
    private Control? escalationFirstRow;
    private Control? escalationSecondRow;
    private ManaEscalationSettings? escalationNow;
    // #1441: prices I set for models without built-in ones.
    private readonly ComboBox priceModel = new SettingsCombo() { AccessibleName = UiLocalization.Get("Settings_Models_ModelToPrice") };
    private readonly TextBox priceIn = SettingsRows.Box(UiLocalization.Get("Settings_Models_PriceInAccessible"), 64, "$");
    private readonly TextBox priceOut = SettingsRows.Box(UiLocalization.Get("Settings_Models_PriceOutAccessible"), 64, "$");
    private readonly Button priceRemove = SettingsRows.Action(UiLocalization.Get("Common_Remove"), () => { });
    private readonly Label pricesStatus = SettingsRows.Status();
    private Control? pricesRow;
    private ManaPrices prices = new();
    private static string NoFirstModel => UiLocalization.Get("Settings_Models_PickAModel");
    private static string NoSecondModel => UiLocalization.Get("Settings_Models_NothingStopThere");
    private readonly RowList scanResults = new() { Height = 190, NameWidth = 260, AccessibleName = UiLocalization.Get("Settings_Models_FoundOnPc") };
    private Control? scanRow;
    private static readonly int[] FallbackWaits = [10, 30, 60, 0];
    private ManaModelStatus? modelStatus;

    internal ProvidersPanel? ProvidersPanel => providersPanel; // tests
    internal ComboBox MainSource => mainSource; // tests
    internal ComboBox FallbackSource => fallbackSource; // tests
    internal ComboBox EscalationSource => escalationSource; // tests
    internal ComboBox EscalationFirst => escalationFirst; // tests
    internal ComboBox EscalationSecond => escalationSecond; // tests
    internal string EscalationFirstSaid => escalationFirstSaid.Text; // tests
    internal ComboBox PriceModel => priceModel; // tests
    internal TextBox PriceIn => priceIn; // tests
    internal TextBox PriceOut => priceOut; // tests
    internal Control? PricesRow => pricesRow; // tests
    internal Task SavePriceForTestAsync() => SavePriceAsync(); // tests

    // A use's choice: "this PC" / "off", or one of the providers.
    private sealed record Source(string? ProviderId, string Label)
    {
        public override string ToString() => Label;
    }

    private TabPage BuildModelsPage()
    {
        providersPanel = new ProvidersPanel(backendClient);
        providersPanel.Changed += () => _ = RefreshModelTabAsync();

        foreach (var combo in new[] { mainSource, fallbackSource, escalationSource, escalationFirst, escalationSecond, priceModel, modelProfileCombo })
        {
            combo.DropDownStyle = ComboBoxStyle.DropDownList;
            combo.BackColor = DarkTheme.Panel;
            combo.ForeColor = DarkTheme.Text;
            combo.Width = 190;
        }
        modelProfileCombo.AccessibleName = UiLocalization.Get("Settings_Models_ThisPcModel");
        mainSource.SelectedIndexChanged += (_, _) => ShowMainFields();
        mainSwitch.Click += async (_, _) => await SwitchMainModelAsync();
        SettingsRows.MakePrimary(mainSwitch);

        fallbackSource.SelectionChangeCommitted += async (_, _) => await SaveFallbackAsync(askFirst: true);
        fallbackModelBox.Leave += async (_, _) =>
        {
            if (modelStatus is { } now && fallbackModelBox.Text.Trim() != now.Fallback.Model)
            {
                await SaveFallbackAsync(askFirst: false);
            }
        };
        string[] FallBackOptions() =>
        [
            UiLocalization.Get("Settings_Models_FallBack_10s"),
            UiLocalization.Get("Settings_Models_FallBack_30s"),
            UiLocalization.Get("Settings_Models_FallBack_60s"),
            UiLocalization.Get("Settings_Models_FallBack_OnlyFail"),
        ];
        var wait = SettingsRows.Choice(UiLocalization.Get("Settings_Models_FallBack"), FallBackOptions(), 3, fallbackWait);
        wait.SelectionChangeCommitted += async (_, _) => await SaveFallbackAsync(askFirst: false);
        escalationSource.SelectionChangeCommitted += async (_, _) => await SaveEscalationAsync();
        priceModel.SelectedIndexChanged += (_, _) => ShowPrice();
        priceRemove.Click += async (_, _) => await RemovePriceAsync();
        escalationFirst.SelectionChangeCommitted += async (_, _) => await SaveEscalationModelsAsync();
        escalationSecond.SelectionChangeCommitted += async (_, _) => await SaveEscalationModelsAsync();
        escalationFirst.SelectedIndexChanged += (_, _) => escalationFirstSaid.Text = ModelSaid(escalationFirst);
        escalationSecond.SelectedIndexChanged += (_, _) => escalationSecondSaid.Text = ModelSaid(escalationSecond);

        // This PC's model file: found on its own, picked, or found by a scan.
        selectedModelLabel.ForeColor = DarkTheme.Muted;
        selectedModelLabel.BackColor = Color.Transparent;
        selectedModelLabel.MaximumSize = new Size(300, 0);
        scanResults.ActionsFor = _ => [new("", UiLocalization.Get("Settings_Models_UseThisOne"), () => SetModelPathAsync((scanResults.SelectedItems.Count > 0 ? scanResults.SelectedItems[0].Tag as ManaGgufFile : null)?.Path))];
        scanResults.ItemActivate += async (_, _) => await SetModelPathAsync((scanResults.SelectedItems.Count > 0 ? scanResults.SelectedItems[0].Tag as ManaGgufFile : null)?.Path);
        scanRow = LocalizedRowBelow("Settings_Models_FoundOnPc", "Settings_Models_FoundOnPc_Desc", "scan gguf found", SettingsRows.RoundPanel(scanResults));
        scanRow.Visible = false;

        var vram = new SettingsSwitch { AccessibleName = UiLocalization.Get("Settings_Models_LoadVramAccessible") };
        loadIntoVramSwitch = vram;
        vram.CheckedChanged += async (_, _) =>
        {
            if (!loadingRows)
            {
                await SaveLoadIntoVramAsync();
            }
        };

        // Read-only paths that read like the model file's name: no box, the
        // row's own colour, right-aligned against Browse.
        foreach (var path in new[] { visionModelPathBox, visionMmprojPathBox })
        {
            path.Width = 260;
            path.ReadOnly = true;
            path.BorderStyle = BorderStyle.None;
            path.BackColor = DarkTheme.Panel2;
            path.ForeColor = DarkTheme.Muted;
            path.TextAlign = HorizontalAlignment.Right;
            path.PlaceholderText = UiLocalization.Get("Settings_Models_FoundOnOwn");
            path.Margin = new Padding(0, 7, 6, 0);
        }

        var spending = new ApiSpendingPanel(backendClient, loadNow: false, showEscalation: false) { Dock = DockStyle.None, AutoSize = true, AutoScroll = false };
        apiSpending = spending;

        llamaBuildLabel.ForeColor = DarkTheme.Muted;
        llamaBuildLabel.BackColor = Color.Transparent;
        llamaBuildLabel.MaximumSize = new Size(320, 0);
        llamaUpdateButton.Click += async (_, _) => await UpdateLlamaBuildAsync(allowMissingDigest: false);
        llamaRollbackButton.Click += async (_, _) => await RollBackLlamaBuildAsync();
        DarkTheme.ApplyButton(llamaUpdateButton);
        DarkTheme.ApplyButton(llamaRollbackButton);
        llamaUpdateButton.AutoSize = llamaRollbackButton.AutoSize = true;

        codingModeStatus.ForeColor = DarkTheme.Muted;
        codingModeStatus.BackColor = Color.Transparent;
        codingModeCheck.AccessibleName = UiLocalization.Get("Settings_Models_CodingMode");
        codingModeCheck.CheckedChanged += async (_, _) => await SwitchCodingModeAsync();

        var parts = new List<Control> { SectionLabel("Settings_Models_Section_Providers") };
        parts.AddRange(providersPanel.Rows);
        parts.Add(SectionLabel("Settings_Models_Section_Uses"));
        parts.Add(Said(mainStatus, LocalizedRow("Settings_Models_MainModel", "Settings_Models_MainModel_Desc", "model brain local gguf qwen remote profile",
            mainSource, modelProfileCombo, mainModelBox, mainSwitch)));
        parts.Add(Said(fallbackStatus, LocalizedRow("Settings_Models_CloudFallback", "Settings_Models_CloudFallback_Desc", "fallback cloud remote",
            fallbackSource, fallbackModelBox)));
        parts.Add(LocalizedRow("Settings_Models_FallBack", "Settings_Models_FallBack_Desc", "fallback wait timeout", wait));
        parts.Add(Said(escalationStatus, LocalizedRow("Settings_Models_Escalation", "Settings_Models_Escalation_Desc", "escalation self-work deepseek provider peak",
            escalationSource)));
        // How each tier's model has done shows in its row's line, in place of the explanation.
        escalationFirstRow = Said(escalationFirstSaid, LocalizedRow("Settings_Models_FirstTier", "Settings_Models_FirstTier_Desc", "escalation model first tier", escalationFirst), DarkTheme.Muted);
        escalationSecondRow = Said(escalationSecondSaid, LocalizedRow("Settings_Models_SecondTier", "Settings_Models_SecondTier_Desc", "escalation model second tier stronger", escalationSecond), DarkTheme.Muted);
        parts.Add(escalationFirstRow);
        parts.Add(escalationSecondRow);
        parts.Add(SectionLabel("Settings_Models_Section_ThisPcModel"));
        parts.Add(LocalizedRow("Settings_Models_ModelFile", "Settings_Models_ModelFile_Desc", "gguf file local model scan browse",
            selectedModelLabel,
            ActionButton("Common_BrowseEllipsis", () => _ = BrowseForModelAsync()),
            ActionButton("Settings_Models_FindOnPc", () => _ = ScanForModelsAsync()),
            ActionButton("Common_Automatic", () => _ = SetModelPathAsync(null))));
        parts.Add(scanRow);
        parts.Add(LocalizedRow("Settings_Models_LoadVram", "Settings_Models_LoadVram_Desc", "gpu memory ram vram mmap", vram));
        parts.Add(LocalizedRow("Settings_Models_VisionModel", "Settings_Models_VisionModel_Desc", "vision eyes screen gguf",
            visionModelPathBox, ActionButton("Common_BrowseEllipsis", () => _ = PickVisionAsync(visionModelPathBox))));
        parts.Add(LocalizedRow("Settings_Models_VisionProjector", "Settings_Models_VisionProjector_Desc", "vision mmproj projector",
            visionMmprojPathBox, ActionButton("Common_BrowseEllipsis", () => _ = PickVisionAsync(visionMmprojPathBox))));
        parts.Add(SectionLabel("Settings_Models_Section_Spending"));
        parts.Add(LocalizedRowBelow("Settings_Models_ApiSpending", "Settings_Models_ApiSpending_Desc", "spending cost money balance tokens price", spending));
        var savePrice = ActionButton("Common_Save", () => _ = SavePriceAsync());
        SettingsRows.MakePrimary(savePrice);
        Label Unit(string key) => new() { Text = UiLocalization.Get(key), AutoSize = true, ForeColor = DarkTheme.Muted, BackColor = Color.Transparent, Margin = new Padding(0, 6, 10, 0), UseMnemonic = false };
        var unitIn = Unit("Settings_Models_UnitIn");
        var unitOut = Unit("Settings_Models_UnitOut");
        pricesRow = Said(pricesStatus, LocalizedRow("Settings_Models_SetPrices", "Settings_Models_SetPrices_Desc", "price prices cost per million tokens set in out",
            priceModel, priceIn, unitIn, priceOut, unitOut, savePrice, priceRemove));
        parts.Add(pricesRow);
        parts.Add(SectionLabel("Settings_Models_Section_Engine"));
        parts.Add(LocalizedRow("Settings_Models_CodingMode", "Settings_Models_CodingMode_Desc", "coding 14b engineering code programming",
            codingModeStatus, codingModeCheck));
        parts.Add(LocalizedRow("Settings_Models_LlamaCpp", "Settings_Models_LlamaCpp_Desc", "llama cpp build update rollback",
            llamaBuildLabel, ActionButton("Settings_Models_CheckUpdate", () => _ = CheckLlamaBuildAsync()), llamaUpdateButton, llamaRollbackButton));
        parts.Add(SectionLabel("Settings_Models_Section_Tools"));
        parts.Add(LocalizedRow("Settings_Models_CompareModels", "Settings_Models_CompareModels_Desc", "compare models",
            ActionButton("Common_OpenEllipsis", () => new CompareModeForm(backendClient).Show())));
        parts.Add(LocalizedRow("Settings_Models_ModelWebPage", "Settings_Models_ModelWebPage_Desc", "web ui llama",
            ActionButton("Common_Open", ManaApplicationContext.OpenModelWebUi)));
        onLanguageChanged.Add(() =>
        {
            fallbackSource.AccessibleName = UiLocalization.Get("Settings_Models_CloudFallback");
            fallbackModelBox.AccessibleName = UiLocalization.Get("Settings_Models_CloudFallbackModel");
            fallbackModelBox.PlaceholderText = UiLocalization.Get("Settings_Models_ItsModelName");
            fallbackWait.AccessibleName = UiLocalization.Get("Settings_Models_FallBack");
            escalationSource.AccessibleName = UiLocalization.Get("Settings_Models_Escalation");
            escalationFirst.AccessibleName = UiLocalization.Get("Settings_Models_EscalationFirstAccessible");
            escalationSecond.AccessibleName = UiLocalization.Get("Settings_Models_EscalationSecondAccessible");
            priceModel.AccessibleName = UiLocalization.Get("Settings_Models_ModelToPrice");
            priceIn.AccessibleName = UiLocalization.Get("Settings_Models_PriceInAccessible");
            priceOut.AccessibleName = UiLocalization.Get("Settings_Models_PriceOutAccessible");
            priceRemove.Text = UiLocalization.Get("Common_Remove");
            scanResults.AccessibleName = UiLocalization.Get("Settings_Models_FoundOnPc");
            modelProfileCombo.AccessibleName = UiLocalization.Get("Settings_Models_ThisPcModel");
            vram.AccessibleName = UiLocalization.Get("Settings_Models_LoadVramAccessible");
            codingModeCheck.AccessibleName = UiLocalization.Get("Settings_Models_CodingMode");
            mainSwitch.Text = UiLocalization.Get("Common_Switch");
            llamaUpdateButton.Text = UiLocalization.Get("Settings_Models_Update");
            llamaRollbackButton.Text = UiLocalization.Get("Settings_Models_RollBack");
            unitIn.Text = UiLocalization.Get("Settings_Models_UnitIn");
            unitOut.Text = UiLocalization.Get("Settings_Models_UnitOut");
            foreach (var path in new[] { visionModelPathBox, visionMmprojPathBox })
            {
                path.PlaceholderText = UiLocalization.Get("Settings_Models_FoundOnOwn");
            }
            var selected = wait.SelectedIndex;
            loadingRows = true;
            try
            {
                var opts = FallBackOptions();
                wait.Items.Clear();
                wait.Items.AddRange(opts);
                wait.Width = Math.Max(150, opts.Max(o => TextRenderer.MeasureText(o, wait.Font).Width) + 30);
                if (selected >= 0 && selected < wait.Items.Count)
                {
                    wait.SelectedIndex = selected;
                }
            }
            finally
            {
                loadingRows = false;
            }
        });
        ShowMainFields();
        return LocalizedPage("Settings_Group_Models", parts.ToArray());
    }

    // A use's status shows on its row's own line, in place of the
    // explanation while there's something to say, so its controls keep the
    // right-hand side to themselves.
    private static SettingsRow Said(Label status, SettingsRow row, Color? color = null)
    {
        var explanation = row.Explanation!;
        var usual = explanation.Text;
        status.TextChanged += (_, _) =>
        {
            explanation.Text = status.Text.Length > 0 ? status.Text : usual;
            explanation.ForeColor = status.Text.Length > 0 ? color ?? DarkTheme.Accent : DarkTheme.Muted;
        };
        return row;
    }

    private SettingsSwitch? loadIntoVramSwitch;
    private ApiSpendingPanel? apiSpending;

    // This PC's model picks a profile; a provider's needs a model name.
    private void ShowMainFields()
    {
        var local = (mainSource.SelectedItem as Source)?.ProviderId is null;
        modelProfileCombo.Visible = local;
        mainModelBox.Visible = !local;
    }

    // Each use's list: its "none" choice, then every provider added.
    private static void FillSources(ComboBox combo, string none, IEnumerable<ManaProvider> providers, string? selected)
    {
        var choices = providers.Select(p => new Source(p.Id, p.Label)).Prepend(new Source(null, none)).ToList();
        combo.Items.Clear();
        combo.Items.AddRange(choices.ToArray<object>());
        combo.SelectedIndex = Math.Max(0, choices.FindIndex(c => c.ProviderId == selected));
        combo.Width = Math.Max(190, choices.Max(c => TextRenderer.MeasureText(c.Label, combo.Font).Width) + 30);
    }

    private async Task SwitchMainModelAsync()
    {
        var source = mainSource.SelectedItem as Source;
        try
        {
            if (source?.ProviderId is { } providerId)
            {
                if (mainModelBox.Text.Trim().Length == 0)
                {
                    mainStatus.Text = UiLocalization.Get("Settings_Models_TypeModelNameFirst");
                    return;
                }
                await backendClient.SetMainModelAsync(providerId, mainModelBox.Text.Trim());
            }
            else
            {
                await backendClient.SetMainModelAsync(null, "");
                if (modelProfileCombo.SelectedItem is string profile && profile != modelStatus?.ActiveProfile)
                {
                    await backendClient.SetActiveProfileAsync(profile);
                }
            }
            mainStatus.Text = UiLocalization.Get("Settings_Models_Switched");
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            mainStatus.Text = BackendError.Describe(ex);
            return;
        }
        await RefreshModelTabAsync();
    }

    // Saved as it's picked. Picking a provider where it was off asks first:
    // a failed reply's chat goes to it.
    private async Task SaveFallbackAsync(bool askFirst)
    {
        if (modelStatus is null)
        {
            return;
        }
        var providerId = (fallbackSource.SelectedItem as Source)?.ProviderId;
        if (providerId is not null && fallbackModelBox.Text.Trim().Length == 0)
        {
            fallbackStatus.Text = UiLocalization.Get("Settings_Models_TypeModelToUse");
            fallbackModelBox.Focus();
            return;
        }
        if (askFirst && providerId is not null && !modelStatus.Fallback.Enabled
            && MessageBox.Show(FindForm(), UiLocalization.Format("Settings_Models_FallbackConfirmFormat", fallbackSource.Text), UiLocalization.Get("Settings_Models_CloudFallback"), MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
        {
            await RefreshModelTabAsync();
            return;
        }
        try
        {
            await backendClient.SetCloudFallbackProviderAsync(providerId, fallbackModelBox.Text.Trim(), FallbackWaits[Math.Max(0, fallbackWait.SelectedIndex)]);
            fallbackStatus.Text = "";
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            fallbackStatus.Text = BackendError.Describe(ex);
            return;
        }
        await RefreshModelTabAsync();
    }

    private async Task SaveEscalationAsync()
    {
        var providerId = (escalationSource.SelectedItem as Source)?.ProviderId;
        if (providerId is not null
            && MessageBox.Show(FindForm(), UiLocalization.Format("Settings_Models_EscalationConfirmFormat", escalationSource.Text), UiLocalization.Get("Settings_Models_Escalation"), MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
        {
            await RefreshModelTabAsync();
            return;
        }
        try
        {
            await backendClient.SetEscalationAsync(providerId is not null, null, providerId);
            escalationStatus.Text = "";
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            escalationStatus.Text = BackendError.Describe(ex);
            return;
        }
        await RefreshModelTabAsync();
    }

    // #1441: the first and second tier saved together, in order.
    private async Task SaveEscalationModelsAsync()
    {
        var models = new[] { escalationFirst, escalationSecond }
            .Select(c => c.SelectedItem as string)
            .Where(m => m is not null && m != NoFirstModel && m != NoSecondModel)
            .Select(m => m!)
            .ToList();
        try
        {
            await backendClient.SetEscalationAsync(true, null, null, models);
            escalationStatus.Text = "";
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            escalationStatus.Text = BackendError.Describe(ex);
            return;
        }
        await RefreshModelTabAsync();
    }

    // #1441: the models to price: ones she used without a price, then ones I priced.
    private async Task RefreshPricesAsync()
    {
        try
        {
            prices = await backendClient.GetPricesAsync();
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            pricesStatus.Text = $"Couldn't load the prices: {BackendError.Describe(ex)}";
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        var keep = priceModel.SelectedItem as string;
        var models = prices.Unpriced.Concat(prices.Set.Keys.Order()).Distinct().ToList();
        priceModel.Items.Clear();
        priceModel.Items.AddRange(models.ToArray<object>());
        priceModel.SelectedIndex = models.Count == 0 ? -1 : Math.Max(0, models.IndexOf(keep ?? ""));
        if (models.Count > 0)
        {
            priceModel.Width = Math.Max(190, models.Max(m => TextRenderer.MeasureText(m, priceModel.Font).Width) + 30);
        }
        if (pricesRow is not null)
        {
            pricesRow.Visible = models.Count > 0; // nothing she used needs one
        }
        ShowPrice();
    }

    private void ShowPrice()
    {
        var set = priceModel.SelectedItem is string model && prices.Set.TryGetValue(model, out var price) ? price : null;
        priceIn.Text = set is null ? "" : set.Miss.ToString(System.Globalization.CultureInfo.InvariantCulture);
        priceOut.Text = set is null ? "" : set.Out.ToString(System.Globalization.CultureInfo.InvariantCulture);
        priceRemove.Visible = set is not null;
        pricesStatus.Text = priceModel.SelectedItem is string m && set is null && prices.Unpriced.Contains(m)
            ? UiLocalization.Format("Settings_Models_UnpricedFormat", m)
            : "";
    }

    private async Task SavePriceAsync()
    {
        if (priceModel.SelectedItem is not string model)
        {
            return;
        }
        static double? Usd(string text) =>
            double.TryParse(text.Trim().TrimStart('$'), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v) && v >= 0 ? v : null;
        if (Usd(priceIn.Text) is not { } input || Usd(priceOut.Text) is not { } output)
        {
            pricesStatus.Text = UiLocalization.Get("Settings_Models_EnterBothPrices");
            return;
        }
        try
        {
            await backendClient.SetPriceAsync(model, input, output);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            pricesStatus.Text = BackendError.Describe(ex);
            return;
        }
        await RefreshPricesAsync();
        pricesStatus.Text = UiLocalization.Format("Settings_Models_SavedPricesFormat", model);
        await (apiSpending?.ReloadAsync() ?? Task.CompletedTask);
    }

    private async Task RemovePriceAsync()
    {
        if (priceModel.SelectedItem is not string model)
        {
            return;
        }
        try
        {
            await backendClient.SetPriceAsync(model, null, null);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            pricesStatus.Text = BackendError.Describe(ex);
            return;
        }
        await RefreshPricesAsync();
    }

    // Beside a picked model: how it has done at escalation.
    private string ModelSaid(ComboBox combo) =>
        combo.SelectedItem is string model && model != NoFirstModel && model != NoSecondModel ? EscalationSaid(model, escalationNow?.Stats ?? []) : "";

    internal static string EscalationSaid(string model, IReadOnlyList<ManaEscalationStat> stats)
    {
        var stat = stats.FirstOrDefault(s => s.Model == model);
        if (stat is null || stat.Runs == 0)
        {
            return UiLocalization.Get("Settings_Models_NotRunYet");
        }
        var issueWord = UiLocalization.Get(stat.Runs == 1 ? "Settings_Models_IssueSingular" : "Settings_Models_IssuePlural");
        var fixedText = UiLocalization.Format("Settings_Models_EscalationFixedFormat", stat.Passed, stat.Runs, issueWord);
        return stat.Usd is { } usd
            ? UiLocalization.Format("Settings_Models_EscalationCostFormat", fixedText, (usd / stat.Runs).ToString("0.00", System.Globalization.CultureInfo.InvariantCulture))
            : UiLocalization.Format("Settings_Models_EscalationCostUnknownFormat", fixedText);
    }

    // The provider's models, keeping the ones it tries even when the list
    // can't be read.
    private async Task FillEscalationModelsAsync(ManaEscalationSettings escalation)
    {
        IReadOnlyList<string> listed = [];
        var on = escalation.Enabled && escalation.ProviderId is not null && !escalation.LocalOnly;
        if (on)
        {
            try
            {
                listed = await backendClient.GetProviderModelsAsync(escalation.ProviderId!);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                escalationStatus.Text = $"Couldn't read its models: {BackendError.Describe(ex)}";
            }
        }
        if (IsDisposed)
        {
            return;
        }
        var models = escalation.Models.Concat(listed).Distinct().ToList();
        void Fill(ComboBox combo, string none, string? picked)
        {
            combo.Items.Clear();
            combo.Items.Add(none);
            combo.Items.AddRange(models.ToArray<object>());
            combo.SelectedItem = picked is not null && models.Contains(picked) ? picked : none;
            combo.Width = Math.Max(190, combo.Items.Cast<object>().Max(i => TextRenderer.MeasureText(i.ToString(), combo.Font).Width) + 30);
        }
        loadingRows = true;
        try
        {
            Fill(escalationFirst, NoFirstModel, escalation.Models.ElementAtOrDefault(0));
            Fill(escalationSecond, NoSecondModel, escalation.Models.ElementAtOrDefault(1));
        }
        finally
        {
            loadingRows = false;
        }
        escalationFirstSaid.Text = ModelSaid(escalationFirst);
        escalationSecondSaid.Text = ModelSaid(escalationSecond);
        foreach (var row in new[] { escalationFirstRow, escalationSecondRow })
        {
            if (row is not null)
            {
                row.Visible = on;
            }
        }
    }

    private async Task PickVisionAsync(TextBox target)
    {
        using var dialog = new OpenFileDialog { Filter = "GGUF models (*.gguf)|*.gguf", CheckFileExists = true };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        target.Text = dialog.FileName;
        await SaveVisionSettingsAsync();
    }

    private async Task SwitchCodingModeAsync()
    {
        if (loadingCodingMode)
        {
            return;
        }
        try
        {
            if (codingModeCheck.Checked)
            {
                await backendClient.StartCodingSessionAsync();
            }
            else
            {
                await backendClient.StopCodingSessionAsync();
            }
        }
        catch (Exception ex)
        {
            codingModeStatus.Text = $"Couldn't switch it: {BackendError.Describe(ex)}";
            return;
        }
        await RefreshCodingModeAsync();
    }


    private static GroupBox NewGroup(string title)
    {
        var group = new GroupBox { Text = title, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(8), Margin = new Padding(8), BackColor = DarkTheme.Background, ForeColor = DarkTheme.Text };
        return group;
    }

    private static void StyleTextBox(TextBox box)
    {
        box.BackColor = DarkTheme.Panel2;
        box.ForeColor = DarkTheme.Text;
    }




    private async Task SaveLoadIntoVramAsync()
    {
        var loadIntoVram = loadIntoVramSwitch?.Checked == true;
        try
        {
            await backendClient.SetLoadIntoVramAsync(loadIntoVram);
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                loadingRows = true;
                loadIntoVramSwitch!.Checked = !loadIntoVram;
                loadingRows = false;
                MessageBox.Show(this, $"Failed to save the model loading setting: {ex.Message}", "Model", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }

    private async Task BrowseForModelAsync()
    {
        using var dialog = new OpenFileDialog { Filter = "GGUF models (*.gguf)|*.gguf", CheckFileExists = true };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }
        await SetModelPathAsync(dialog.FileName);
    }

    private async Task ScanForModelsAsync()
    {
        ManaGgufScanResult result;
        try
        {
            result = await backendClient.ScanForModelsAsync();
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Scan failed: {ex.Message}", "Model", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        scanResults.ShowEntries(result.Files.Select(f => new RowList.Entry(f, System.IO.Path.GetFileName(f.Path), System.IO.Path.GetDirectoryName(f.Path) ?? "", ModelFitPill(f.Fit)?.Text ?? "")),
            null, "No model files found");
        scanRow!.Visible = true;
        if (result.Truncated)
        {
            MessageBox.Show(this, "The scan hit its time/directory budget and may not have covered everything.", "Model", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    // #625: node-bot's estimateModelFit value -> pill text/color; null
    // (unknown size or hardware) draws no pill rather than guessing.
    internal static (string Text, Color Color)? ModelFitPill(string? fit) => fit switch
    {
        "fits" => ("Fits", DarkTheme.Green),
        "slow" => ("May be slow", DarkTheme.Warn),
        "wont_fit" => ("Won't fit", Color.Firebrick),
        _ => null,
    };



    private async Task SetModelPathAsync(string? path)
    {
        try
        {
            await backendClient.SetModelPathAsync(path);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to set model path: {ex.Message}", "Model", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            await RefreshModelTabAsync();
        }
    }








    private async Task SaveVisionSettingsAsync()
    {
        try
        {
            await backendClient.SetVisionSettingsAsync(visionModelPathBox.Text.Trim(), visionMmprojPathBox.Text.Trim());
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to save vision settings: {ex.Message}", "Model", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            await RefreshModelTabAsync();
        }
    }


    // #693: the group's text -- current build, then the one most relevant
    // thing that happened: an update in progress, a failed update, an
    // automatic rollback, or a finished update.
    internal static string DescribeLlamaBuild(ManaLlamaBuildStatus status)
    {
        var current = status.CurrentBuild is int build
            ? $"Current build: b{build} ({status.CurrentVariant})"
            : $"Current build: unknown. {status.CurrentError}";
        var detail = status.JobState switch
        {
            "running" => $"Updating to {status.JobTag}: {status.JobStep}...",
            "failed" => $"Update to {status.JobTag} failed: {status.JobError}",
            _ when status.LastRollbackFrom is not null =>
                $"Rolled back automatically: {System.IO.Path.GetFileName(status.LastRollbackFrom)} failed to start ({status.LastRollbackReason}).",
            "done" => $"Updated to {status.JobTag}. llama-server restarts on it with the next reply.",
            _ => null,
        };
        return detail is null ? current : current + Environment.NewLine + detail;
    }

    // Returns null when the status couldn't be loaded (or the panel closed).
    private async Task<ManaLlamaBuildStatus?> RefreshLlamaBuildAsync()
    {
        ManaLlamaBuildStatus status;
        try
        {
            status = await backendClient.GetLlamaBuildStatusAsync();
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                llamaBuildLabel.Text = $"Failed to load: {BackendError.Describe(ex)}";
            }
            return null;
        }
        if (IsDisposed)
        {
            return null;
        }
        var running = status.JobState == "running";
        llamaBuildLabel.Text = DescribeLlamaBuild(status) + (llamaCheckNote is null ? "" : Environment.NewLine + llamaCheckNote);
        llamaUpdateButton.Enabled = llamaUpdateAvailable && !running;
        llamaRollbackButton.Enabled = status.Previous is not null && !running;
        return status;
    }

    private async Task CheckLlamaBuildAsync()
    {
        llamaBuildLabel.Text = "Checking GitHub for a newer llama.cpp build...";
        ManaLlamaBuildCheck check;
        try
        {
            check = await backendClient.CheckLlamaBuildUpdateAsync();
        }
        catch (Exception ex)
        {
            check = new ManaLlamaBuildCheck { Error = ex.Message };
        }
        if (IsDisposed)
        {
            return;
        }
        llamaUpdateAvailable = check.UpdateAvailable;
        llamaCheckNote = check.Error is not null
            ? $"Check failed: {check.Error}"
            : check.UpdateAvailable
                ? $"{check.LatestTag} is available." + (check.DigestAvailable ? "" : " It has no published checksum.")
                : $"Up to date (newest is {check.LatestTag}).";
        await RefreshLlamaBuildAsync();
    }

    private async Task UpdateLlamaBuildAsync(bool allowMissingDigest)
    {
        // Against a double click while the request is in flight; restored
        // below whenever this doesn't end up starting an update.
        llamaUpdateButton.Enabled = false;
        ManaLlamaBuildActionResult result;
        try
        {
            result = await backendClient.StartLlamaBuildUpdateAsync(allowMissingDigest);
        }
        catch (Exception ex)
        {
            result = new ManaLlamaBuildActionResult { Error = ex.Message };
        }
        if (IsDisposed)
        {
            return;
        }
        if (!result.Ok)
        {
            llamaUpdateButton.Enabled = llamaUpdateAvailable;
            if (result.Code == "digest_missing" && !allowMissingDigest)
            {
                var answer = MessageBox.Show(this, $"{result.Error}\n\nInstall it anyway, without checksum verification?", "llama.cpp update", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                if (answer == DialogResult.Yes && !IsDisposed)
                {
                    await UpdateLlamaBuildAsync(allowMissingDigest: true);
                }
                return;
            }
            MessageBox.Show(this, $"Update failed: {result.Error}", "llama.cpp update", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        llamaUpdateAvailable = false;
        llamaCheckNote = null;
        // The download/install runs in node-bot's background; poll its job
        // until it settles.
        ManaLlamaBuildStatus? status;
        do
        {
            status = await RefreshLlamaBuildAsync();
            if (status?.JobState != "running")
            {
                break;
            }
            await Task.Delay(1500);
        } while (!IsDisposed);
    }

    private async Task RollBackLlamaBuildAsync()
    {
        var answer = MessageBox.Show(this, "Switch back to the previous llama.cpp build? llama-server restarts on it with the next reply.", "llama.cpp", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
        if (answer != DialogResult.Yes)
        {
            return;
        }
        ManaLlamaBuildActionResult result;
        try
        {
            result = await backendClient.RollBackLlamaBuildAsync();
        }
        catch (Exception ex)
        {
            result = new ManaLlamaBuildActionResult { Error = ex.Message };
        }
        if (IsDisposed)
        {
            return;
        }
        if (!result.Ok)
        {
            MessageBox.Show(this, $"Roll back failed: {result.Error}", "llama.cpp", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        await RefreshLlamaBuildAsync();
    }

    internal async Task RefreshModelTabAsync()
    {
        ManaModelStatus status;
        ManaEscalationSettings escalation;
        try
        {
            status = await backendClient.GetModelStatusAsync();
            escalation = await backendClient.GetEscalationAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load model status. {ex.Message}");
            if (!IsDisposed)
            {
                mainStatus.Text = UiLocalization.Format("Common_CouldnLoadFormat", BackendError.Describe(ex));
            }
            return;
        }
        await (providersPanel?.ReloadAsync() ?? Task.CompletedTask);
        if (IsDisposed)
        {
            return;
        }
        modelStatus = status;
        var providers = providersPanel?.Providers ?? [];
        loadingRows = true;
        try
        {
            modelProfileCombo.Items.Clear();
            foreach (var key in status.Profiles.Keys)
            {
                modelProfileCombo.Items.Add(key);
            }
            if (status.ActiveProfile is not null && modelProfileCombo.Items.Contains(status.ActiveProfile))
            {
                modelProfileCombo.SelectedItem = status.ActiveProfile;
            }
            FillSources(mainSource, UiLocalization.Get("Settings_Models_ThisPcModel"), providers, status.BrainType == "openai_compatible" ? status.BrainProviderId : null);
            mainModelBox.Text = status.BrainModel;
            FillSources(fallbackSource, UiLocalization.Get("Common_Off"), providers, status.Fallback.Enabled ? status.Fallback.ProviderId : null);
            fallbackModelBox.Text = status.Fallback.Model;
            fallbackWait.SelectedIndex = Array.IndexOf(FallbackWaits, status.Fallback.TimeoutSeconds) is var wait and >= 0 ? wait : 3;
            FillSources(escalationSource, UiLocalization.Get("Common_Off"), providers, escalation.Enabled ? escalation.ProviderId : null);
            if (loadIntoVramSwitch is not null)
            {
                loadIntoVramSwitch.Checked = status.LoadIntoVram;
            }
        }
        finally
        {
            loadingRows = false;
        }
        ShowMainFields();
        // #625: the hardware-based suggestion, while it's this PC's model.
        mainStatus.Text = status.BrainType != "openai_compatible" && status.RecommendedProfile is { } suggested && suggested != status.ActiveProfile
            ? UiLocalization.Format("Settings_Models_SuggestedFormat", suggested)
            : "";
        selectedModelLabel.Text = string.IsNullOrEmpty(status.SelectedModelPath) ? UiLocalization.Get("Settings_Models_FoundOnOwn") : System.IO.Path.GetFileName(status.SelectedModelPath);
        railTips.SetToolTip(selectedModelLabel, status.SelectedModelPath ?? "");
        fallbackSource.Enabled = fallbackModelBox.Enabled = !status.LocalOnly;
        fallbackStatus.Text = status.LocalOnly ? UiLocalization.Get("Settings_Models_OffLocalOnly")
            : status.Fallback.Enabled && !status.Fallback.Active ? UiLocalization.Get("Settings_Models_CantReachNow")
            : "";
        escalationSource.Enabled = !escalation.LocalOnly;
        escalationNow = escalation;
        escalationStatus.Text = escalation.LocalOnly ? UiLocalization.Get("Settings_Models_OffLocalOnly")
            : providers.Count == 0 ? UiLocalization.Get("Settings_Models_AddProviderAbove")
            : !escalation.Enabled || escalation.ProviderId is null ? ""
            : escalation.Models.Count == 0 ? UiLocalization.Get("Settings_Models_PickFirstTier")
            : "";
        await FillEscalationModelsAsync(escalation);
        visionModelPathBox.Text = status.VisionModelPath;
        visionMmprojPathBox.Text = status.VisionMmprojPath;
        await (apiSpending?.ReloadAsync() ?? Task.CompletedTask);
        await RefreshPricesAsync();
    }

    // #569: TOTP secret enrollment has no API endpoint at all
    // (mobile-routes.js reads MOBILE_TOTP_SECRET straight from the
    // environment) -- this tab covers pairing-code generation and device
    // management only, matching what the backend actually exposes.

    private async Task GeneratePairingCodeAsync()
    {
        (string Code, long ExpiresAtMs) result;
        try
        {
            result = await backendClient.RequestPairingCodeAsync();
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to generate a pairing code: {ex.Message}", "Generate Pairing Code", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        var expiresAt = DateTimeOffset.FromUnixTimeMilliseconds(result.ExpiresAtMs).ToLocalTime();
        pairingLabel.ForeColor = DarkTheme.Text;
        pairingLabel.Text = $"Code {result.Code}: type it into the Mana app before {expiresAt:t}";
    }

    private async Task RotateDeviceTokenAsync(ManaMobileDevice device)
    {
        var (id, name) = (device.Id, device.Name);
        var confirmed = MessageBox.Show(
            this,
            $"Rotate the token for \"{name}\"? The device will need to be re-paired with the new token.",
            "Rotate Token",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }

        string? token;
        try
        {
            token = await backendClient.RotateMobileDeviceTokenAsync(id);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to rotate token: {ex.Message}", "Rotate Token", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (IsDisposed || token is null)
        {
            return;
        }
        using (var reveal = new MobileTokenRevealDialog(name, token))
        {
            reveal.ShowDialog(this);
        }
        if (!IsDisposed)
        {
            await RefreshMobileDevicesAsync();
        }
    }

    private async Task RevokeDeviceAsync(ManaMobileDevice device)
    {
        var (id, name) = (device.Id, device.Name);
        var confirmed = MessageBox.Show(
            this,
            $"Revoke \"{name}\"? It will no longer be able to reach Mana.",
            "Revoke Device",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }

        try
        {
            await backendClient.RevokeMobileDeviceAsync(id);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to revoke mobile device '{id}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMobileDevicesAsync();
        }
    }

    private async Task RefreshMobileDevicesAsync()
    {
        System.Collections.Generic.IReadOnlyList<ManaMobileDevice> devices;
        try
        {
            devices = await backendClient.GetMobileDevicesAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load mobile devices. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(mobileDevicesList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        var now = DateTimeOffset.Now;
        var satelliteTag = UiLocalization.Get("Settings_Connections_Satellite_DeviceTag");
        mobileDevicesList.ShowEntries(devices.Select(d => new RowList.Entry(
                d,
                d.Name,
                d.LastSeenAt is { } seen ? $"Last seen {UpdatedText(seen, now)}" : "Not seen yet",
                d.Revoked ? "Revoked" : "Active",
                Tag: string.Equals(d.DeviceType, "satellite", StringComparison.OrdinalIgnoreCase) ? satelliteTag : null)),
            null, "No phones paired yet");
    }

    internal void RefreshSatelliteStatus()
    {
        var settings = ManaSettingsStore.Load();
        var paired = settings.IsSatelliteConfigured;
        satelliteStatusLabel.ForeColor = paired ? DarkTheme.Text : DarkTheme.Muted;
        satelliteStatusLabel.Text = paired
            ? UiLocalization.Format(
                "Settings_Connections_Satellite_PairedFormat",
                settings.BackendBaseUrl,
                settings.SatelliteDeviceName ?? settings.SatelliteDeviceId ?? Environment.MachineName)
            : UiLocalization.Get("Settings_Connections_Satellite_NotPaired");
        if (satelliteTestButton is not null) satelliteTestButton.Enabled = paired;
        if (satelliteClaimButton is not null) satelliteClaimButton.Enabled = paired;
        if (satelliteDisconnectButton is not null) satelliteDisconnectButton.Enabled = paired;
    }

    private async Task PairSatelliteAsync()
    {
        var current = ManaSettingsStore.Load();
        var initialUrl = SatelliteUrlPolicy.IsRemoteUrl(current.BackendBaseUrl) ? current.BackendBaseUrl : current.SatelliteHomeUrl;
        using var dialog = new PairSatelliteDialog(initialUrl, current.SatelliteDeviceName);
        if (dialog.ShowDialog(this) != DialogResult.OK || dialog.PairingResult is not { } paired)
        {
            return;
        }
        var latest = ManaSettingsStore.Load();
        latest.BackendBaseUrl = dialog.ServerUrl;
        latest.SatelliteDeviceToken = paired.Token;
        latest.SatelliteDeviceId = paired.DeviceId;
        latest.SatelliteDeviceName = paired.DeviceName;
        var check = SatelliteUrlPolicy.Validate(dialog.ServerUrl);
        if (check.IsHomeNetwork || check.IsTailscale)
        {
            latest.SatelliteHomeUrl = dialog.ServerUrl;
        }
        else if (check.IsHttps)
        {
            latest.SatelliteAwayUrl = dialog.ServerUrl;
        }
        latest.Save();
        if (!IsDisposed)
        {
            RefreshSatelliteStatus();
        }
    }

    private async Task TestSatelliteConnectionAsync()
    {
        var settings = ManaSettingsStore.Load();
        var check = SatelliteUrlPolicy.Validate(settings.BackendBaseUrl);
        if (!check.IsValid || check.NormalizedUrl is null)
        {
            satelliteStatusLabel.ForeColor = Color.IndianRed;
            satelliteStatusLabel.Text = check.ErrorKey is not null ? UiLocalization.Get(check.ErrorKey) : check.ErrorMessage;
            return;
        }
        satelliteStatusLabel.ForeColor = DarkTheme.Muted;
        satelliteStatusLabel.Text = UiLocalization.Get("Settings_Connections_Satellite_Testing");
        try
        {
            var probeClient = new ManaBackendClient(baseUrl: check.NormalizedUrl, deviceToken: settings.SatelliteDeviceToken);
            var pinged = await probeClient.PingDeviceAsync();
            if (!IsDisposed)
            {
                satelliteStatusLabel.ForeColor = DarkTheme.Green;
                satelliteStatusLabel.Text = UiLocalization.Format(
                    "Settings_Connections_Satellite_ConnectedFormat",
                    pinged?.Name ?? settings.SatelliteDeviceName ?? settings.BackendBaseUrl);
            }
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                satelliteStatusLabel.ForeColor = Color.IndianRed;
                satelliteStatusLabel.Text = UiLocalization.Format("Settings_Connections_FailedFormat", BackendError.Describe(ex));
            }
        }
    }

    private async Task ClaimSatelliteVoiceAsync()
    {
        var settings = ManaSettingsStore.Load();
        try
        {
            var client = settings.IsSatelliteConfigured
                ? new ManaBackendClient(baseUrl: settings.BackendBaseUrl, deviceToken: settings.SatelliteDeviceToken)
                : backendClient;
            var active = await client.ClaimActiveVoiceAsync(
                settings.SatelliteDeviceId,
                settings.SatelliteDeviceName ?? Environment.MachineName,
                "manual");
            if (!IsDisposed)
            {
                satelliteStatusLabel.ForeColor = DarkTheme.Green;
                satelliteStatusLabel.Text = UiLocalization.Format(
                    "Settings_Connections_Satellite_VoiceClaimedFormat",
                    active?.DeviceName ?? settings.SatelliteDeviceName ?? Environment.MachineName);
            }
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                satelliteStatusLabel.ForeColor = Color.IndianRed;
                satelliteStatusLabel.Text = UiLocalization.Format("Settings_Connections_FailedFormat", BackendError.Describe(ex));
            }
        }
    }

    private void DisconnectSatellite()
    {
        var confirmed = MessageBox.Show(
            this,
            UiLocalization.Get("Settings_Connections_Satellite_DisconnectConfirm"),
            UiLocalization.Get("Settings_Connections_Satellite"),
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Question) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }
        var latest = ManaSettingsStore.Load();
        latest.SatelliteDeviceToken = null;
        latest.SatelliteDeviceId = null;
        latest.SatelliteDeviceName = null;
        latest.BackendBaseUrl = "http://127.0.0.1:5005";
        latest.Save();
        RefreshSatelliteStatus();
        satelliteStatusLabel.Text = UiLocalization.Get("Settings_Connections_Satellite_Disconnected");
    }

    // #568: requires an admin-role API key entered as the Connection
    // tab's admin token (server.js's authMiddleware + requireAdmin) --
    // distinct from the MANA_ADMIN_SECRET value the memory-facts/skills/
    // approvals tabs above check for, since /admin/accounts uses a
    // different gate. A missing/wrong token surfaces the same
    // ShowLoadFailure placeholder those tabs already use.

    private async Task CreateAccountAsync()
    {
        using var dialog = new CreateAccountDialog();
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        string apiKey;
        try
        {
            apiKey = await backendClient.CreateAccountAsync(dialog.Email, dialog.Role);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to create account: {ex.Message}", "Create Account", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (IsDisposed)
        {
            return;
        }
        using (var reveal = new ApiKeyRevealDialog(dialog.Email, apiKey))
        {
            reveal.ShowDialog(this);
        }
        if (!IsDisposed)
        {
            await RefreshAccountsAsync();
        }
    }

    private async Task DeleteAccountAsync(ManaAccount account)
    {
        var (userId, email) = (account.UserId, account.Email);
        var confirmed = MessageBox.Show(
            this,
            $"Revoke account \"{email}\"? This cannot be undone.",
            "Revoke Account",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning) == DialogResult.Yes;
        if (!confirmed)
        {
            return;
        }

        try
        {
            await backendClient.DeleteAccountAsync(userId);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to revoke account '{userId}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshAccountsAsync();
        }
    }

    private async Task RefreshAccountsAsync()
    {
        System.Collections.Generic.IReadOnlyList<ManaAccount> accounts;
        try
        {
            accounts = await backendClient.GetAccountsAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load accounts. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(accountsList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        accountsList.ShowEntries(accounts.Select(a => new RowList.Entry(a, a.Email, "", a.Role)), null, "No accounts yet");
    }

    // #950 (#906): the email and calendar accounts Mana reads, through
    // node-bot's /mail-calendar. I type my own app passwords here; node-bot
    // saves them DPAPI-encrypted and never sends them back, so a blank
    // password or calendar address keeps the saved one.
    // docs/mail_calendar_setup.md has the steps per provider.
    private readonly TextBox mailHostBox = new SettingsField() { Width = 260, PlaceholderText = "imap.gmail.com" };
    private readonly TextBox mailPortBox = new SettingsField() { Width = 60 };
    private readonly TextBox mailUserBox = new SettingsField() { Width = 260 };
    private readonly TextBox mailPasswordBox = new SettingsField() { Width = 260, UseSystemPasswordChar = true };
    private readonly TextBox mailMailboxBox = new SettingsField() { Width = 260 };
    private readonly Label mailStatusLabel = new() { AutoSize = true, MaximumSize = new Size(520, 0) };
    private readonly TextBox calendarUrlBox = new SettingsField() { Width = 420 };
    private readonly TextBox calendarUserBox = new SettingsField() { Width = 260, PlaceholderText = UiLocalization.Get("Settings_Connections_IcalPlaceholder") };
    private readonly TextBox calendarPasswordBox = new SettingsField() { Width = 260, UseSystemPasswordChar = true };
    private readonly Label calendarStatusLabel = new() { AutoSize = true, MaximumSize = new Size(520, 0) };



    private async Task SaveMailCalendarAsync(string kind, object change, Label status, bool test)
    {
        try
        {
            ShowMailCalendar(await backendClient.UpdateMailCalendarAsync(change));
            if (!test || IsDisposed)
            {
                return;
            }
            status.ForeColor = DarkTheme.Muted;
            status.Text = UiLocalization.Get("Settings_Connections_SavedTesting");
            var (ok, error) = await backendClient.TestMailCalendarAsync(kind);
            if (!IsDisposed)
            {
                status.ForeColor = ok ? DarkTheme.Green : Color.Firebrick;
                status.Text = ok ? UiLocalization.Get("Settings_Connections_SavedConnected") : UiLocalization.Format("Settings_Connections_SavedTestFailedFormat", error);
            }
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                status.ForeColor = Color.Firebrick;
                status.Text = UiLocalization.Format("Settings_Connections_FailedFormat", ex.Message);
            }
        }
    }

    private async Task RefreshMailCalendarAsync()
    {
        try
        {
            ShowMailCalendar(await backendClient.GetMailCalendarAsync());
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
            {
                mailStatusLabel.Text = calendarStatusLabel.Text = UiLocalization.Format("Common_FailedToLoadFormat", BackendError.Describe(ex));
            }
        }
    }

    // Fills in what node-bot sends back (never a password or feed address)
    // and says what's set up.
    private void ShowMailCalendar(ManaMailCalendar state)
    {
        if (IsDisposed)
        {
            return;
        }
        var unreadable = UiLocalization.Get("Settings_Connections_Unreadable");
        var savedBlank = UiLocalization.Get("Settings_Connections_SavedBlankKeeps");
        var notSetUp = UiLocalization.Get("Settings_Connections_NotSetUp");
        var email = state.Email;
        mailHostBox.Text = email?.Host ?? "";
        mailPortBox.Text = email is { Port: > 0 } ? email.Port.ToString() : "993";
        mailUserBox.Text = email?.User ?? "";
        mailMailboxBox.Text = email?.Mailbox ?? "INBOX";
        mailPasswordBox.Clear();
        mailPasswordBox.PlaceholderText = email?.PasswordSet == true ? savedBlank : "";
        mailStatusLabel.ForeColor = DarkTheme.Muted;
        mailStatusLabel.Text = email is null ? notSetUp : email.Unreadable ? unreadable : UiLocalization.Format("Settings_Connections_SetUpAccountFormat", email.User, email.Host);

        var calendar = state.Calendar;
        calendarUserBox.Text = calendar?.User ?? "";
        calendarUrlBox.Clear();
        calendarUrlBox.PlaceholderText = calendar is { Unreadable: false } ? savedBlank : "https://...";
        calendarPasswordBox.Clear();
        calendarPasswordBox.PlaceholderText = calendar?.PasswordSet == true ? savedBlank : "";
        calendarStatusLabel.ForeColor = DarkTheme.Muted;
        calendarStatusLabel.Text = calendar is null
            ? notSetUp
            : calendar.Unreadable
                ? unreadable
                : calendar.ReadOnly
                    ? UiLocalization.Format("Settings_Connections_SetUpIcalFormat", calendar.Host)
                    : UiLocalization.Format("Settings_Connections_SetUpAccountFormat", calendar.User, calendar.Host);
    }

    // #567: registration goes through the approval gate server-side, not
    // an immediate write (see RegisterMcpServerAsync's own comment) --
    // this tab has no toggle/edit action, only Add and Delete, matching
    // that: there's nothing here to PATCH, and a pending registration is
    // decided from the existing Approvals tab, not this one.

    private async Task RegisterMcpServerAsync()
    {
        using var dialog = new McpServerDialog();
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        string status;
        try
        {
            status = await backendClient.RegisterMcpServerAsync(dialog.ServerName, dialog.TransportKind, dialog.Command, dialog.Args, dialog.EnvAllowlist, dialog.Url, dialog.AllowedTools);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to register MCP server: {ex.Message}", "Register MCP Server", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            MessageBox.Show(
                this,
                status == "pending" ? "Registered. It waits for your OK in Waiting for you first." : $"Registration status: {status}",
                "Register MCP Server",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information);
            await RefreshMcpServersAsync();
        }
    }

    private async Task DeleteMcpServerAsync(ManaMcpServer server)
    {
        var id = server.Id;
        try
        {
            await backendClient.DeleteMcpServerAsync(id);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to remove MCP server '{id}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshMcpServersAsync();
        }
    }

    private async Task RefreshMcpServersAsync()
    {
        System.Collections.Generic.IReadOnlyList<ManaMcpServer> servers;
        try
        {
            servers = await backendClient.GetMcpServersAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load MCP servers. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(mcpServersList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        mcpServersList.ShowEntries(servers.Select(m => new RowList.Entry(m, m.Name, m.TransportSummary, m.AllowedTools)), null, UiLocalization.Get("Settings_Connections_NoMcpServers"));
    }

    // #566: PATCH /hooks/:id only settles `enabled` (pause/resume) --
    // matches node-bot's own narrow scope for that route (hooks-store.js's
    // setRuleEnabled), so this tab's checkbox is the one edit action, same
    // shape as the Plugins tab's own enable/disable toggle above.
    // #1426 stage 2: Advanced as one page of rows, last in the sidebar under
    // More -- where her backend is, her hooks, the backend's log, how long
    // things take, and the tools for working on Mana herself. A line at the
    // top says what's here.
    internal RowList HooksList => hooksList; // tests

    private TabPage BuildAdvancedPage()
    {
        // #565: read straight from ManaSettingsStore, and read again only at
        // the next start, so these say so.
        var settings = ManaSettingsStore.Load();
        var urlBox = new TextBox { Text = settings.BackendBaseUrl, AccessibleName = UiLocalization.Get("Settings_Advanced_BackendAddress") };
        var tokenBox = new TextBox
        {
            Text = settings.AdminToken ?? "",
            UseSystemPasswordChar = true,
            AccessibleName = UiLocalization.Get("Settings_Advanced_AdminToken"),
            PlaceholderText = UiLocalization.Get("Settings_Advanced_AdminToken_Placeholder"),
        };
        var backendStatus = SettingsRows.Status();
        var save = ActionButton("Common_Save", () =>
        {
            var url = urlBox.Text.Trim();
            // A malformed value would throw on the next launch (the client's
            // constructor does new Uri with no try), so it's refused here.
            if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || (parsed.Scheme != "http" && parsed.Scheme != "https"))
            {
                backendStatus.ForeColor = Color.IndianRed;
                backendStatus.Text = UiLocalization.Get("Settings_Advanced_UrlErr");
                return;
            }
            var latest = ManaSettingsStore.Load();
            latest.BackendBaseUrl = url;
            latest.AdminToken = string.IsNullOrWhiteSpace(tokenBox.Text) ? null : tokenBox.Text.Trim();
            latest.Save();
            backendStatus.ForeColor = DarkTheme.Muted;
            backendStatus.Text = UiLocalization.Get("Settings_Advanced_SavedNextStart");
        });

        // #566: a hook's one edit is on or off, beside Delete.
        hooksList.ActionsFor = value => value is ManaHookRule hook
            ? [new(hook.Enabled ? "" : "", UiLocalization.Get(hook.Enabled ? "Settings_Connections_TurnOff" : "Settings_Connections_TurnOn"), () => SetHookAsync(hook, !hook.Enabled)), new("", UiLocalization.Get("Common_Delete"), () => DeleteHookAsync(hook))]
            : [];

        // #582: the backend's own output, while it's in view.
        logsTextBox.Dock = DockStyle.None;
        logsTextBox.Height = 260;
        logsTextBox.BorderStyle = BorderStyle.None;
        logsTextBox.BackColor = DarkTheme.Panel;
        logsTextBox.ForeColor = DarkTheme.Text;
        logsTextBox.Font = new Font("Consolas", 9f);
        RefreshLogsTab();
        // Only while it's in view: Settings lives as long as the app (#1119).
        logRefreshTimer.Tick += (_, _) =>
        {
            if (logsTextBox.Visible)
            {
                RefreshLogsTab();
            }
        };
        logRefreshTimer.Start();

        perfSummaryLabel.ForeColor = DarkTheme.Muted;
        perfSummaryLabel.BackColor = Color.Transparent;
        perfSummaryLabel.Margin = new Padding(0, 2, 0, 6);

        var warning = NoteLabel("Settings_Advanced_Warning");
        warning.ForeColor = DarkTheme.Warn;
        onLanguageChanged.Add(() =>
        {
            urlBox.AccessibleName = UiLocalization.Get("Settings_Advanced_BackendAddress");
            tokenBox.AccessibleName = UiLocalization.Get("Settings_Advanced_AdminToken");
            tokenBox.PlaceholderText = UiLocalization.Get("Settings_Advanced_AdminToken_Placeholder");
        });
        return LocalizedPage("Settings_Group_Advanced",
            warning,
            SectionLabel("Settings_Advanced_Section_Backend"),
            LocalizedRow("Settings_Advanced_BackendAddress", "Settings_Advanced_BackendAddress_Desc", "url port server backend address",
                SettingsRows.RoundField(urlBox, 300)),
            LocalizedRow("Settings_Advanced_AdminToken", "Settings_Advanced_AdminToken_Desc", "admin token secret key",
                backendStatus, SettingsRows.RoundField(tokenBox, 180), save),
            SectionLabel("Settings_Advanced_Section_Hooks"),
            LocalizedRowBelow("Settings_Advanced_Rules", "Settings_Advanced_Rules_Desc", "hooks rules tool before after",
                SettingsRows.RoundPanel(hooksList), SettingsRows.Line(ActionButton("Settings_Advanced_AddEllipsis", () => _ = AddHookAsync()))),
            SectionLabel("Settings_Advanced_Section_Logs"),
            LocalizedRowBelow("Settings_Advanced_BackendLog", "Settings_Advanced_BackendLog_Desc", "logs output console debug",
                SettingsRows.RoundPanel(logsTextBox)),
            SectionLabel("Settings_Advanced_Section_Timings"),
            LocalizedRowBelow("Settings_Advanced_Timings", "Settings_Advanced_Timings_Desc", "performance perf speed timings uptime memory",
                perfSummaryLabel, SettingsRows.RoundPanel(perfOperationsList)),
            SectionLabel("Settings_Advanced_Section_Developer"),
            LocalizedRow("Settings_Advanced_ProjectFolder", "Settings_Advanced_ProjectFolder_Desc", "project folder repo source",
                ActionButton("Common_Open", () => Process.Start(new ProcessStartInfo { FileName = ManaApplicationContext.FindRootDirectory(), UseShellExecute = true }))),
            LocalizedRow("Settings_Advanced_RevertPr", "Settings_Advanced_RevertPr_Desc", "revert pr undo merge",
                ActionButton("Settings_Advanced_RevertButton", () => RevertMergedPr?.Invoke())));
    }

    private async Task SetHookAsync(ManaHookRule hook, bool enabled)
    {
        try
        {
            await backendClient.SetHookEnabledAsync(hook.Id, enabled);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to toggle hook '{hook.Id}'. {ex.Message}");
            return;
        }
        await RefreshHooksAsync();
    }



    private async Task AddHookAsync()
    {
        using var dialog = new HookRuleDialog();
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        try
        {
            await backendClient.CreateHookAsync(dialog.Phase, dialog.Action, dialog.ToolName, dialog.PathContains, dialog.Command, dialog.Args, dialog.Reason);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"Failed to add hook rule: {ex.Message}", "Add Hook Rule", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!IsDisposed)
        {
            await RefreshHooksAsync();
        }
    }

    private async Task DeleteHookAsync(ManaHookRule hook)
    {
        var id = hook.Id;
        try
        {
            await backendClient.DeleteHookAsync(id);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to delete hook '{id}'. {ex.Message}");
            return;
        }
        if (!IsDisposed)
        {
            await RefreshHooksAsync();
        }
    }

    private async Task RefreshHooksAsync()
    {
        System.Collections.Generic.IReadOnlyList<ManaHookRule> hooks;
        try
        {
            hooks = await backendClient.GetHooksAsync();
        }
        catch (Exception ex)
        {
            Console.WriteLine($"SettingsPanel: failed to load hooks. {ex.Message}");
            if (!IsDisposed)
            {
                ShowLoadFailure(hooksList, BackendError.Describe(ex));
            }
            return;
        }
        if (IsDisposed)
        {
            return;
        }

        var onText = UiLocalization.Get("Common_On");
        var offText = UiLocalization.Get("Common_Off");
        var okSuffix = UiLocalization.Get("Settings_Advanced_HookRunOkSuffix");
        var failSuffix = UiLocalization.Get("Settings_Advanced_HookRunFailSuffix");
        hooksList.ShowEntries(hooks.Select(h => new RowList.Entry(h, h.ToolName,
                $"{h.Phase}, {h.Action}" + (string.IsNullOrEmpty(h.PathContains) ? "" : $", on paths with {h.PathContains}"),
                (h.Enabled ? onText : offText) + h.LastRunOk switch { true => okSuffix, false => failSuffix, null => "" })),
            null, UiLocalization.Get("Settings_Advanced_NoHooks"));
    }

    // #1426 stage 2: Privacy as one page of rows -- local-only mode, her
    // voice clips (moved here from Voice), exporting everything, and
    // deleting: a category at a time, or everything (#1336). Every delete
    // asks you to type what it does first.
    private TabPage BuildPrivacyPage()
    {
        var parts = new List<Control>
        {
            SectionLabel("Settings_Privacy_Section_YourData"),
            // #670: the backend reads it when the launcher next starts it.
            LocalizedSwitchRow("Settings_Privacy_LocalOnly", "Settings_Privacy_LocalOnly_Desc", "offline cloud local only privacy",
                ManaSettingsStore.Load().LocalOnly, on =>
                {
                    var latest = ManaSettingsStore.Load();
                    latest.LocalOnly = on;
                    latest.Save();
                }),
        };
        parts.AddRange(BuildVoiceClipsRows());
        parts.Add(BuildExportRow());
        parts.Add(SectionLabel("Settings_Privacy_Section_Delete"));
        (string Key, string NameKey, string DescKey)[] categories =
        [
            ("voice", "Settings_Privacy_Cat_Voice", "Settings_Privacy_Cat_Voice_Desc"),
            ("chats", "Settings_Privacy_Cat_Chats", "Settings_Privacy_Cat_Chats_Desc"),
            ("memory", "Settings_Privacy_Cat_Memory", "Settings_Privacy_Cat_Memory_Desc"),
            ("vault", "Settings_Privacy_Cat_Vault", "Settings_Privacy_Cat_Vault_Desc"),
            ("cache-logs", "Settings_Privacy_Cat_Cache", "Settings_Privacy_Cat_Cache_Desc"),
        ];
        foreach (var (key, nameKey, descKey) in categories)
        {
            parts.Add(BuildDeleteRow(key, nameKey, descKey));
        }
        parts.Add(BuildDeleteRow(null, "Settings_Privacy_Cat_Everything", "Settings_Privacy_Cat_Everything_Desc"));
        return LocalizedPage("Settings_Group_Privacy", parts.ToArray());
    }

    private SettingsRow BuildExportRow()
    {
        var status = SettingsRows.Status();
        var export = ActionButton("Settings_Privacy_ExportButton", () => { }, "Settings_Privacy_ExportEverything");
        export.Click += async (_, _) =>
        {
            using var saveDialog = new SaveFileDialog
            {
                Title = UiLocalization.Get("Settings_Privacy_ExportDialogTitle"),
                Filter = "ZIP archive (*.zip)|*.zip",
                FileName = $"mana-export-{DateTime.UtcNow:yyyy-MM-dd}.zip",
            };
            if (saveDialog.ShowDialog(this) != DialogResult.OK)
            {
                return;
            }
            export.Enabled = false;
            status.ForeColor = DarkTheme.Muted;
            status.Text = UiLocalization.Get("Settings_Privacy_Exporting");
            try
            {
                var zipBytes = await backendClient.ExportAllDataAsync();
                await File.WriteAllBytesAsync(saveDialog.FileName, zipBytes);
                status.ForeColor = DarkTheme.Green;
                status.Text = UiLocalization.Format("Settings_Privacy_ExportSavedFormat", UiLocalization.FormatNumber(zipBytes.Length / 1024, "N0"));
            }
            catch (Exception ex)
            {
                status.ForeColor = Color.IndianRed;
                status.Text = UiLocalization.Format("Settings_Privacy_ExportFailedFormat", BackendError.Describe(ex));
            }
            finally
            {
                export.Enabled = true;
            }
        };
        return LocalizedRow("Settings_Privacy_ExportEverything", "Settings_Privacy_ExportEverything_Desc", "export backup download zip",
            status, export);
    }

    // key null deletes everything. Either way you type what it does first.
    private SettingsRow BuildDeleteRow(string? key, string nameKey, string descKey)
    {
        var status = SettingsRows.Status();
        var delete = SettingsRows.Action(UiLocalization.Get(key is null ? "Settings_Privacy_DeleteEverythingEllipsis" : "Settings_Privacy_DeleteEllipsis"), () => { });
        delete.ForeColor = Color.IndianRed;
        delete.AccessibleName = key is null
            ? UiLocalization.Get("Settings_Privacy_DeleteEverything")
            : UiLocalization.Format("Settings_Privacy_DeleteCategoryAccessibleFormat", UiLocalization.Get(nameKey));
        onLanguageChanged.Add(() =>
        {
            delete.Text = UiLocalization.Get(key is null ? "Settings_Privacy_DeleteEverythingEllipsis" : "Settings_Privacy_DeleteEllipsis");
            delete.AccessibleName = key is null
                ? UiLocalization.Get("Settings_Privacy_DeleteEverything")
                : UiLocalization.Format("Settings_Privacy_DeleteCategoryAccessibleFormat", UiLocalization.Get(nameKey));
        });
        delete.Click += async (_, _) =>
        {
            var expected = key is null ? "delete-everything" : $"delete-{key}";
            var name = UiLocalization.Get(nameKey);
            var targetDesc = key is null ? UiLocalization.Get("Settings_Privacy_DeleteEverythingTarget") : name.ToLowerInvariant();
            using var prompt = new TextPromptDialog(
                key is null ? UiLocalization.Get("Settings_Privacy_DeleteEverything") : UiLocalization.Format("Settings_Privacy_DeleteConfirmTitleFormat", name.ToLowerInvariant()),
                UiLocalization.Format("Settings_Privacy_DeletePromptFormat", expected, targetDesc),
                "");
            if (prompt.ShowDialog(this) != DialogResult.OK)
            {
                return;
            }
            var input = prompt.Value.Trim();
            if (input != expected && !(key is not null && input == "delete-everything"))
            {
                status.ForeColor = DarkTheme.Muted;
                status.Text = UiLocalization.Get("Settings_Privacy_DeleteMismatch");
                return;
            }
            delete.Enabled = false;
            status.ForeColor = DarkTheme.Muted;
            status.Text = UiLocalization.Get("Settings_Privacy_Deleting");
            try
            {
                var done = key is null
                    ? await backendClient.DeleteAllDataAsync(input)
                    : await backendClient.DeleteDataCategoryAsync(key, input);
                status.ForeColor = done ? DarkTheme.Green : Color.IndianRed;
                status.Text = done ? (key is null ? "Deleted. Mana is back to a first run" : "Deleted") : "Couldn't delete it";
                if (done && key is null)
                {
                    await RefreshAllAsync();
                }
                else if (done && key == "memory")
                {
                    await RefreshMemoryFactsAsync();
                }
            }
            catch (Exception ex)
            {
                status.ForeColor = Color.IndianRed;
                status.Text = $"Couldn't delete it: {BackendError.Describe(ex)}";
            }
            finally
            {
                delete.Enabled = true;
            }
        };
        return LocalizedRow(nameKey, descKey, $"delete wipe erase {UiLocalization.Get(nameKey).ToLowerInvariant()}", status, delete);
    }

}
