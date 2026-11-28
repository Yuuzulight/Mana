using System;
using System.Collections.Generic;
using System.Linq;

namespace Mana.NativeLauncher;

internal readonly record struct GroundedElement(
    int MarkId,
    string Role,
    string Name,
    int X,
    int Y,
    int Width,
    int Height,
    string Source);

// Wave 3C #76 (OS-World / SeeAct Set-of-Marks + Win32 UIA) & #77 (OmniParser pure-vision fallback).
internal static class SetOfMarksGrounder
{
    public static IReadOnlyList<GroundedElement> AssignNumberedMarks(
        IEnumerable<GroundedElement> elements,
        int maxMarks = 64)
    {
        var ordered = elements
            .Where(e => e.Width > 0 && e.Height > 0)
            .OrderBy(e => e.Y)
            .ThenBy(e => e.X)
            .ToList();

        var kept = new List<GroundedElement>(Math.Min(maxMarks, ordered.Count));
        foreach (var el in ordered)
        {
            bool duplicate = kept.Any(k =>
                Math.Abs(k.X - el.X) <= 4 &&
                Math.Abs(k.Y - el.Y) <= 4 &&
                Math.Abs(k.Width - el.Width) <= 6 &&
                Math.Abs(k.Height - el.Height) <= 6);
            if (duplicate) continue;
            kept.Add(el with { MarkId = kept.Count + 1 });
            if (kept.Count >= maxMarks) break;
        }
        return kept;
    }

    public static (int CenterX, int CenterY) ResolveMarkCenter(IReadOnlyList<GroundedElement> marks, int markId)
    {
        var hit = marks.FirstOrDefault(m => m.MarkId == markId);
        if (hit.Width <= 0 || hit.Height <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(markId), $"Unknown SoM mark id: {markId}");
        }
        return (hit.X + hit.Width / 2, hit.Y + hit.Height / 2);
    }

    public static IReadOnlyList<GroundedElement> MergeUiaWithOmniParserFallback(
        IReadOnlyList<GroundedElement> uiaElements,
        IReadOnlyList<GroundedElement> visionElements,
        bool isDirectXApp = false,
        int maxMarks = 64)
    {
        if (isDirectXApp || uiaElements.Count == 0)
        {
            return AssignNumberedMarks(
                visionElements.Select(v => v with { Source = "omniparser" }),
                maxMarks);
        }
        return AssignNumberedMarks(
            uiaElements.Select(u => u with { Source = string.IsNullOrEmpty(u.Source) ? "uia" : u.Source }),
            maxMarks);
    }
}
