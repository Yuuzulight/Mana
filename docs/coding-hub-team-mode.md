# Coding-Hub Team Mode (#703)

Team mode lets Mana act as a lightweight team leader over the `#702` coding-agent hub: splitting a big goal into concrete work pieces, waiting for explicit plan approval, running pieces in isolated worktrees under strict concurrency caps, checking completion against the goal, and presenting one combined review.

There is no role-playing agent chatter—pieces are direct, actionable work items executed by hub adapters (`local`, `claude-code`, `codex`, or custom registered adapters).

## Workflow

1. **Propose a plan (`proposePlan` / `POST /coding-hub/teams`)**:
   - `node-bot/coding-hub/team-planner.js` splits a goal into pieces (`[{ id, title, task, agentId, expectedFiles, dependsOn }]`) or validates caller-provided pieces.
   - The team starts in `awaiting_plan_approval`. No worktree is created and no piece runs until the user approves.
2. **Edit before approval (`updatePlan` / `PATCH /coding-hub/teams/:id/plan`)**:
   - Add, remove, edit, or reassign pieces before approval.
   - Re-runs overlapping-file detection and conflict serialization/flagging.
3. **Approve & run (`approvePlan` / `POST /coding-hub/teams/:id/approve`)**:
   - Preserves `#702` cloud-agent consent: any `cloud` piece requires explicit approval (`approvedCloudAgents` or `approvedCloud: true`); otherwise the team pauses in `awaiting_cloud_approval` without starting.
   - `node-bot/coding-hub/team-scheduler.js` executes pieces in isolated git worktrees via `coding-hub` (`createWorktree`, `collectWorktreeChanges`, `cleanupWorktree`).
4. **Live steering (`GET /agent/activity`, `stop`, `redirect`)**:
   - Each running piece is published to `agentActivity` with `teamId`, `pieceId`, `title`, `agentId`, `status`, and `elapsedMs`.
   - The Windows launcher's `AgentActivityPanel` renders a multi-row roster with per-piece **Stop** and **Redirect** controls.
5. **Completion verification & combined review**:
   - When pieces finish, `team-coordinator.js` verifies completion against the goal (`completionCheck`) and builds **one `combinedReview`** containing:
     - All pending edit proposals (`zedIntegration`) and `pendingReviews` from succeeded pieces.
     - Explicit status and failure/stop details for every failed, stopped, or skipped piece.
     - Any overlapping changed files across succeeded pieces.
   - The user's real branch remains completely untouched until proposals/reviews are explicitly approved.

## Concurrency Caps

Enforced by `node-bot/coding-hub/team-scheduler.js`:

- **Max 3 concurrent pieces** across the hub (`maxConcurrent = 3`).
- **At most 1 concurrent `local` piece** (`maxLocalConcurrent = 1`), since one local model shares one GPU. Cloud pieces can still fill remaining slots alongside 1 active local piece.
- **`dependsOn` edges** are respected, and failure is isolated: a failed or stopped piece never sinks independent sibling pieces. (Pieces blocked by a failed/stopped dependency are marked `skipped` cleanly without deadlocking.)

## File-Conflict Handling

`team-planner.js` normalizes `expectedFiles` (handling `./`, `\`, trailing `/`, and rejecting `..` traversal) and checks pairwise overlaps including directory prefixes (e.g. `src/` overlaps `src/math.js`):

- Records structured `fileConflicts` (`{ pieceA, pieceB, files, overlaps, resolution, serializedAfter }`).
- When `autoSerializeConflicts` is `true` (default), conflicting pieces are automatically serialized via `dependsOn`.
- When `autoSerializeConflicts` is `false`, conflicts are explicitly flagged (`resolution: "flagged"`, `hasFileConflict: true`) on the plan and affected pieces.

## HTTP API

All `/coding-hub/teams*` routes are admin-gated (`checkAdminAuth`), rate-limited (`express-rate-limit`), validate `:id` and `:pieceId` against `/^[A-Za-z0-9_-]{1,80}$/`, and return `403 Forbidden` for satellite device tokens.

| Method & Path | Purpose |
| --- | --- |
| `POST /coding-hub/teams` | Propose a team plan (`awaiting_plan_approval`) |
| `GET /coding-hub/teams` | List team runs |
| `GET /coding-hub/teams/:id` | Get team status, pieces, file conflicts, and `combinedReview` |
| `PATCH /coding-hub/teams/:id/plan` | Edit/add/remove/reassign pieces before approval |
| `POST /coding-hub/teams/:id/approve` | Approve plan (and `approvedCloudAgents`) and execute pieces |
| `POST /coding-hub/teams/:id/pieces/:pieceId/stop` | Stop one running or queued piece without sinking siblings |
| `POST /coding-hub/teams/:id/pieces/:pieceId/redirect` | Redirect one queued or running piece with new `guidance` |
| `POST /coding-hub/teams/:id/cancel` | Cancel a waiting or running team |
