import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ManaBackendClient, MAX_REPLY_IMAGES } from "../api/backendClient";
import { ArcanaPreview } from "../components/ArcanaPreview";
import { BrowserToolPanel } from "../components/BrowserToolPanel";
import { ChatAttachmentStrip, useChatAttachments } from "../components/ChatAttachments";
import type { BrowserAutomationActivity } from "../types/mana";
import { arcanaImageSource, containedPreview, previewCropPixels, toPreviewPoint } from "../utils/arcanaPreview";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ZkAAAAASUVORK5CYII=";
const jpeg = "/9j/4AAQSkZJRg==";
const source = `data:image/png;base64,${png}`;

vi.mock("../utils/chatAttachmentImage", () => ({
  encodeChatImage: vi.fn(async () => "data:image/jpeg;base64,/9j/4AAQSkZJRg=="),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("maps a reverse drag inside the letterboxed image and excludes outside pixels", () => {
  const frame = containedPreview({ left: 100, top: 50, width: 200, height: 200 }, 1000, 500)!;
  expect(frame).toEqual({ left: 100, top: 100, width: 200, height: 100 });
  expect(toPreviewPoint(frame, 125, 75)).toBeNull();
  expect(toPreviewPoint(frame, 125, 75, true)).toEqual({ x: 0.125, y: 0 });
  const start = toPreviewPoint(frame, 261, 181)!;
  const end = toPreviewPoint(frame, 121, 121)!;
  expect(previewCropPixels(start, end, 1000, 500)).toEqual({ x: 105, y: 105, width: 700, height: 300 });
  expect(previewCropPixels({ x: 0.1001, y: 0.2001 }, { x: 0.8099, y: 0.8099 }, 100, 100))
    .toEqual({ x: 11, y: 21, width: 69, height: 59 });
});

function pointer(type: string, target: HTMLElement, clientX: number, clientY: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
  Object.defineProperty(event, "pointerId", { value: 1 });
  fireEvent(target, event);
}

function mockLoadedImage() {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLImageElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(100, 50, 200, 200));
}

it("freezes the visible frame, crops locally, and passes just a PNG file to the draft", async () => {
  mockLoadedImage();
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
    callback(new Blob(["only the selection"], { type: "image/png" }));
  });

  const onAttachImage = vi.fn();
  const onPageClick = vi.fn();
  const { rerender } = render(
    <ArcanaPreview source={source} onAttachImage={onAttachImage} onPageClick={onPageClick} disabled={false} />,
  );
  const frame = screen.getByRole("img", { name: "Arcana browser view" });
  fireEvent.click(screen.getByRole("button", { name: "Snip region" }));
  pointer("pointerdown", frame, 120, 120);
  const freshSource = arcanaImageSource(jpeg);
  rerender(<ArcanaPreview source={freshSource} onAttachImage={onAttachImage} onPageClick={onPageClick} disabled={false} />);
  expect(frame).toHaveAttribute("src", source);

  pointer("pointermove", frame, 260, 180);
  pointer("pointerup", frame, 260, 180);
  fireEvent.click(frame, { clientX: 260, clientY: 180 });
  await waitFor(() => expect(onAttachImage).toHaveBeenCalledOnce());
  expect(drawImage).toHaveBeenCalledWith(frame, 100, 100, 700, 300, 0, 0, 700, 300);
  expect(onAttachImage.mock.calls[0]).toHaveLength(1);
  expect(onAttachImage.mock.calls[0][0]).toMatchObject({
    name: "Arcana selection.png", type: "image/png",
  });
  expect(onPageClick).not.toHaveBeenCalled();
  expect(frame).toHaveAttribute("src", freshSource);
});

