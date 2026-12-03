using System;
using System.Globalization;

namespace Mana.NativeLauncher;

// #520: ports session-sidebar.js's formatSessionDate -- pure, so it's
// testable without a Form. Returns "" for anything unparseable, matching
// the reference's own try/catch-and-return-empty-string behavior.
internal static class SessionListFormatter
{
    // Ports session-sidebar.js's renderSessionList: session.name || session.sessionId.
    // #1322: prefixed with a branch marker if forked from another session.
    public static string FormatDisplayName(ManaSession session)
    {
        var raw = string.IsNullOrEmpty(session.Name) ? session.SessionId : session.Name;
        return string.IsNullOrEmpty(session.ForkedFrom) ? raw : $"↳ {raw}";
    }

    public static string FormatUpdatedAt(string? iso)
    {
        if (string.IsNullOrEmpty(iso))
        {
            return "";
        }

        if (!DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
        {
            return "";
        }

        var local = parsed.ToLocalTime();
        var culture = UiLocalization.CurrentCulture;
        return UiLocalization.CurrentUICulture.TwoLetterISOLanguageName == "en"
            ? local.ToString("MMM d, h:mm tt", culture)
            : UiLocalization.FormatDateTime(local, culture);
    }

    // The sidebar's time under each chat, as in the #652 mockup: "just now",
    // "5 min ago", "2 h ago" (today), "yesterday", the weekday within a
    // week ("Sat"), then the date. FormatUpdatedAt's full time is its tooltip.
    public static string FormatRelative(string? iso, DateTimeOffset now)
    {
        if (string.IsNullOrEmpty(iso) || !DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
        {
            return "";
        }
        var age = now - parsed;
        var day = parsed.ToLocalTime().Date;
        var today = now.ToLocalTime().Date;
        var culture = UiLocalization.CurrentCulture;
        if (age < TimeSpan.FromMinutes(1))
        {
            return UiLocalization.Get("Common_JustNow"); // also a clock a little ahead of this one
        }
        if (age < TimeSpan.FromHours(1))
        {
            return UiLocalization.Format("Common_MinutesAgoFormat", (int)age.TotalMinutes);
        }
        if (day == today)
        {
            return UiLocalization.Format("Common_HoursAgoFormat", (int)age.TotalHours);
        }
        if (day == today.AddDays(-1))
        {
            return UiLocalization.Get("Common_YesterdayLower");
        }
        if (day > today.AddDays(-7))
        {
            return day.ToString("ddd", culture);
        }
        if (UiLocalization.CurrentUICulture.TwoLetterISOLanguageName == "en")
        {
            return day.ToString(day.Year == today.Year ? "MMM d" : "MMM d, yyyy", culture);
        }
        return day.ToString(day.Year == today.Year ? "M" : "d", culture);
    }

    // The mockups' sidebar headings: pinned chats first, then by the day they were last used.
    public static readonly string[] Sections = ["Pinned", "Today", "Yesterday", "Earlier"];

    public static string SectionLabel(string sectionKey) => sectionKey switch
    {
        "Pinned" => UiLocalization.Get("Chat_Section_Pinned"),
        "Today" => UiLocalization.Get("Chat_Section_Today"),
        "Yesterday" => UiLocalization.Get("Chat_Section_Yesterday"),
        "Earlier" => UiLocalization.Get("Chat_Section_Earlier"),
        _ => sectionKey,
    };

    public static string Section(ManaSession session, bool pinned, DateTimeOffset now)
    {
        if (pinned)
        {
            return "Pinned";
        }
        if (!DateTimeOffset.TryParse(session.UpdatedAt, CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
        {
            return "Earlier";
        }
        var day = parsed.ToLocalTime().Date;
        var today = now.ToLocalTime().Date;
        return day >= today ? "Today" : day == today.AddDays(-1) ? "Yesterday" : "Earlier";
    }

    // The mockups' unread dot: changed since I last had it open -- or, never opened, since the launcher started
    // keeping track (so the first run doesn't mark every old chat).
    public static bool IsUnread(string? updatedAt, string? seenAt, string? trackingSince)
    {
        if (!DateTimeOffset.TryParse(updatedAt, CultureInfo.InvariantCulture, DateTimeStyles.None, out var updated))
        {
            return false;
        }
        var since = seenAt ?? trackingSince;
        return since is not null && DateTimeOffset.TryParse(since, CultureInfo.InvariantCulture, DateTimeStyles.None, out var seen) && updated > seen;
    }

    // #687: the sidebar's search box -- a case-insensitive title match, like
    // Electron's sidebar filter. Blank shows everything.
    public static bool MatchesSearch(ManaSession session, string query) =>
        string.IsNullOrWhiteSpace(query) || FormatDisplayName(session).Contains(query.Trim(), StringComparison.OrdinalIgnoreCase);

    // #687: a stored turn's time, for AutoSession.Restore; MinValue when it
    // has none, so a restored auto session rotates on its next turn.
    public static DateTime ParseTurnTime(string? iso) =>
        DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed) ? parsed.UtcDateTime : DateTime.MinValue;
}
