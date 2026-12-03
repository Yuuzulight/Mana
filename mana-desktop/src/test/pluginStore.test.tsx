import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { PluginStorePanel } from "../components/PluginStorePanel";
import type { ManaBackendClient } from "../api/backendClient";
import type { PluginStoreResponse } from "../types/mana";

function makeStoreResponse(overrides: Partial<PluginStoreResponse> = {}): PluginStoreResponse {
  const installed = overrides.installed ?? [
    {
      name: "installed-plugin",
      version: "1.0.0",
      description: "Installed custom plugin",
      installed: true,
      enabled: false,
    },
  ];
  const available = overrides.available ?? [
    {
      name: "official-plugin",
      url: "https://github.com/Yuuzulight/Mana/tree/main/tools/plugins/official-plugin/",
      description: "Official Mana plugin from GitHub",
      installed: false,
    },
  ];
  return {
    installed,
    available,
    all: overrides.all ?? [...installed, ...available],
    plugins: overrides.plugins ?? [...installed, ...available],
    addons: overrides.addons ?? [],
  };
}

function makeFakeClient(store = makeStoreResponse()) {
  return {
    getPluginStore: vi.fn().mockResolvedValue(store),
    installPlugin: vi.fn().mockResolvedValue({ success: true, name: "new-plugin", version: "0.1.0" }),
    uninstallPlugin: vi.fn().mockResolvedValue({ success: true, name: "installed-plugin" }),
    toggleStorePlugin: vi.fn().mockResolvedValue({ success: true, name: "installed-plugin", enabled: true }),
  } as unknown as ManaBackendClient;
}

describe("PluginStorePanel (#561)", () => {
  it("renders installed and available plugins from the store", async () => {
    const client = makeFakeClient();
    render(<PluginStorePanel client={client} />);

    expect(await screen.findByText("installed-plugin")).toBeInTheDocument();
    expect(screen.getByText("official-plugin")).toBeInTheDocument();
  });

  it("installs a plugin from a GitHub URL and refreshes the list", async () => {
    const client = makeFakeClient();
    render(<PluginStorePanel client={client} />);
    await screen.findByText("installed-plugin");

    fireEvent.change(screen.getByLabelText("Plugin URL or path"), {
      target: { value: "https://github.com/owner/new-plugin" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Install Plugin/i }));

    await waitFor(() => {
      expect(client.installPlugin).toHaveBeenCalledWith("github", "https://github.com/owner/new-plugin");
    });
    expect(await screen.findByText(/Installed new-plugin v0\.1\.0/i)).toBeInTheDocument();
    expect(client.getPluginStore).toHaveBeenCalledTimes(2);
  });

  it("switches to local source mode and submits a local folder or zip path", async () => {
    const client = makeFakeClient();
    render(<PluginStorePanel client={client} />);
    await screen.findByText("installed-plugin");

    fireEvent.change(screen.getByLabelText("Plugin source type"), {
      target: { value: "local" },
    });
    fireEvent.change(screen.getByLabelText("Plugin URL or path"), {
      target: { value: "C:\\Users\\me\\my-plugin" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Install Plugin/i }));

    await waitFor(() => {
      expect(client.installPlugin).toHaveBeenCalledWith("local", "C:\\Users\\me\\my-plugin");
    });
  });

  it("rejects non-https GitHub URLs with an inline validation error", async () => {
    const client = makeFakeClient();
    render(<PluginStorePanel client={client} />);
    await screen.findByText("installed-plugin");

    fireEvent.change(screen.getByLabelText("Plugin URL or path"), {
      target: { value: "http://github.com/owner/insecure" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Install Plugin/i }));

    expect(await screen.findByText(/must start with https:\/\//i)).toBeInTheDocument();
    expect(client.installPlugin).not.toHaveBeenCalled();
  });

  it("toggles and uninstalls an installed plugin", async () => {
    const client = makeFakeClient();
    render(<PluginStorePanel client={client} />);
    await screen.findByText("installed-plugin");

    fireEvent.click(screen.getByRole("button", { name: "Enable" }));
    await waitFor(() => {
      expect(client.toggleStorePlugin).toHaveBeenCalledWith("installed-plugin", true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Uninstall installed-plugin" }));
    await waitFor(() => {
      expect(client.uninstallPlugin).toHaveBeenCalledWith("installed-plugin");
    });
  });
});
