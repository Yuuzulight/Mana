import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ManaBackendClient } from "../api/backendClient";
import { MemoryWorkspaceView } from "../components/MemoryWorkspaceView";
import type { MemoryWorkspace } from "../types/memoryWorkspace";

it("browses facts and skills, reviews linked evidence, and masks cached private data", async () => {
  const source = { id: "source", key: "station", text: "Sensor Alpha is located in Station Blue.",
    source: "user_stated", visibility: "private", updatedAt: null } as const;
  const workspace: MemoryWorkspace = {
    publicScope: false,
    folders: {
      memory: [{ category: "projects", entries: [{ label: source.key, description: source.text, visibility: "private" }] }],
      skills: [{ category: "writing", entries: [{ label: "private-skill", description: "Draft notes", visibility: "private" }] }],
    },
    hypotheses: [{
      id: "suggestion",
      schemaVersion: 1,
      kind: "inference",
      topic: "Sensor Alpha",
      text: "Sensor Alpha is located in Region East.",
      confidence: "supported-by-premises",
      alternatives: [{ label: "Region East", evidence: [source] }, { label: "Unknown", evidence: [] }],
    }],
  };
  const confirmMemoryInference = vi.fn().mockResolvedValue(undefined);
  const getMemoryWorkspaceSkill = vi.fn().mockResolvedValue({ name: "private-skill", body: "Private skill contents." });
  const client = {
    getMemoryWorkspace: vi.fn().mockResolvedValue(workspace),
    confirmMemoryInference,
    getMemoryWorkspaceSkill,
  } as unknown as ManaBackendClient;
  const onConfirm = vi.fn().mockResolvedValue(undefined);
  const view = render(<MemoryWorkspaceView client={client} privateScope onConfirm={onConfirm} />);
  fireEvent.click(await screen.findByRole("button", { name: "Browse memory and skills" }));
  fireEvent.click(screen.getByRole("button", { name: /projects/ }));
  expect(screen.getByText(source.text)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Hypotheses" }));
  expect(screen.getByText(/Station Blue.*station, user stated/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Confirm and save fact" }));
  expect(confirmMemoryInference).toHaveBeenCalledWith("suggestion");
  await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());

  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  fireEvent.click(screen.getByRole("button", { name: /writing/ }));
  fireEvent.click(screen.getByRole("button", { name: "private-skill" }));
  expect(await screen.findByText("Private skill contents.")).toBeTruthy();
  expect(getMemoryWorkspaceSkill).toHaveBeenCalledWith("private-skill");
  await act(async () => view.rerender(<MemoryWorkspaceView client={client} privateScope={false} onConfirm={onConfirm} />));
  expect(screen.queryByText("Private skill contents.")).toBeNull();
  expect(screen.queryByText("Draft notes")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Hypotheses" }));
  expect(screen.queryByText(/Sensor Alpha/)).toBeNull();
});
