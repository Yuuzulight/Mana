import { afterEach, describe, expect, it, vi } from "vitest";
import { ManaBackendClient } from "../api/backendClient";
import type { SetupInstalls } from "../types/setup";

describe("Mana backend transport for setup and coding teams", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the selected verified build variant and reads progress from its dedicated endpoint", async () => {
    const progress: SetupInstalls = {
      llama: { state: "running", step: "Downloading", percent: 20, error: null },
    };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ progress }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ progress }));
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient("http://127.0.0.1:5005", "launcher-key");

    const offer = {
      target: "llama", id: "llama-build", label: "llama.cpp", tier: "cpu",
      buildVariant: "bin-win-cpu-x64", sizeBytes: 10, digestAvailable: true,
    } as const;
    await expect(client.installSetupOffer(offer)).resolves.toEqual(progress);
    await expect(client.getSetupInstalls()).resolves.toEqual(progress);

    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:5005/setup/backends/install", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-token": "launcher-key" },
      body: JSON.stringify({ target: "llama", tier: "bin-win-cpu-x64", modelId: "llama-build", background: true }),
    });
    expect(fetch).toHaveBeenNthCalledWith(2, "http://127.0.0.1:5005/setup/backends/progress", {
      headers: { "x-admin-token": "launcher-key" },
    });
  });

  it("sends only the specific cloud agents approved for a team", async () => {
    const team = { id: "team-1", status: "running" };
    const fetch = vi.fn().mockResolvedValue(Response.json({ team }, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient("http://127.0.0.1:5005", "launcher-key");

    await expect(client.approveCodingTeam("team-1", ["codex"])).resolves.toEqual(team);

    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:5005/coding-hub/teams/team-1/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-token": "launcher-key" },
      body: JSON.stringify({ approvedCloudAgents: ["codex"], background: true }),
    });
  });
});
