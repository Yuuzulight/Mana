import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { ManaBackendClient, MAX_REPLY_IMAGES } from "../api/backendClient";
import { ArcanaPreview } from "../components/ArcanaPreview";
import { BrowserToolPanel } from "../components/BrowserToolPanel";
import { ChatAttachmentStrip, useChatAttachments } from "../components/ChatAttachments";
import type { BrowserAutomationActivity, BrowserPreviewTabs } from "../types/mana";
import { arcanaImageSource, containedPreview, previewCropPixels, toPreviewPoint } from "../utils/arcanaPreview";
import { MAX_SNIPS_PER_TAB, useArcanaSnipHistory } from "../utils/arcanaSnipHistory";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ZkAAAAASUVORK5CYII=";
const jpeg = "/9j/4AAQSkZJRg==";
const source = `data:image/png;base64,${png}`;

vi.mock("../utils/chatAttachmentImage", () => ({
  encodeChatImage: vi.fn(async () => "data:image/jpeg;base64,/9j/4AAQSkZJRg=="),
}));

afterEach(() => {
  cleanup();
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

function mockCanvas() {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
    callback(new Blob(["only the selection"], { type: "image/png" }));
  });
  return drawImage;
}

it("freezes one tab still and saves repeated local crops without forwarding page clicks", async () => {
  mockLoadedImage();
  const drawImage = mockCanvas();

  const onSaveSnip = vi.fn();
  const onPageClick = vi.fn();
  const loadSnipFrame = vi.fn(async () => ({ source, title: "Frozen tab" }));
  const { rerender } = render(
    <ArcanaPreview source={source} loadSnipFrame={loadSnipFrame} onSaveSnip={onSaveSnip} onPageClick={onPageClick} disabled={false} />,
  );
  const frame = screen.getByRole("img", { name: "Arcana browser view" });
  fireEvent.click(screen.getByRole("button", { name: "Snip regions" }));
  await screen.findByRole("button", { name: "Finish snipping" });
  pointer("pointerdown", frame, 120, 120);
  const freshSource = arcanaImageSource(jpeg);
  rerender(<ArcanaPreview source={freshSource} loadSnipFrame={loadSnipFrame} onSaveSnip={onSaveSnip} onPageClick={onPageClick} disabled={false} />);
  expect(frame).toHaveAttribute("src", source);

  pointer("pointermove", frame, 260, 180);
  pointer("pointerup", frame, 260, 180);
  fireEvent.click(frame, { clientX: 260, clientY: 180 });
  await waitFor(() => expect(onSaveSnip).toHaveBeenCalledOnce());
  expect(drawImage).toHaveBeenCalledWith(frame, 100, 100, 700, 300, 0, 0, 700, 300);
  expect(onSaveSnip.mock.calls[0][0]).toMatchObject({
    name: "Arcana selection.png", type: "image/png",
  });
  expect(onSaveSnip.mock.calls[0][1]).toBe("Frozen tab");
  expect(frame).toHaveAttribute("src", source);

  pointer("pointerdown", frame, 125, 130);
  pointer("pointerup", frame, 220, 165);
  await waitFor(() => expect(onSaveSnip).toHaveBeenCalledTimes(2));
  expect(loadSnipFrame).toHaveBeenCalledOnce();
  expect(onPageClick).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Finish snipping" }));
  expect(frame).toHaveAttribute("src", freshSource);
});

