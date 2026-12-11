import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AttachmentCitationReply, AttachmentCitations } from "../components/AttachmentCitations";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("opens approved PDF and timed audio excerpts from a reply", () => {
  render(<AttachmentCitations citations={[
    { id: "A1", kind: "pdf", filename: "Report.pdf", page: 3, excerpt: "Actual third page" },
    { id: "A2", kind: "audio", filename: "Meeting.wav", startMs: 62500, endMs: 65000, excerpt: "Actual timed line" },
  ]} />);

  const pdf = screen.getByText("1. Report.pdf · Page 3");
  const audio = screen.getByText("2. Meeting.wav · 1:02.500–1:05");
  expect(pdf.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(pdf);
  expect(pdf.closest("details")).toHaveAttribute("open");
  expect(screen.getByText("Actual third page")).toBeVisible();

  fireEvent.click(audio);
  expect(audio.closest("details")).toHaveAttribute("open");
  expect(screen.getByText("Actual timed line")).toBeVisible();
});

it("links genuine inline markers to highlighted PDF page text and ignores reply-provided control attributes", () => {
  const getAttachmentCitationPreview = vi.fn();
  render(<AttachmentCitationReply
    html={'<p>Launch on Tuesday [Attachment 1] [Attachment 8].</p><button data-mana-attachment-citation="0">Imposter</button><code>[Attachment 1]</code>'}
    sessionId="chat-a"
    client={{ getAttachmentCitationPreview }}
    citations={[{
      id: "A1", kind: "pdf", filename: "Plans.pdf", page: 2,
      excerpt: "Launch on Tuesday", pageText: "First paragraph\nLaunch on Tuesday\nSecond paragraph",
    }]}
  />);

  expect(screen.queryByRole("button", { name: "Open attachment citation 8" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Imposter" })).not.toHaveAttribute("data-mana-attachment-citation");
  expect(screen.getByText("[Attachment 1]", { selector: "code" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open attachment citation 1" }));
  expect(screen.getByText("Launch on Tuesday", { selector: "mark" })).toBeVisible();
  expect(screen.getByText("1. Plans.pdf · Page 2")).toHaveFocus();
  expect(screen.getByText(/First paragraph/)).toHaveTextContent("Second paragraph");
  expect(getAttachmentCitationPreview).not.toHaveBeenCalled();
});

it("seeks a local audio preview to the verified time", async () => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:http://localhost/test-audio";
    static revokeObjectURL = vi.fn();
  });
  render(<AttachmentCitationReply
    html="<p>Recorded at the marker [Attachment 1].</p>"
    sessionId="chat-b"
    client={{ getAttachmentCitationPreview: vi.fn(async () => new Blob(["synthetic audio"], { type: "audio/wav" })) }}
    citations={[{
      id: "A1", kind: "audio", filename: "Meeting.wav", startMs: 2500, endMs: 4800,
      excerpt: "An exact transcript excerpt", previewId: "fdb5d5120de24213b71509ac06ba32ca",
    }]}
  />);
  fireEvent.click(screen.getByRole("button", { name: "Open attachment citation 1" }));
  fireEvent.click(screen.getByRole("button", { name: "Open audio at 0:02.500" }));
  const audio = await screen.findByLabelText<HTMLAudioElement>("Audio at 0:02.500");
  Object.defineProperty(audio, "duration", { value: 12 });
  fireEvent.loadedMetadata(audio);
  expect(audio.currentTime).toBe(2.5);
  fireEvent.click(screen.getByRole("button", { name: "Close source preview" }));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/test-audio");
});
