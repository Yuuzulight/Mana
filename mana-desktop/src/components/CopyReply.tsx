import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

export function CopyReply({ text }: { text: string }) {
  const [status, setStatus] = useState("Copy");
  const timeout = useRef<number>();
  const request = useRef(0);
  useEffect(() => {
    setStatus("Copy");
    return () => {
      ++request.current;
      window.clearTimeout(timeout.current);
    };
  }, [text]);

  async function copy() {
    const current = ++request.current;
    window.clearTimeout(timeout.current);
    try {
      await navigator.clipboard.writeText(text);
      if (current !== request.current) return;
      setStatus("Copied");
    } catch {
      if (current !== request.current) return;
      setStatus("Copy failed");
    }
    timeout.current = window.setTimeout(() => setStatus("Copy"), 1500);
  }

  const Icon = status === "Copied" ? Check : Copy;
  return (
    <button type="button" onClick={copy} className="flex items-center gap-0.5 hover:text-[var(--mana-text)]">
      <span key={status} className="icon-swap"><Icon className="w-3 h-3" aria-hidden="true" /></span>
      <span aria-live="polite">{status}</span>
    </button>
  );
}
