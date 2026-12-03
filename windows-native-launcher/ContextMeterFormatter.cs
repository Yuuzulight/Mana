using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Text;

namespace Mana.NativeLauncher;

// #642: the chat window's context meter and its hover breakdown -- pure, so
// it's testable without a Form. "" means nothing to show: no reply yet in
// this session, or a reply path that never measured its prompt against the
// context window (the OpenAI proxy, Best-of-N).
internal static class ContextMeterFormatter
{
    private static readonly Dictionary<string, string> BlockLabelKeys = new()
    {
        ["system-prompt"] = "Chat_ContextMeter_Block_SystemPrompt",
        ["skills-index"] = "Chat_ContextMeter_Block_Skills",
        ["prompt-memory"] = "Chat_ContextMeter_Block_PromptMemory",
        ["related-facts"] = "Chat_ContextMeter_Block_RelatedFacts",
        ["tool-schemas"] = "Chat_ContextMeter_Block_ToolSchemas",
        ["mcp-tool-schemas"] = "Chat_ContextMeter_Block_McpTools",
        ["user-turn"] = "Chat_ContextMeter_Block_UserTurn",
    };

    public static string FormatMeter(ManaPromptComposition? composition)
    {
        if (composition?.PercentUsed is not double percent || composition.ContextSize is not long contextSize)
        {
            return "";
        }
        // Same "used" the backend's percentUsed is computed from.
        var used = composition.PromptTokens ?? composition.TotalTokens ?? 0;
        return UiLocalization.Format(
            "Chat_ContextMeter_Format",
            Tokens(used),
            Tokens(contextSize),
            percent.ToString("0.#", UiLocalization.CurrentCulture));
    }

    // Q33b: amber from 75% full, red from 90% (where Mana also says so once).
    public static Color MeterColor(double? percentUsed) =>
        percentUsed >= 90 ? Color.Firebrick : percentUsed >= 75 ? DarkTheme.Warn : DarkTheme.Muted;

    public static string FormatBreakdown(ManaPromptComposition? composition)
    {
        if (FormatMeter(composition).Length == 0)
        {
            return "";
        }
        var text = new StringBuilder(UiLocalization.Get("Chat_ContextMeter_BreakdownHeader"));
        foreach (var block in composition!.Blocks)
        {
            var label = BlockLabelKeys.TryGetValue(block.Name, out var key) ? UiLocalization.Get(key) : block.Name;
            text.AppendLine().Append($"{label}: {Tokens(block.Tokens)}");
        }
        // What the blocks don't cover (see prompt-composition-report.js);
        // can be negative when the template renders tool schemas compactly.
        if (composition.UnattributedTokens is long other)
        {
            text.AppendLine().Append(UiLocalization.Format("Chat_ContextMeter_UnattributedFormat", Tokens(other)));
        }
        if (composition.CountedWith != "tokenizer")
        {
            text.AppendLine().Append(UiLocalization.Get("Chat_ContextMeter_Estimated"));
        }
        return text.ToString();
    }

    private static string Tokens(long count) => UiLocalization.FormatNumber(count, "N0");
}
