using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Windows.Forms.Automation;

namespace Mana.NativeLauncher;

// #1334: announces live chat messages and Mana status changes to Windows
// screen readers (Narrator / NVDA / JAWS) via UIA AutomationNotification,
// while suppressing identical consecutive announcements and safely no-oping
// when a control has no live handle (such as in headless unit tests).
internal static class ScreenReaderAnnouncer
{
    private static readonly object Gate = new();
    private static string? lastText;
    private static AutomationNotificationKind? lastKind;

    internal static event Action<string, AutomationNotificationKind>? Announced;

    public static void Announce(
        Control? control,
        string? text,
        AutomationNotificationKind kind = AutomationNotificationKind.ActionCompleted,
        AutomationNotificationProcessing processing = AutomationNotificationProcessing.ImportantMostRecent)
    {
        if (string.IsNullOrWhiteSpace(text))
        {
            return;
        }

        var normalized = text.Trim();
        lock (Gate)
        {
            if (lastKind == kind && string.Equals(lastText, normalized, StringComparison.Ordinal))
            {
                return;
            }
            lastText = normalized;
            lastKind = kind;
        }

        Announced?.Invoke(normalized, kind);

        if (control is null || control.IsDisposed || !control.IsHandleCreated)
        {
            return;
        }

        try
        {
            control.AccessibilityObject.RaiseAutomationNotification(kind, processing, normalized);
        }
        catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or COMException)
        {
            // Headless test environments or closing controls may lack a live UIA host.
        }
    }

    internal static void ResetForTesting()
    {
        lock (Gate)
        {
            lastText = null;
            lastKind = null;
        }
    }
}
