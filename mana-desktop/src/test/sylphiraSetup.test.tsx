import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { expect, it, vi } from "vitest";
import type { ManaBackendClient } from "../api/backendClient";
import { FirstRunWizard } from "../onboarding/FirstRunWizard";
import type { ManaSettings } from "../types/mana";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

it.each([
  { label: "the Live2D package", formats: ["sprite", "live2d"], experimentalVrm: false },
  { label: "an experimental renderer", formats: ["sprite", "live2d", "vrm"], experimentalVrm: true },
  { label: "a build without Sylphira", formats: null, experimentalVrm: false },
])("shows the correct avatar import filters for $label", async ({ formats, experimentalVrm }) => {
  vi.mocked(open).mockReset().mockResolvedValue(null);
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "get_sylphira_formats" && formats) return formats as never;
    throw new Error("Unavailable in this fixture");
  });
  render(<FirstRunWizard
    client={{} as ManaBackendClient}
    settings={{ activeAvatarSlug: null } as ManaSettings}
    backendStarting
    onUpdateSettings={vi.fn()}
    onClose={vi.fn()}
  />);

  fireEvent.click(screen.getByRole("button", { name: "Import avatar…" }));
  const filters = [{ name: "Live2D model ZIP", extensions: ["zip"] }];
  if (experimentalVrm) filters.push({ name: "Experimental VRM model", extensions: ["vrm"] });
  await waitFor(() => expect(open).toHaveBeenCalledWith({ filters }));
});
