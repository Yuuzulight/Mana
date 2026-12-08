import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { AttachmentCitations } from "../components/AttachmentCitations";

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
