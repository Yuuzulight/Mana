import { useCallback, useEffect, useRef, useState } from "react";
import { Clapperboard, ImagePlus, Loader2, X } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import type { VideoAspect, VideoJob, VideoMeta } from "../types/mana";

// #315: make MiniMax H3 clips by hand, follow queued/running jobs (yours or
// ones you approved for Mana), and play finished clips.
const ASPECTS: { id: VideoAspect; label: string }[] = [
  { id: "landscape", label: "16:9" },
  { id: "portrait", label: "9:16" },
  { id: "square", label: "1:1" },
];

function VideoPlayer({ client, video }: { client: ManaBackendClient; video: VideoMeta }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let objectUrl: string | null = null;
    let live = true;
    client
      .getVideoBlob(video.id)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (live) setUrl(objectUrl);
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [client, video.id]);
  if (error) return <div className="text-[var(--mana-danger,#e5484d)]">{error}</div>;
  if (!url) return <div className="aspect-video rounded-md bg-[var(--mana-panel2)] animate-pulse" />;
  return <video src={url} controls className="w-full rounded-md bg-black" />;
}

export function VideosPanel({ client }: { client: ManaBackendClient }) {
  const [prompt, setPrompt] = useState("");
  const [seconds, setSeconds] = useState(5);
  const [aspect, setAspect] = useState<VideoAspect>("landscape");
  const [firstFrame, setFirstFrame] = useState<{ name: string; base64: string } | null>(null);
  const [jobs, setJobs] = useState<VideoJob[]>([]);
  const [videos, setVideos] = useState<VideoMeta[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextJobs, nextVideos] = await Promise.all([client.listVideoJobs(), client.listVideos()]);
      setJobs(nextJobs);
      setVideos(nextVideos);
      setError(null);
    } catch (e) {
      const message = (e as Error).message;
      setError(/failed to fetch/i.test(message) ? "Can't reach Mana right now — is she running?" : message);
    }
  }, [client]);

  const active = jobs.filter((j) => j.status === "queued" || j.status === "running");
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!active.length) return;
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [active.length, refresh]);

  const pickFrame = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setFirstFrame({ name: file.name, base64: String(reader.result) });
    reader.readAsDataURL(file);
  };

  const submit = async () => {
    if (!prompt.trim()) return;
    setSubmitting(true);
    try {
      await client.generateVideo({ prompt: prompt.trim(), seconds, aspect, firstFrameBase64: firstFrame?.base64 });
      setPrompt("");
      setFirstFrame(null);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const failed = jobs.filter((j) => j.status === "error").slice(0, 3);

  return (
    <div className="flex flex-col h-full text-xs">
      <div className="p-2.5 border-b border-[var(--mana-border)] space-y-2">
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={4}
          placeholder="Describe the scene, the camera and what it sounds like…"
          aria-label="Video prompt"
          className="w-full resize-none rounded-md border border-[var(--mana-border)] bg-[var(--mana-panel2)] p-2 text-[var(--mana-text)] placeholder:text-[var(--mana-muted)] focus:outline-none focus:border-[var(--mana-accent)]"
        />
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1 text-[var(--mana-muted)]">
            <input
              type="number"
              min={2}
              max={15}
              value={seconds}
              onChange={(e) => setSeconds(Math.min(15, Math.max(2, Number(e.target.value) || 5)))}
              aria-label="Length in seconds"
              className="w-12 rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-1 py-0.5 text-[var(--mana-text)]"
            />
            s
          </label>
          <div className="flex rounded border border-[var(--mana-border)] overflow-hidden" role="group" aria-label="Frame shape">
            {ASPECTS.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => setAspect(a.id)}
                aria-pressed={aspect === a.id}
                className={`px-2 py-0.5 ${aspect === a.id ? "bg-[var(--mana-accent)] text-white" : "text-[var(--mana-muted)] hover:text-[var(--mana-text)]"}`}
              >
                {a.label}
              </button>
            ))}
          </div>
          <input ref={fileInput} type="file" accept="image/*" hidden onChange={(e) => pickFrame(e.target.files?.[0])} />
          {firstFrame ? (
            <span className="flex items-center gap-1 min-w-0 text-[var(--mana-muted)]" title="First frame">
              <span className="truncate max-w-[90px]">{firstFrame.name}</span>
              <button type="button" onClick={() => setFirstFrame(null)} aria-label="Remove first frame" className="hover:text-[var(--mana-text)]">
                <X className="w-3 h-3" />
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              title="Start from an image (optional)"
              aria-label="Add a first frame"
              className="p-1 rounded border border-[var(--mana-border)] text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
            >
              <ImagePlus className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!prompt.trim() || submitting}
            className="ml-auto flex items-center gap-1 rounded-md bg-[var(--mana-accent)] px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Clapperboard className="w-3.5 h-3.5" />}
            Generate
          </button>
        </div>
        <p className="text-[10px] text-[var(--mana-muted)]">Takes a few minutes and the whole GPU; clips queue one at a time.</p>
        {error && <p className="text-[var(--mana-danger,#e5484d)]">{error}</p>}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-3">
        {active.map((job) => (
          <div key={job.id} className="flex items-center gap-2 rounded-md border border-[var(--mana-border)] p-2">
            <Loader2 className={`w-3.5 h-3.5 shrink-0 ${job.status === "running" ? "animate-spin text-[var(--mana-accent)]" : "text-[var(--mana-muted)]"}`} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[var(--mana-text)]">{job.prompt}</div>
              <div className="text-[var(--mana-muted)]">
                {job.status === "running" ? "Rendering" : "Waiting for the GPU"} · {job.seconds}s{job.source === "agent" ? " · asked by Mana" : ""}
              </div>
            </div>
            <button type="button" onClick={() => void client.cancelVideoJob(job.id).then(refresh)} className="text-[var(--mana-muted)] hover:text-[var(--mana-text)]">
              Cancel
            </button>
          </div>
        ))}
        {failed.map((job) => (
          <div key={job.id} className="rounded-md border border-[var(--mana-border)] p-2 text-[var(--mana-muted)]">
            <span className="text-[var(--mana-danger,#e5484d)]">Failed:</span> {job.error}
          </div>
        ))}
        {videos.map((video) => (
          <figure key={video.id} className="space-y-1">
            <VideoPlayer client={client} video={video} />
            <figcaption className="text-[var(--mana-muted)] line-clamp-2" title={video.prompt}>
              {video.seconds}s · {video.prompt}
            </figcaption>
          </figure>
        ))}
        {!videos.length && !active.length && (
          <div className="flex flex-col items-center gap-1.5 pt-10 text-center text-[var(--mana-muted)]">
            <Clapperboard className="w-6 h-6 opacity-50" />
            <div>No clips yet.</div>
            <div className="text-[10px] max-w-[220px]">Clips you make here, or ones you approve for Mana, show up in this list.</div>
          </div>
        )}
      </div>
    </div>
  );
}
