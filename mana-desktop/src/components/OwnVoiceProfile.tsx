import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { ManaBackendClient } from "../api/backendClient";

const button = "rounded border border-[var(--mana-border)] px-2 py-1 text-xs disabled:opacity-50";

export function OwnVoiceProfile({ client }: { client: ManaBackendClient }) {
  const [enrolled, setEnrolled] = useState(false);
  const [sample, setSample] = useState("");
  const [requests, setRequests] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    void client.getOwnVoiceProfile()
      .then(result => { if (active) setEnrolled(result.enrolled); })
      .catch(() => { if (active) setMessage("Connect to your local Mana backend to manage your voice profile."); });
    return () => { active = false; };
  }, [client]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function enroll() {
    void perform(async () => {
      if (requests.length) {
        for (const id of requests) await client.decideApproval(id, true);
        setRequests([]);
      }
      const result = await client.enrollOwnVoice(sample);
      if (result.status === "pending") {
        setRequests(result.requestIds);
        setMessage("Review the selected filename, then approve its use to create your local voice profile.");
      } else {
        setEnrolled(true);
        setSample("");
        setMessage("Your voice profile is saved on this PC.");
      }
    });
  }

  return (
    <section className="mt-2 space-y-2 rounded-lg border border-[var(--mana-border)] p-3" aria-label="Own voice profile">
      <h4 className="font-medium">Your voice profile</h4>
      <p className="text-xs text-[var(--mana-muted)]">
        Use a clean recording of only your voice. Mana stores a local voice representation to label confident matches as You in audio where speaker labels are enabled.
      </p>
      <p className="text-xs text-[var(--mana-muted)]">{enrolled ? "Voice profile saved" : "No voice profile saved"}</p>
      {sample && <p className="break-all text-xs">{sample.split(/[/\\]/).pop()}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={button}
          disabled={busy}
          onClick={() => void perform(async () => {
            const selected = await open({
              title: "Choose a recording of your voice", multiple: false, directory: false,
              filters: [{ name: "Audio recording", extensions: ["wav", "mp3", "m4a"] }],
            });
            if (typeof selected === "string") {
              setSample(selected);
              setRequests([]);
            }
          })}
        >Choose voice recording</button>
        {sample && (
          <button type="button" className={button} disabled={busy} onClick={enroll}>
            {requests.length ? "Approve sample and enroll my voice" : "Enroll my voice"}
          </button>
        )}
        {enrolled && (
          <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
            await client.clearOwnVoiceProfile();
            setEnrolled(false);
            setSample("");
            setRequests([]);
            setMessage("Your local voice profile was cleared.");
          })}>Clear voice profile</button>
        )}
      </div>
      {message && <p role="status" className="text-xs">{message}</p>}
    </section>
  );
}
