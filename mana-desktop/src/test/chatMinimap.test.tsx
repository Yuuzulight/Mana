import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import {
  ChatMinimap,
  buildMinimapEntries,
  resolveVisibleTurnReply,
  stripMarkdownForPreview,
  truncateWithEllipsis,
} from "../components/ChatMinimap";
import type { ChatTurn } from "../types/mana";

describe("ChatMinimap (#1379)", () => {
  it("renders nothing when there are no turns", () => {
    const { container } = render(
      <ChatMinimap entries={[]} activeIndex={0} onSelectTurn={() => {}} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("strips markdown and truncates long prompts and replies cleanly", () => {
    const cleaned = stripMarkdownForPreview(
      "# Heading\nSee [docs](https://example.com) and `inline` **bold**\n```ts\nconst secret = 1;\n```\nDone!"
    );
    expect(cleaned).toBe("Heading See docs and inline bold [code] Done!");
    expect(truncateWithEllipsis("Hello world", 8)).toBe("Hello w…");
    expect(truncateWithEllipsis("Short", 20)).toBe("Short");
  });

  it("resolves versioned and regenerated turns to the active visible version", () => {
    const objVersionTurn: ChatTurn = {
      user: "Summarize this diff",
      assistant: "Stale fallback",
      versionIndex: 1,
      versions: [
        { assistant: "Old draft answer from first attempt" },
        { assistant: "Second regenerated answer shown in chat" },
      ],
    };
    const strVersionTurn: ChatTurn = {
      user: "Check tests",
      assistant: "Fallback",
      activeVersion: 0,
      versions: ["First chosen branch reply", "Alternative branch reply"],
    };

    expect(resolveVisibleTurnReply(objVersionTurn)).toBe(
      "Second regenerated answer shown in chat"
    );
    expect(resolveVisibleTurnReply(strVersionTurn)).toBe("First chosen branch reply");

    const entries = buildMinimapEntries([objVersionTurn, strVersionTurn]);
    expect(entries).toHaveLength(2);
    expect(entries[0].versionLabel).toBe("v2/2");
    expect(entries[0].replyPreview).toContain("Second regenerated answer shown in chat");
    expect(entries[1].versionLabel).toBe("v1/2");
    expect(entries[1].replyPreview).toContain("First chosen branch reply");
  });

  it("assigns subtle accents only for special turns while keeping normal turns clean", () => {
    const turns: ChatTurn[] = [
      { user: "Hi Mana", assistant: "Hi there!" },
      {
        user: "Run deploy",
        assistant: "Needs approval",
        steps: [{ description: "Waiting for approval", status: "waiting" }],
      },
      {
        user: "Draw a chart",
        assistant: "Here is an artifact:\n```html\n<title>Chart</title><div>ok</div>\n```",
      },
      {
        user: "Inspect logs",
        assistant: "Checked all files",
        planSteps: [
          { title: "Read logs", status: "done" },
          { title: "Filter lines", status: "done" },
          { title: "Summarize findings", status: "done" },
        ],
      },
      {
        user: "Broken step",
        assistant: "Error: command failed with exit code 1",
      },
    ];

    const entries = buildMinimapEntries(turns, { sessionId: "s1" });
    expect(entries.map((e) => e.accent)).toEqual([
      null,
      "approval",
      "artifact",
      "tools",
      "error",
    ]);
  });

  it("shows hover preview card with prompt and reply excerpt, hides on mouse leave, and jumps on click", () => {
    const turns: ChatTurn[] = [
      {
        user: "First prompt that is long enough to identify this turn",
        assistant: "First reply from Mana explaining the first step in detail.",
      },
      {
        user: "Second prompt",
        assistant: "Second reply from Mana about finishing the build.",
      },
    ];
    const entries = buildMinimapEntries(turns);
    const onSelectTurn = vi.fn();

    render(
      <ChatMinimap entries={entries} activeIndex={1} onSelectTurn={onSelectTurn} />
    );

    const nav = screen.getByRole("navigation", { name: "Chat turns minimap" });
    const markers = screen.getAllByRole("button");
    expect(markers).toHaveLength(2);
    expect(markers[0]).toHaveAttribute("data-active", "false");
    expect(markers[1]).toHaveAttribute("data-active", "true");
    expect(markers[1]).toHaveAttribute("aria-current", "true");

    expect(screen.queryByTestId("minimap-preview")).toBeNull();

    fireEvent.mouseEnter(markers[0]);
    const preview = screen.getByTestId("minimap-preview");
    expect(preview).toHaveTextContent(
      "First prompt that is long enough to identify this turn"
    );
    expect(preview).toHaveTextContent(
      "First reply from Mana explaining the first step in detail."
    );

    fireEvent.click(markers[0]);
    expect(onSelectTurn).toHaveBeenCalledWith(0);

    fireEvent.mouseLeave(nav);
    expect(screen.queryByTestId("minimap-preview")).toBeNull();
  });

  it("supports keyboard navigation, accessible prompt labels, and Escape dismiss", () => {
    const entries = buildMinimapEntries([
      { user: "Alpha prompt", assistant: "Alpha reply" },
      { user: "Beta prompt", assistant: "Beta reply" },
      { user: "Gamma prompt", assistant: "Gamma reply" },
    ]);

    render(
      <ChatMinimap entries={entries} activeIndex={0} onSelectTurn={() => {}} />
    );

    const alpha = screen.getByRole("button", { name: /Turn 1 of 3: Alpha prompt/i });
    const beta = screen.getByRole("button", { name: /Turn 2 of 3: Beta prompt/i });
    const gamma = screen.getByRole("button", { name: /Turn 3 of 3: Gamma prompt/i });

    fireEvent.focus(alpha);
    expect(screen.getByTestId("minimap-preview")).toHaveTextContent("Alpha reply");

    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    expect(document.activeElement).toBe(beta);
    expect(screen.getByTestId("minimap-preview")).toHaveTextContent("Beta reply");

    fireEvent.keyDown(beta, { key: "End" });
    expect(document.activeElement).toBe(gamma);
    expect(screen.getByTestId("minimap-preview")).toHaveTextContent("Gamma reply");

    fireEvent.keyDown(gamma, { key: "Home" });
    expect(document.activeElement).toBe(alpha);

    fireEvent.keyDown(alpha, { key: "Escape" });
    expect(screen.queryByTestId("minimap-preview")).toBeNull();
  });
});
