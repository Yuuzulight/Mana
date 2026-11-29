import { useState } from "react";
import { Send, X } from "lucide-react";
import { emit, } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export default function QuickEntryWindow() {
  const [text, setText] = useState("");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    await emit("quick-entry-submit", { text: trimmed });
    setText("");
    await getCurrentWindow().hide();
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="h-screen flex items-center gap-2 px-4 bg-[var(--mana-panel)] text-[var(--mana-text)] border border-[var(--mana-border)] rounded-xl"
    >
      <input
        autoFocus
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Ask Mana anything..."
        className="flex-1 bg-transparent outline-none text-sm"
      />
      <button
        type="submit"
        className="p-2 rounded-lg bg-[var(--mana-accent)] text-white hover:opacity-90"
        title="Send"
      >
        <Send className="w-4 h-4" />
      </button>
      <button
        type="button"
        onClick={() => void getCurrentWindow().hide()}
        className="p-2 rounded-lg text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
        title="Close"
      >
        <X className="w-4 h-4" />
      </button>
    </form>
  );
}
