# Windows Native Launcher Localization

The Windows native launcher (`windows-native-launcher`) uses standard .NET `.resx` resource files managed by [`UiLocalization`](../windows-native-launcher/UiLocalization.cs).

## Resource Files

- `windows-native-launcher/Resources/Strings.resx`: Neutral English fallback strings (embedded in `Mana.NativeLauncher.Resources.Strings`).
- `windows-native-launcher/Resources/Strings.<culture>.resx`: Culture-specific translations (for example, `Strings.ja.resx` for Japanese).

Missing or empty keys in a satellite `.resx` file automatically fall back to `Strings.resx`.

## Adding a New Language

1. Copy `windows-native-launcher/Resources/Strings.resx` to `windows-native-launcher/Resources/Strings.<code >.resx` (for example, `Strings.fr.resx` or `Strings.zh-Hans.resx`).
2. Translate every `<data><value>...</value></data>` entry while preserving format placeholders (`{0}`, `{1}`, etc.) and XML escaping (`&amp;`).
3. Register the language in `UiLocalization.SupportedLanguages` and `UiLocalization.ResolveLanguage` in `windows-native-launcher/UiLocalization.cs`.
4. Add completeness tests in `windows-native-launcher/ManaNativeLauncher.Tests/LocalizationTests.cs` verifying 100% key parity with `Strings.resx`.

## Testing Another Culture

- **In the app**: Open **Settings → General → Language** and choose **日本語** (or another supported language). The preference is persisted as `UiLanguage` in `%LOCALAPPDATA%\Mana\native-launcher-settings.json` and applied at startup in `Program.cs`.
- **In unit tests**: Prefer non-mutating overloads such as `UiLocalization.Get(key, CultureInfo.GetCultureInfo("ja"))`, `UiLocalization.FormatDate(dt, culture)`, and `UiLocalization.FormatNumber(value, "N0", culture)`. Any test that calls `UiLocalization.ApplyLanguage(...)` must run in `[Collection("UiLocalization")]` and restore `UiLocalization.ApplyLanguage("en")` in a `finally` block.
