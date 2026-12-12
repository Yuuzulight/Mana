import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { resetBackgroundTasksForTests } from "../api/backgroundTasks";
import type { ManaBackendClient } from "../api/backendClient";
import { TasksAndProposalsPanel } from "../components/TasksAndProposalsPanel";
import type { CodingPiece, CodingPiecePlan, CodingTeam } from "../types/codingTeams";

afterEach(() => {
  cleanup();
  resetBackgroundTasksForTests();
});

const draftPiece: CodingPiece = {
  id: "review-tests",
  title: "Review tests",
  task: "Review tests for incorrect expectations",
  agentId: "local",
  agentName: "Local model",
  status: "awaiting_plan_approval",
  expectedFiles: ["tests/check.test.ts"],
  dependsOn: [],
  progress: [],
  changedFiles: [],
};

const draft: CodingTeam = {
  id: "team-01",
  goal: "Review the tests",
  projectPath: "/workspace/sample-project",
  status: "awaiting_plan_approval",
  pieces: [draftPiece],
  fileConflicts: [],
  requiredCloudAgents: [],
  unapprovedCloudAgents: [],
  combinedReview: null,
};

function stubClient() {
  let teams: CodingTeam[] = [];
  const store = (team: CodingTeam) => {
    teams = [team];
    return team;
  };

  const client = {
    getBackgroundTasks: vi.fn(async () => ({ tasks: [] })),
    getApprovals: vi.fn(async () => ({ pending: [] })),
    getEditorProposals: vi.fn(async () => ({ proposals: [] })),
    listCodingAgents: vi.fn(async () => [
      { id: "local", name: "Local model", kind: "local", available: true },
      { id: "codex", name: "Codex", kind: "cloud", available: true },
    ]),
    listCodingTeams: vi.fn(async () => teams),
    proposeCodingTeam: vi.fn(async () => store(draft)),
    editCodingTeam: vi.fn(async (_teamId: string, pieces: CodingPiecePlan[]) => store({
      ...draft,
      pieces: pieces.map((piece) => ({ ...draftPiece, ...piece, agentName: "Codex" })),
      requiredCloudAgents: [{ agentId: "codex", agentName: "Codex", pieceIds: [draftPiece.id] }],
      unapprovedCloudAgents: ["codex"],
    })),
    approveCodingTeam: vi.fn(async () => store({
      ...teams[0],
      status: "running",
      pieces: teams[0].pieces.map((piece) => ({
        ...piece,
        status: "running",
        progress: [{ stage: "working", message: "Reviewing tests", percent: 40 }],
      })),
      unapprovedCloudAgents: [],
    })),
    redirectCodingPiece: vi.fn(async (_teamId: string, pieceId: string, guidance: string) => store({
      ...teams[0],
      pieces: teams[0].pieces.map((piece) => piece.id === pieceId ? { ...piece, redirectGuidance: guidance } : piece),
    })),
    stopCodingPiece: vi.fn(async () => store({
      ...teams[0],
      status: "partial",
      pieces: [
        { ...teams[0].pieces[0], status: "stopped" },
        { ...teams[0].pieces[1], status: "completed" },
      ],
      combinedReview: {
        summary: "Review is ready for completed work.",
        overlappingChangedFiles: [],
        pendingReviews: [{ id: "review-01", relativePath: "tests/check.test.ts", diff: "+test expectation" }],
      },
    })),
  };

  return { client, store };
}

it("drafts and edits a plan in Tasks, then requires an explicit approval for the named cloud agent", async () => {
  const { client } = stubClient();
  render(<TasksAndProposalsPanel client={client as unknown as ManaBackendClient} />);

  fireEvent.click(screen.getByRole("button", { name: "Show coding teams" }));
  const teamPanel = screen.getByRole("region", { name: "Coding teams" });
  fireEvent.change(within(teamPanel).getByLabelText("Git project folder"), { target: { value: draft.projectPath } });
  fireEvent.change(within(teamPanel).getByLabelText("Goal"), { target: { value: draft.goal } });
  fireEvent.click(within(teamPanel).getByRole("button", { name: "Draft team plan" }));

  await within(teamPanel).findByText("Plan ready for review");
  expect(client.proposeCodingTeam).toHaveBeenCalledWith(draft.goal, draft.projectPath);
  expect(client.approveCodingTeam).not.toHaveBeenCalled();

  fireEvent.click(within(teamPanel).getByText("Edit assignment"));
  fireEvent.change(within(teamPanel).getByLabelText("Agent"), { target: { value: "codex" } });
  fireEvent.change(within(teamPanel).getByLabelText("Task"), { target: { value: "Check edge cases" } });
  fireEvent.click(within(teamPanel).getByRole("button", { name: "Save assignment" }));

  const approve = await within(teamPanel).findByRole("button", { name: "Approve plan and allow Codex" });
  expect(client.editCodingTeam).toHaveBeenCalledWith(draft.id, [{
    id: draftPiece.id,
    title: draftPiece.title,
    task: "Check edge cases",
    agentId: "codex",
    expectedFiles: draftPiece.expectedFiles,
    dependsOn: draftPiece.dependsOn,
  }]);
  expect(client.approveCodingTeam).not.toHaveBeenCalled();

  fireEvent.click(approve);
  expect(client.approveCodingTeam).toHaveBeenCalledWith(draft.id, ["codex"]);
  expect(await within(teamPanel).findByText("Reviewing tests")).toBeVisible();
  expect(within(teamPanel).getByRole("progressbar", { name: "Progress for Review tests" })).toHaveAttribute("value", "40");
});

it("redirects and stops a single assignment and surfaces the combined review", async () => {
  const { client, store } = stubClient();
  store({
    ...draft,
    status: "running",
    pieces: [
      { ...draftPiece, status: "running" },
      { ...draftPiece, id: "update-tests", title: "Update tests", status: "running" },
    ],
  });
  render(<TasksAndProposalsPanel client={client as unknown as ManaBackendClient} />);

  fireEvent.click(screen.getByRole("button", { name: "Show coding teams" }));
  const teamPanel = screen.getByRole("region", { name: "Coding teams" });
  const assignment = (await within(teamPanel).findByRole("heading", { name: "Review tests" })).closest("li")!;
  fireEvent.click(within(assignment).getByText("Redirect assignment"));
  fireEvent.change(within(assignment).getByLabelText("New guidance"), { target: { value: "  Focus on empty input  " } });
  fireEvent.click(within(assignment).getByRole("button", { name: "Send guidance" }));
  expect(client.redirectCodingPiece).toHaveBeenCalledWith(draft.id, draftPiece.id, "Focus on empty input");
  await within(teamPanel).findByText("Latest guidance · Focus on empty input");
  await waitFor(() => expect(within(assignment).getByLabelText("New guidance")).toHaveValue(""));

  fireEvent.click(within(teamPanel).getByRole("button", { name: "Stop assignment Review tests" }));
  expect(client.stopCodingPiece).toHaveBeenCalledWith(draft.id, draftPiece.id);
  expect(await within(teamPanel).findByRole("heading", { name: "Combined review" })).toBeVisible();
  const file = within(teamPanel).getByText("tests/check.test.ts");
  fireEvent.click(file);
  expect(within(teamPanel).getByText("+test expectation")).toBeVisible();
  expect(within(teamPanel).queryByRole("button", { name: "Stop assignment Review tests" })).not.toBeInTheDocument();
});
