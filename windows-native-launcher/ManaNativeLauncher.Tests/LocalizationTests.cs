using System.Globalization;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

[CollectionDefinition("UiLocalization", DisableParallelization = true)]
public sealed class UiLocalizationCollectionDefinition
{
}

[Collection("UiLocalization")]
public sealed class LocalizationTests
{
    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "windows-native-launcher", "ManaNativeLauncher.csproj")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        throw new DirectoryNotFoundException("Could not locate windows-native-launcher/ManaNativeLauncher.csproj from test base directory.");
    }

    private static Dictionary<string, string> LoadResxEntries(string path)
    {
        var doc = XDocument.Load(path);
        var entries = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var data in doc.Root?.Elements("data") ?? [])
        {
            var name = data.Attribute("name")?.Value;
            var value = data.Element("value")?.Value ?? "";
            if (!string.IsNullOrEmpty(name))
            {
                entries[name] = value;
            }
        }
        return entries;
    }

    [Fact]
    public void JapaneseResx_CoversEveryKeyInEnglishResx_WithNonEmptyValues()
    {
        var resourcesDir = Path.Combine(FindRepoRoot(), "windows-native-launcher", "Resources");
        var enPath = Path.Combine(resourcesDir, "Strings.resx");
        var jaPath = Path.Combine(resourcesDir, "Strings.ja.resx");

        Assert.True(File.Exists(enPath), $"Missing neutral resource file: {enPath}");
        Assert.True(File.Exists(jaPath), $"Missing Japanese resource file: {jaPath}");

        var en = LoadResxEntries(enPath);
        var ja = LoadResxEntries(jaPath);

        Assert.NotEmpty(en);

        var missing = en.Keys.Where(k => !ja.ContainsKey(k)).ToList();
        var empty = en.Keys.Where(k => ja.TryGetValue(k, out var v) && string.IsNullOrWhiteSpace(v)).ToList();

        Assert.True(missing.Count == 0, $"Strings.ja.resx is missing keys: {string.Join(", ", missing)}");
        Assert.True(empty.Count == 0, $"Strings.ja.resx has empty values for keys: {string.Join(", ", empty)}");
    }

    [Fact]
    public void AllReferencedUiLocalizationKeys_ExistInEnglishResx()
    {
        var launcherDir = Path.Combine(FindRepoRoot(), "windows-native-launcher");
        var en = LoadResxEntries(Path.Combine(launcherDir, "Resources", "Strings.resx"));

        var pattern = new Regex(@"(?:UiLocalization\.(?:Get|Format)\(\s*""([A-Za-z0-9_]+)""|""((?:Common|Language|App|Tray|Chat|Settings|Dialog)_[A-Za-z0-9_]+)"")", RegexOptions.Compiled);
        var missing = new List<string>();

        foreach (var file in Directory.GetFiles(launcherDir, "*.cs", SearchOption.TopDirectoryOnly))
        {
            var content = File.ReadAllText(file);
            foreach (Match match in pattern.Matches(content))
            {
                var key = match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value;
                if (!en.ContainsKey(key))
                {
                    missing.Add($"{Path.GetFileName(file)}:{key}");
                }
            }
        }

        Assert.True(missing.Count == 0, $"Referenced UiLocalization keys missing from Strings.resx: {string.Join(", ", missing)}");
    }

    [Theory]
    [InlineData("Settings_WindowTitle")]
    [InlineData("Settings_Group_General")]
    [InlineData("Settings_General_Language")]
    [InlineData("Tray_OpenMana")]
    [InlineData("Chat_NewChat")]
    [InlineData("Dialog_ExportChat_Title")]
    [InlineData("Common_Cancel")]
    [InlineData("Common_Save")]
    public void Get_JapaneseCulture_ReturnsDistinctTranslatedString(string key)
    {
        var en = UiLocalization.Get(key, CultureInfo.InvariantCulture);
        var ja = UiLocalization.Get(key, CultureInfo.GetCultureInfo("ja"));

        Assert.False(string.IsNullOrWhiteSpace(en));
        Assert.False(string.IsNullOrWhiteSpace(ja));
        Assert.NotEqual(key, en);
        Assert.NotEqual(key, ja);
        Assert.NotEqual(en, ja);
    }

    [Theory]
    [InlineData("Settings_WindowTitle", "Settings")]
    [InlineData("Settings_Group_General", "General")]
    [InlineData("Settings_General_Language", "Language")]
    [InlineData("Tray_OpenMana", "Open Mana")]
    [InlineData("Common_Cancel", "Cancel")]
    public void Get_UntranslatedCulture_FallsBackCleanlyToEnglish(string key, string expectedEnglish)
    {
        var french = CultureInfo.GetCultureInfo("fr");
        var value = UiLocalization.Get(key, french);

        Assert.Equal(expectedEnglish, value);
    }

    [Fact]
    public void FormatDate_And_FormatNumber_FollowChosenCulture()
    {
        var date = new DateTimeOffset(2026, 10, 3, 14, 30, 0, TimeSpan.Zero);

        var enDate = UiLocalization.FormatDate(date, CultureInfo.GetCultureInfo("en-US"));
        var jaDate = UiLocalization.FormatDate(date, CultureInfo.GetCultureInfo("ja-JP"));
        Assert.Contains("2026", enDate);
        Assert.Contains("2026", jaDate);
        Assert.NotEqual(enDate, jaDate);

        var enNum = UiLocalization.FormatNumber(1234567, "N0", CultureInfo.GetCultureInfo("en-US"));
        var deNum = UiLocalization.FormatNumber(1234567, "N0", CultureInfo.GetCultureInfo("de-DE"));
        var jaNum = UiLocalization.FormatNumber(1234567, "N0", CultureInfo.GetCultureInfo("ja-JP"));

        Assert.Equal("1,234,567", enNum);
        Assert.Equal("1.234.567", deNum);
        Assert.Equal("1,234,567", jaNum);

        var enDec = UiLocalization.FormatDecimal(12.34, 2, CultureInfo.GetCultureInfo("en-US"));
        var deDec = UiLocalization.FormatDecimal(12.34, 2, CultureInfo.GetCultureInfo("de-DE"));
        Assert.Equal("12.34", enDec);
        Assert.Equal("12,34", deDec);
    }

    [Fact]
    public void ManaSettingsStore_Persists_UiLanguage()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "mana-i18n-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var path = Path.Combine(tempDir, "settings.json");

        try
        {
            var store = new ManaSettingsStore { UiLanguage = "ja" };
            store.Save(path);

            var reloaded = ManaSettingsStore.Load(path);
            Assert.Equal("ja", reloaded.UiLanguage);

            reloaded.UiLanguage = "en";
            reloaded.Save(path);
            Assert.Equal("en", ManaSettingsStore.Load(path).UiLanguage);
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void SettingsPanel_ExposesLanguageSelector_AndSwitchesLive()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "mana-panel-i18n-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var settingsPath = Path.Combine(tempDir, "settings.json");

        try
        {
            UiLocalization.ApplyLanguage("en");
            new ManaSettingsStore { UiLanguage = "en" }.Save(settingsPath);

            var client = new ManaBackendClient();
            using var panel = new SettingsPanel(client, new BackendLogBuffer(), settingsPath: settingsPath);

            var combo = panel.LanguageCombo;
            Assert.Equal("Language", combo.AccessibleName);
            Assert.Equal(UiLocalization.SupportedLanguages.Count, combo.Items.Count);
            Assert.Equal("General", panel.Groups[0].Label);

            var jaIndex = -1;
            for (var i = 0; i < combo.Items.Count; i++)
            {
                if (combo.Items[i]?.ToString() == "日本語")
                {
                    jaIndex = i;
                    break;
                }
            }
            Assert.True(jaIndex >= 0, "Japanese choice not found in LanguageCombo.");

            combo.SelectedIndex = jaIndex;

            Assert.Equal("ja", UiLocalization.CurrentLanguageCode);
            Assert.Equal("ja", ManaSettingsStore.Load(settingsPath).UiLanguage);
            Assert.Equal(UiLocalization.Get("Settings_Group_General", CultureInfo.GetCultureInfo("ja")), panel.Groups[0].Label);
            Assert.Equal(UiLocalization.Get("Settings_General_Language", CultureInfo.GetCultureInfo("ja")), combo.AccessibleName);
        }
        finally
        {
            UiLocalization.ApplyLanguage("en");
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }
}
