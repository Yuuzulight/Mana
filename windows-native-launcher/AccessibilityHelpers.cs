using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Windows.Forms;

namespace Mana.NativeLauncher;

// #1334: shared keyboard navigation, focus-cue, and screen-reader metadata
// helpers applied across every Mana window, dialog, and chat-rail panel.
internal static class AccessibilityHelpers
{
    private static readonly ConditionalWeakTable<Form, object> EscapeBound = new();
    private static readonly ConditionalWeakTable<Control, object> FocusPaintBound = new();
    private static readonly object Marker = new();

    /// <summary>
    /// Ensures the form has an accessible name, optional Escape-to-dismiss
    /// support for secondary windows/dialogs, and accessible names + tab stops
    /// on all interactive child controls.
    /// </summary>
    public static void ApplyFormAccessibility(Form form, bool closeOnEscape = true)
    {
        if (string.IsNullOrWhiteSpace(form.AccessibleName) && !string.IsNullOrWhiteSpace(form.Text))
        {
            form.AccessibleName = CleanText(form.Text);
        }

        if (closeOnEscape && !EscapeBound.TryGetValue(form, out _))
        {
            EscapeBound.Add(form, Marker);
            form.KeyPreview = true;
            form.KeyDown += (_, e) =>
            {
                if (e.KeyCode != Keys.Escape || e.Handled)
                {
                    return;
                }
                if (form.ActiveControl is ComboBox { DroppedDown: true })
                {
                    return;
                }
                if (form.CancelButton is not null)
                {
                    return;
                }
                e.Handled = true;
                e.SuppressKeyPress = true;
                if (form.Modal)
                {
                    form.DialogResult = DialogResult.Cancel;
                }
                else
                {
                    form.Close();
                }
            };
        }

        ApplyContainerAccessibility(form);
    }

    /// <summary>
    /// Walks <paramref name="root"/> and ensures every interactive descendant has
    /// a non-empty <see cref="Control.AccessibleName"/>, <c>TabStop = true</c>,
    /// and a sensible sequential <c>TabIndex</c> when unset.
    /// </summary>
    public static void ApplyContainerAccessibility(Control root)
    {
        AssignTabIndices(root);
        foreach (Control child in root.Controls)
        {
            ApplyControlAccessibility(child, root);
            if (child.HasChildren)
            {
                ApplyContainerAccessibility(child);
            }
        }
    }

    /// <summary>
    /// Enables Enter and Space activation on custom clickable controls that
    /// otherwise only listen to mouse clicks, and invalidates on focus change.
    /// </summary>
    public static void EnableKeyboardActivation(Control control, Action activate)
    {
        control.TabStop = true;
        control.PreviewKeyDown += (_, e) =>
        {
            if (e.KeyCode is Keys.Enter or Keys.Space)
            {
                e.IsInputKey = true;
            }
        };
        control.KeyDown += (_, e) =>
        {
            if (e.KeyCode is Keys.Enter or Keys.Space)
            {
                e.Handled = true;
                e.SuppressKeyPress = true;
                activate();
            }
        };
        control.GotFocus += (_, _) => control.Invalidate();
        control.LostFocus += (_, _) => control.Invalidate();
    }

    /// <summary>
    /// Draws a high-contrast focus rectangle inset from <paramref name="bounds"/>.
    /// </summary>
    public static void DrawFocusRing(Graphics g, Rectangle bounds, int inset = 2)
    {
        if (bounds.Width <= inset * 2 + 2 || bounds.Height <= inset * 2 + 2)
        {
            return;
        }
        var rect = Rectangle.Inflate(bounds, -inset, -inset);
        ControlPaint.DrawFocusRectangle(g, rect, DarkTheme.Text, DarkTheme.Panel2);
    }

    /// <summary>
    /// Attaches a visible focus rectangle paint handler once to a control.
    /// </summary>
    internal static void AttachFocusCue(Control control, int inset = 2)
    {
        if (FocusPaintBound.TryGetValue(control, out _))
        {
            return;
        }
        FocusPaintBound.Add(control, Marker);
        control.Paint += (_, e) =>
        {
            if (control.Focused && GlassSurface.ShowsFocusCues(control))
            {
                DrawFocusRing(e.Graphics, control.ClientRectangle, inset);
            }
        };
        control.GotFocus += (_, _) => control.Invalidate();
        control.LostFocus += (_, _) => control.Invalidate();
    }

    private static void ApplyControlAccessibility(Control control, Control parent)
    {
        if (IsInteractive(control))
        {
            if (control is not RadioButton)
            {
                control.TabStop = true;
            }
            if (string.IsNullOrWhiteSpace(control.AccessibleName))
            {
                var inferred = InferAccessibleName(control, parent);
                if (!string.IsNullOrWhiteSpace(inferred))
                {
                    control.AccessibleName = inferred;
                }
            }
        }
        else if (control is Label label && string.IsNullOrWhiteSpace(label.AccessibleName) && !string.IsNullOrWhiteSpace(label.Text))
        {
            label.AccessibleName = CleanText(label.Text);
        }

        if (control is LinkLabel link && link.AccessibleRole == AccessibleRole.Default)
        {
            link.AccessibleRole = AccessibleRole.Link;
        }
    }