it("leaves the draft untouched if the user cancels a snip or starts in the padding", () => {
  mockLoadedImage();
  const onAttachImage = vi.fn();
  render(<ArcanaPreview source={source} onAttachImage={onAttachImage} disabled={false} />);
  const frame = screen.getByRole("img", { name: "Arcana browser view" });
  fireEvent.click(screen.getByRole("button", { name: "Snip region" }));
  pointer("pointerdown", frame, 120, 75);
  pointer("pointerup", frame, 250, 170);
  expect(onAttachImage).not.toHaveBeenCalled();
  fireEvent.keyDown(frame, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Snip region" })).toBeEnabled();
  expect(onAttachImage).not.toHaveBeenCalled();
});

it("adds the crop to the same removable image strip used by the composer", async () => {
  mockLoadedImage();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
    callback(new Blob(["only the selection"], { type: "image/png" }));
  });

  function Draft() {
    const attachments = useChatAttachments();
    return (
      <>
        <ArcanaPreview
          source={source}
          onAttachImage={(file) => attachments.addImages([file])}
          disabled={attachments.images.length >= MAX_REPLY_IMAGES}
        />
        <ChatAttachmentStrip
          images={attachments.images}
          files={attachments.files}
          onRemoveImage={attachments.removeImage}
          onRemoveFile={attachments.removeFile}
          disabled={false}
        />
      </>
    );
  }

  render(<Draft />);
  const frame = screen.getByRole("img", { name: "Arcana browser view" });
  for (let i = 0; i < MAX_REPLY_IMAGES; i++) {
    fireEvent.click(screen.getByRole("button", { name: "Snip region" }));
    pointer("pointerdown", frame, 120, 120);
    pointer("pointerup", frame, 260, 180);
    await waitFor(() => expect(screen.getAllByText("Arcana selection.png")).toHaveLength(i + 1));
  }
  expect(screen.getByRole("button", { name: "Snip region" })).toBeDisabled();
  fireEvent.click(screen.getAllByRole("button", { name: "Remove image Arcana selection.png" })[0]);
  expect(screen.getAllByText("Arcana selection.png")).toHaveLength(MAX_REPLY_IMAGES - 1);
  expect(screen.getByRole("button", { name: "Snip region" })).toBeEnabled();
});

it("shows the real passive navigation feed without requesting manual control", async () => {
  const activity: BrowserAutomationActivity = {
    page: { title: "Demo page", url: "https://example.invalid" },
    screenshot: { base64: png },
    log: [{ at: "recently", summary: "Reading the current page" }],
    blocked: null,
    takeOver: { active: false, needsYou: null },
  };
  const getBrowserActivity = vi.fn(async () => activity);
  const takeOverBrowser = vi.fn();
  const getBrowserManualFrame = vi.fn();
  const client = { getBrowserActivity, takeOverBrowser, getBrowserManualFrame } as unknown as ManaBackendClient;
  render(<BrowserToolPanel client={client} onAttachImage={vi.fn()} />);
  expect(await screen.findByRole("img", { name: "Arcana browser view" })).toHaveAttribute("src", source);
  expect(screen.getByText("Demo page")).toBeVisible();
  expect(screen.getByText("Reading the current page")).toBeVisible();
  expect(takeOverBrowser).not.toHaveBeenCalled();
  expect(getBrowserManualFrame).not.toHaveBeenCalled();
});

it("uses the existing Arcana browser routes and keeps the manual token in headers", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ token: "manual-secret" })));
  vi.stubGlobal("fetch", fetch);
  const client = new ManaBackendClient("http://127.0.0.1:5005", "admin-key");
  const { token } = await client.takeOverBrowser();
  await client.getBrowserManualFrame(token);
  await client.sendBrowserInput(token, { action: "click", x: 4, y: 5, button: "left" });
  await client.handBackBrowser(token);
  await client.stopBrowserAutomation();

  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/browser/manual/start", "/browser/manual/frame", "/browser/manual/input", "/browser/manual/done", "/browser/close",
  ]);
  for (const call of fetch.mock.calls.slice(1, 4)) {
    expect(call[1]).toMatchObject({ headers: { "X-Mana-Manual-Token": token, "x-admin-token": "admin-key" } });
    expect(String(call[0])).not.toContain(token);
  }
  expect(arcanaImageSource(jpeg)).toBe(`data:image/jpeg;base64,${jpeg}`);
  expect(arcanaImageSource("JVBERi0xLjQ=")).toBeNull();
});