it("leaves history untouched if the user exits or starts in the padding", async () => {
  mockLoadedImage();
  const onSaveSnip = vi.fn();
  render(<ArcanaPreview source={source} loadSnipFrame={async () => ({ source, title: "" })} onSaveSnip={onSaveSnip} disabled={false} />);
  const frame = screen.getByRole("img", { name: "Arcana browser view" });
  fireEvent.click(screen.getByRole("button", { name: "Snip regions" }));
  await screen.findByRole("button", { name: "Finish snipping" });
  pointer("pointerdown", frame, 120, 75);
  pointer("pointerup", frame, 250, 170);
  expect(onSaveSnip).not.toHaveBeenCalled();
  fireEvent.keyDown(frame, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Snip regions" })).toBeEnabled();
  expect(onSaveSnip).not.toHaveBeenCalled();
});

const activity: BrowserAutomationActivity = {
  page: { title: "Demo page", url: "https://example.invalid" },
  screenshot: { base64: png },
  log: [{ at: "recently", summary: "Reading the current page" }],
  blocked: null,
  takeOver: { active: false, needsYou: null },
};

it("reviews, renames, reuses and removes selected snips from the correct tab while honoring the draft limit", async () => {
  mockLoadedImage();
  mockCanvas();
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:arcana-crop"; }
    static revokeObjectURL = revoke;
  });
  let tabs: BrowserPreviewTabs = {
    sessionId: "arcana-session", activeTabId: "tab-a", tabs: [{ id: "tab-a", number: 1 }, { id: "tab-b", number: 2 }],
  };
  const getBrowserPreviewFrame = vi.fn(async (sessionId: string, tabId: string, _signal: AbortSignal) => ({
    sessionId, tabId, image: png, title: tabId === "tab-a" ? "First page" : "Second page",
  }));
  const client = {
    getBrowserActivity: async () => activity,
    getBrowserPreviewTabs: async () => tabs,
    getBrowserPreviewFrame,
  } as unknown as ManaBackendClient;

  function Draft() {
    const attachments = useChatAttachments();
    const history = useArcanaSnipHistory();
    const [showArcana, setShowArcana] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setShowArcana(!showArcana)}>Toggle Arcana</button>
        {showArcana && (
          <BrowserToolPanel client={client} snipHistory={history} onAttachImages={attachments.addImages}
            attachmentSlots={MAX_REPLY_IMAGES - attachments.images.length} />
        )}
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
  const snipOne = () => {
    const frame = screen.getByRole("img", { name: "Arcana browser view" });
    pointer("pointerdown", frame, 120, 120);
    pointer("pointerup", frame, 260, 180);
  };
  fireEvent.click(await screen.findByRole("button", { name: "Snip regions" }));
  await screen.findByRole("button", { name: "Finish snipping" });
  snipOne();
  await screen.findByRole("textbox", { name: "Name selection 1" });
  snipOne();
  await screen.findByRole("textbox", { name: "Name selection 2" });
  fireEvent.click(screen.getByRole("button", { name: "Finish snipping" }));
  expect(screen.queryByRole("list", { name: "Draft attachments" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Name selection 1" }), { target: { value: "Toolbar" } });
  fireEvent.click(screen.getAllByText("Review crop")[0]);
  expect(screen.getByRole("img", { name: "Selection 2" })).toHaveAttribute("src", "blob:arcana-crop");
  const attachBoth = () => {
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Toolbar" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Selection 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Add selected to draft" }));
  };
  attachBoth();
  await screen.findByText("Toolbar.png");
  await screen.findByText("Selection 2.png");
  for (let count = 2; count < MAX_REPLY_IMAGES; count += 2) {
    attachBoth();
    await waitFor(() => expect(screen.getAllByText("Toolbar.png")).toHaveLength((count + 2) / 2));
  }

  const tabPicker = screen.getByRole("combobox", { name: "Preview tab" });
  fireEvent.change(tabPicker, { target: { value: "tab-b" } });
  expect(screen.queryByRole("textbox", { name: "Name selection 1" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Snip regions" }));
  await screen.findByRole("button", { name: "Finish snipping" });
  snipOne();
  await screen.findByRole("textbox", { name: "Name selection 3" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Select Selection 3" }));
  expect(screen.getByRole("button", { name: "Add selected to draft" })).toBeDisabled();
  fireEvent.click(screen.getAllByRole("button", { name: "Remove image Toolbar.png" })[0]);
  fireEvent.click(screen.getByRole("button", { name: "Add selected to draft" }));
  await screen.findByText("Selection 3.png");
  expect(getBrowserPreviewFrame.mock.calls.map(([sessionId, tabId]) => [sessionId, tabId])).toEqual([
    ["arcana-session", "tab-a"], ["arcana-session", "tab-b"],
  ]);

  fireEvent.change(tabPicker, { target: { value: "tab-a" } });
  expect(screen.getByRole("textbox", { name: "Name selection 1" })).toHaveValue("Toolbar");
  expect(screen.queryByRole("textbox", { name: "Name selection 3" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Delete Toolbar" }));
  expect(screen.queryByRole("textbox", { name: "Name selection 1" })).toBeNull();
  expect(screen.getAllByText("Toolbar.png")).toHaveLength(MAX_REPLY_IMAGES / 2 - 1);
  expect(revoke).toHaveBeenCalled();

  const toggle = screen.getByRole("button", { name: "Toggle Arcana" });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await screen.findByRole("textbox", { name: "Name selection 2" });
  tabs = { ...tabs, sessionId: "new-arcana-session" };
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await screen.findByText("Draw regions on this tab to save them here.");
  expect(screen.queryByRole("textbox", { name: "Name selection 2" })).toBeNull();
});

it("keeps the most recent regions within the per-tab and session bounds", () => {
  const { result } = renderHook(useArcanaSnipHistory);
  const file = new File(["region"], "region.png", { type: "image/png" });
  act(() => result.current.setSession("browser-1"));
  act(() => {
    for (let i = 0; i < MAX_SNIPS_PER_TAB + 2; i++) {
      result.current.add("browser-1", { tabId: "overflow", tabNumber: 1, title: "", file });
    }
  });
  expect(result.current.snips).toHaveLength(MAX_SNIPS_PER_TAB);
  expect(result.current.snips[0].name).toBe("Selection 3");
  act(() => {
    for (const id of ["two", "three", "four"]) {
      for (let i = 0; i < MAX_SNIPS_PER_TAB; i++) {
        result.current.add("browser-1", { tabId: id, tabNumber: 2, title: "", file });
      }
    }
  });
  expect(result.current.snips).toHaveLength(24);
  expect(result.current.snips.some(({ tabId }) => tabId === "overflow")).toBe(false);
  act(() => result.current.setSession("browser-2"));
  act(() => result.current.add("browser-1", { tabId: "tab-a", tabNumber: 1, title: "", file }));
  expect(result.current.snips).toEqual([]);
});

it("shows the real passive navigation feed without requesting manual control", async () => {
  const getBrowserActivity = vi.fn(async () => activity);
  const getBrowserPreviewTabs = vi.fn(async () => ({ sessionId: null, activeTabId: null, tabs: [] }));
  const takeOverBrowser = vi.fn();
  const getBrowserManualFrame = vi.fn();
  const client = { getBrowserActivity, getBrowserPreviewTabs, takeOverBrowser, getBrowserManualFrame } as unknown as ManaBackendClient;
  function Panel() {
    const history = useArcanaSnipHistory();
    return <BrowserToolPanel client={client} snipHistory={history} onAttachImages={vi.fn()} attachmentSlots={MAX_REPLY_IMAGES} />;
  }
  render(<Panel />);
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