    internal static bool IsInteractive(Control control) => control switch
    {
        ButtonBase => true,
        TextBoxBase => true,
        ComboBox => true,
        NumericUpDown => true,
        TrackBar => true,
        ListView => true,
        ListBox => true,
        TreeView => true,
        LinkLabel => true,
        TabControl => true,
        DateTimePicker => true,
        SettingsSlider => true,
        ThinkingLevelPicker => true,
        TerminalView => true,
        BrowserPageView => true,
        DailySpendChart => true,
        BackgroundTasksPanel.TaskCard => true,
        BackgroundTasksPanel.TaskRow => true,
        _ => false,
    };

    private static string? InferAccessibleName(Control control, Control parent)
    {
        if (!string.IsNullOrWhiteSpace(control.Text))
        {
            return CleanText(control.Text);
        }

        if (parent is TableLayoutPanel table)
        {
            var pos = table.GetPositionFromControl(control);
            if (pos.Column > 0 && table.GetControlFromPosition(pos.Column - 1, pos.Row) is Label leftLabel && !string.IsNullOrWhiteSpace(leftLabel.Text))
            {
                return CleanText(leftLabel.Text).TrimEnd(':', ' ');
            }
            if (pos.Row > 0 && table.GetControlFromPosition(pos.Column, pos.Row - 1) is Label topLabel && !string.IsNullOrWhiteSpace(topLabel.Text))
            {
                return CleanText(topLabel.Text).TrimEnd(':', ' ');
            }
        }

        var index = parent.Controls.GetChildIndex(control);
        if (index > 0 && parent.Controls[index - 1] is Label prevLabel && !string.IsNullOrWhiteSpace(prevLabel.Text))
        {
            return CleanText(prevLabel.Text).TrimEnd(':', ' ');
        }
        if (index + 1 < parent.Controls.Count && parent.Controls[index + 1] is Label nextLabel && !string.IsNullOrWhiteSpace(nextLabel.Text))
        {
            return CleanText(nextLabel.Text).TrimEnd(':', ' ');
        }

        if (control is TextBox tb && !string.IsNullOrWhiteSpace(tb.PlaceholderText))
        {
            return CleanText(tb.PlaceholderText);
        }

        if (!string.IsNullOrWhiteSpace(control.Name))
        {
            return control.Name;
        }

        return control switch
        {
            ListView => "List",
            ListBox => "List",
            TreeView => "Tree",
            TextBoxBase => "Text input",
            ComboBox => "Selection",
            NumericUpDown => "Number input",
            TrackBar => "Slider",
            TabControl => "Tabs",
            _ => null,
        };
    }

    private static void AssignTabIndices(Control container)
    {
        if (container.Controls.Count <= 1)
        {
            return;
        }

        var children = container.Controls.Cast<Control>().ToList();
        // Preserve explicitly set TabIndices when any child already specifies one.
        if (children.Any(c => c.TabIndex != 0))
        {
            return;
        }

        List<Control> ordered;
        if (container is FlowLayoutPanel { FlowDirection: FlowDirection.RightToLeft })
        {
            // Right-to-left button strips usually add primary/OK first; reverse so
            // left-to-right visual order matches Tab order when positions aren't laid out yet.
            ordered = children.Any(c => c.Left != 0 || c.Top != 0)
                ? children.OrderBy(c => c.Top).ThenBy(c => c.Left).ToList()
                : children.AsEnumerable().Reverse().ToList();
        }
        else if (children.Any(c => c.Left != 0 || c.Top != 0))
        {
            ordered = children.OrderBy(c => c.Top).ThenBy(c => c.Left).ToList();
        }
        else
        {
            // Docked controls are added in reverse visual order (Fill, Bottom, Top);
            // visiting Top -> Fill -> Bottom matches top-to-bottom visual reading order.
            ordered = children
                .Select((c, idx) => (Control: c, Index: idx, Rank: DockRank(c.Dock)))
                .OrderBy(x => x.Rank)
                .ThenBy(x => x.Index)
                .Select(x => x.Control)
                .ToList();
        }

        for (var i = 0; i < ordered.Count; i++)
        {
            ordered[i].TabIndex = i;
        }
    }

    private static int DockRank(DockStyle dock) => dock switch
    {
        DockStyle.Top => 0,
        DockStyle.Left => 1,
        DockStyle.None => 2,
        DockStyle.Fill => 3,
        DockStyle.Right => 4,
        DockStyle.Bottom => 5,
        _ => 6,
    };

    private static string CleanText(string text) => text.Replace("&", "", StringComparison.Ordinal).Trim();
}
