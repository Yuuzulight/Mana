using System;
using System.Collections.Generic;
using System.Globalization;
using System.Resources;
using System.Threading;

namespace Mana.NativeLauncher;

internal sealed record UiLanguageOption(string Code, string DisplayName);

// #1335: Central localization manager and culture-aware formatter for the
// Windows native launcher. Reads Mana.NativeLauncher.Resources.Strings (.resx)
// with automatic fallback to neutral English.
internal static class UiLocalization
{
    private static readonly ResourceManager ResourceManager =
        new("Mana.NativeLauncher.Resources.Strings", typeof(UiLocalization).Assembly);

    public static readonly IReadOnlyList<UiLanguageOption> SupportedLanguages = new[]
    {
        new UiLanguageOption("", "System default"),
        new UiLanguageOption("en", "English"),
        new UiLanguageOption("ja", "日本語"),
    };

    public static CultureInfo CurrentCulture { get; private set; } = CultureInfo.CreateSpecificCulture("en");
    public static CultureInfo CurrentUICulture { get; private set; } = CultureInfo.GetCultureInfo("en");
    public static string CurrentLanguageCode { get; private set; } = "";

    public static event Action? Changed;

    public static void ApplyLanguage(string? languageCode)
    {
        var (normalizedCode, culture, uiCulture) = ResolveLanguage(languageCode);
        CurrentLanguageCode = normalizedCode;
        CurrentCulture = culture;
        CurrentUICulture = uiCulture;

        CultureInfo.DefaultThreadCurrentCulture = culture;
        CultureInfo.DefaultThreadCurrentUICulture = uiCulture;
        Thread.CurrentThread.CurrentCulture = culture;
        Thread.CurrentThread.CurrentUICulture = uiCulture;

        Changed?.Invoke();
    }

    public static string Get(string key) => Get(key, CurrentUICulture);

    public static string Get(string key, CultureInfo? culture)
    {
        if (string.IsNullOrEmpty(key))
        {
            return string.Empty;
        }

        var target = culture ?? CurrentUICulture;
        try
        {
            var localized = ResourceManager.GetString(key, target);
            if (!string.IsNullOrEmpty(localized))
            {
                return localized;
            }

            if (!target.Equals(CultureInfo.InvariantCulture))
            {
                var fallback = ResourceManager.GetString(key, CultureInfo.InvariantCulture);
                if (!string.IsNullOrEmpty(fallback))
                {
                    return fallback;
                }
            }
        }
        catch (MissingManifestResourceException)
        {
            // Fall through to returning the key name so UI never crashes.
        }

        return key;
    }

    public static string Format(string key, params object?[] args) =>
        Format(key, CurrentUICulture, args);

    public static string Format(string key, CultureInfo? culture, params object?[] args)
    {
        var target = culture ?? CurrentUICulture;
        var template = Get(key, target);
        if (args is null || args.Length == 0)
        {
            return template;
        }

        try
        {
            return string.Format(target, template, args);
        }
        catch (FormatException)
        {
            var neutral = Get(key, CultureInfo.InvariantCulture);
            try
            {
                return string.Format(target, neutral, args);
            }
            catch (FormatException)
            {
                return template;
            }
        }
    }

    public static string FormatDate(DateTimeOffset value, CultureInfo? culture = null) =>
        value.ToString("d", culture ?? CurrentCulture);

    public static string FormatDateTime(DateTimeOffset value, CultureInfo? culture = null) =>
        value.ToString("g", culture ?? CurrentCulture);

    public static string FormatNumber(double value, string format = "N0", CultureInfo? culture = null) =>
        value.ToString(format, culture ?? CurrentCulture);

    public static string FormatDecimal(double value, int decimals = 2, CultureInfo? culture = null)
    {
        var clamped = Math.Clamp(decimals, 0, 15);
        return value.ToString($"N{clamped}", culture ?? CurrentCulture);
    }

    public static string NormalizeCode(string? languageCode)
    {
        var trimmed = languageCode?.Trim() ?? "";
        if (trimmed.Length == 0 || string.Equals(trimmed, "system", StringComparison.OrdinalIgnoreCase))
        {
            return "";
        }

        var (normalized, _, _) = ResolveLanguage(trimmed);
        return normalized;
    }

    private static (string Code, CultureInfo Culture, CultureInfo UiCulture) ResolveLanguage(string? languageCode)
    {
        var trimmed = languageCode?.Trim() ?? "";
        if (trimmed.Length == 0 || string.Equals(trimmed, "system", StringComparison.OrdinalIgnoreCase))
        {
            var installed = CultureInfo.InstalledUICulture;
            if (string.IsNullOrEmpty(installed.Name) || installed.Equals(CultureInfo.InvariantCulture))
            {
                return ("", CultureInfo.CreateSpecificCulture("en"), CultureInfo.GetCultureInfo("en"));
            }

            var specific = EnsureSpecificCulture(installed);
            return ("", specific, installed);
        }

        var lower = trimmed.ToLowerInvariant();
        if (lower == "en" || lower.StartsWith("en-", StringComparison.Ordinal))
        {
            if (TryGetValidCulture(trimmed, out var ui))
            {
                return (lower == "en" ? "en" : ui.Name, EnsureSpecificCulture(ui), ui);
            }
            return ("en", CultureInfo.CreateSpecificCulture("en"), CultureInfo.GetCultureInfo("en"));
        }

        if (lower == "ja" || lower.StartsWith("ja-", StringComparison.Ordinal))
        {
            if (TryGetValidCulture(trimmed, out var ui))
            {
                return (lower == "ja" ? "ja" : ui.Name, EnsureSpecificCulture(ui), ui);
            }
            return ("ja", CultureInfo.CreateSpecificCulture("ja"), CultureInfo.GetCultureInfo("ja"));
        }

        return ("en", CultureInfo.CreateSpecificCulture("en"), CultureInfo.GetCultureInfo("en"));
    }

    private static CultureInfo EnsureSpecificCulture(CultureInfo culture)
    {
        if (!culture.IsNeutralCulture)
        {
            return culture;
        }
        try
        {
            return CultureInfo.CreateSpecificCulture(culture.Name);
        }
        catch (CultureNotFoundException)
        {
            return CultureInfo.CreateSpecificCulture("en");
        }
    }

    private static bool TryGetValidCulture(string code, out CultureInfo culture)
    {
        try
        {
            culture = CultureInfo.GetCultureInfo(code);
            return !string.IsNullOrEmpty(culture.Name);
        }
        catch (CultureNotFoundException)
        {
            culture = CultureInfo.GetCultureInfo("en");
            return false;
        }
    }
}
