import { useEffect, useRef, useState } from "react";
import { tooltipDelay } from "./craft";

export function useRailTips() {
  const [visible, setVisible] = useState<string>();
  const timer = useRef<number>();
  const closed = useRef<number | null>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function hide() {
    window.clearTimeout(timer.current);
    if (visible) closed.current = performance.now();
    setVisible(undefined);
  }
  function show(id: string, keyboard = false) {
    window.clearTimeout(timer.current);
    const delay = keyboard ? 0 : tooltipDelay(performance.now(), closed.current);
    if (delay === 0) setVisible(id);
    else timer.current = window.setTimeout(() => setVisible(id), delay);
  }
  return { visible, hide, show };
}
