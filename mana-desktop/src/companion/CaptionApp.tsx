import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";

export default function CaptionApp() {
  const [caption, setCaption] = useState("");
  const [state, setState] = useState("idle");

  useEffect(() => {
    const unlisten = listen<{ caption?: string; state?: string }>("companion-state", (ev) => {
      if (typeof ev.payload?.caption === "string") setCaption(ev.payload.caption);
      if (ev.payload?.state) setState(ev.payload.state);
    });
    return () => {
      void unlisten.then((f) => f());
    };
  }, []);

  if (!caption) {
    return <div className="w-full h-full bg-transparent" />;
  }

  return (
    <div className="w-screen h-screen bg-transparent flex items-end justify-center p-3">
      <div className="max-w-sm px-3.5 py-2 rounded-xl bg-[#181624]/90 text-[#ece9f8] border border-[#a99ef0]/50 shadow-xl text-xs leading-relaxed">
        <div className="text-[10px] uppercase tracking-wider text-[#a99ef0] mb-0.5">{state}</div>
        <div>{caption}</div>
      </div>
    </div>
  );
}
