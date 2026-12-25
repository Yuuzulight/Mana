import { CopyReply } from "../components/CopyReply";
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HoldAction } from "../components/HoldAction";
import { advance, canWipe, outerRadius, tooltipDelay } from "../utils/craft";

afterEach(() => { vi.useRealTimers(); });

it("requires a continuous hold and locks pending work", () => {
  const holding = advance("idle", "start");
  expect(advance(advance(holding, "cancel"), "elapsed")).toBe("idle");
  const pending = advance(holding, "elapsed");
  expect(pending).toBe("pending");
  expect(advance(pending, "cancel")).toBe("pending");
  expect(advance(pending, "start")).toBe("pending");
  expect(advance(pending, "reset")).toBe("idle");
});

it.each([" ", "Enter"])("cancels early release and ignores repeats for %s", async key => {
  vi.useFakeTimers();
  const perform = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});
  render(<HoldAction label="Delete" perform={perform} refresh={refresh}>X</HoldAction>);
  const button = screen.getByRole("button", { name: /Delete/ });
  fireEvent.keyDown(button, { key });
  act(() => vi.advanceTimersByTime(1999));
  fireEvent.keyUp(button, { key });
  act(() => vi.advanceTimersByTime(5));
  expect(perform).not.toHaveBeenCalled();
  fireEvent.keyDown(button, { key });
  fireEvent.keyDown(button, { key, repeat: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(perform).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("keeps corners concentric", () => {
  expect(outerRadius(8, 20)).toBe(28);
  expect(outerRadius(4.5, 0)).toBe(4.5);
});

it("only skips the initial delay within the sibling grace period", () => {
  expect(tooltipDelay(0, null)).toBe(450);
  expect(tooltipDelay(309, 10)).toBe(0);
  expect(tooltipDelay(310, 10)).toBe(450);
});

it("requires both transition support and motion permission", () => {
  expect(canWipe(true, true)).toBe(false);
  expect(canWipe(false, false)).toBe(false);
  expect(canWipe(true, false)).toBe(true);
});

it("cancels a captured pointer before the deadline", async () => {
  vi.useFakeTimers();
  const perform = vi.fn();
  const refresh = vi.fn();
  render(<HoldAction label="Delete" perform={perform} refresh={refresh}>X</HoldAction>);
  const button = screen.getByRole("button");
  button.setPointerCapture = vi.fn();
  const down = createEvent.pointerDown(button);
  Object.assign(down, { button: 0, isPrimary: true, pointerId: 4 });
  fireEvent(button, down);
  expect(button.setPointerCapture).toHaveBeenCalledWith(4);
  expect(button.dataset.phase).toBe("holding");
  act(() => vi.advanceTimersByTime(1999));
  fireEvent.pointerCancel(button);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(button.dataset.phase).toBe("idle");
  expect(perform).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("does not repeat a successful mutation after refresh fails", async () => {
  vi.useFakeTimers();
  const perform = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn().mockRejectedValue(new Error("offline"));
  render(<HoldAction label="Delete" perform={perform} refresh={refresh}>X</HoldAction>);
  const button = screen.getByRole("button");
  for (let i = 0; i < 2; i++) {
    fireEvent.keyDown(button, { key: "Enter" });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    fireEvent.keyUp(button, { key: "Enter" });
  }
  expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed");
  expect(button).toBeDisabled();
  expect(perform).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("shows a temporary check only after clipboard success", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    render(<CopyReply text="visible reply" />);
    const button = screen.getByRole("button");
    await act(async () => { fireEvent.click(button); });
    expect(writeText).toHaveBeenCalledWith("visible reply");
    expect(button.querySelector(".lucide-check")).toBeTruthy();
    act(() => vi.advanceTimersByTime(1500));
    expect(button.querySelector(".lucide-copy")).toBeTruthy();
    await act(async () => { fireEvent.click(button); });
    expect(button).toHaveTextContent("Copy failed");
    expect(button.querySelector(".lucide-check")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
