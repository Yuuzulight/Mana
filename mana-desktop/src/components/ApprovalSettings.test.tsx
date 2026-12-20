import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ManaBackendClient } from "../api/backendClient";
import { TasksAndProposalsPanel } from "./TasksAndProposalsPanel";
import { ApprovalSettings } from "./SettingsView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("all five decisions use the authenticated approval endpoint", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const client = new ManaBackendClient("http://localhost", "test");
  for (const decision of ["allow-once", "allow-session", "always-allow", "deny", "never"] as const) {
    await client.decideApproval("a/b", decision);
    expect(fetch).toHaveBeenLastCalledWith("http://localhost/approvals/a%2Fb/decide", expect.objectContaining({
      method: "POST", body: JSON.stringify({ decision }),
      headers: expect.objectContaining({ "x-admin-token": "test" }),
    }));
  }
});

test.each(["Tool approval", "Git danger"])("%s off waits for explicit confirmation", async label => {
  const modes = { local: "once", github: "once", danger: "ask" };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const mode = init.body ? "off" : "ask";
    return Response.json(url.endsWith("tool-mode") ? { mode } : { modes: { ...modes, danger: mode } });
  });
  vi.stubGlobal("fetch", fetch);
  render(<ApprovalSettings client={new ManaBackendClient()} />);
  const select = await screen.findByLabelText(label);
  const dialog = document.querySelector("dialog")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  fireEvent.change(select, { target: { value: "off" } });
  expect(dialog.open).toBe(true);
  expect(select).toHaveValue("ask");
  dialog.close();
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.change(select, { target: { value: "off" } });
  fireEvent.click(screen.getByText("Accept risk and turn off"));
  await waitFor(() => expect(select).toHaveValue("off"));
  const tool = label === "Tool approval";
  expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining(tool ? "/approvals/tool-mode" : "/approvals/git-mode"),
    expect.objectContaining({ method: "POST", body: JSON.stringify(tool ? { mode: "off" } : { tier: "danger", mode: "off" }) }));
});

vi.mock("../api/backgroundTasks", () => ({
  refreshBackgroundTasks: vi.fn(),
  useBackgroundTasks: () => [],
}));

test("forced review shows tool details and suppresses reusable grants", async () => {
  const client = new ManaBackendClient();
  vi.spyOn(client, "getApprovals").mockResolvedValue({ pending: [{
    id: "one", payload: { name: "desktop_control__click", args: { x: 12 } },
    details: { tier: "write" }, flags: ["outside source"], forceReview: true,
  }] });
  vi.spyOn(client, "getEditorProposals").mockResolvedValue({ proposals: [] });
  render(<TasksAndProposalsPanel client={client} />);
  expect(await screen.findByText("desktop_control__click")).toBeInTheDocument();
  expect(screen.getByText(/outside source/)).toHaveTextContent("write");
  expect(screen.getByText("Allow once")).toBeInTheDocument();
  expect(screen.queryByText("Always allow")).toBeNull();
  expect(screen.queryByText("Allow for session")).toBeNull();
});
