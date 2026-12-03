# Coding-Agent Hub (#702)

Mana's coding-agent hub lets her delegate coding tasks across pluggable coding agents—her own local agent (`local`), Claude Code (`claude-code`), and Codex (`codex`)—behind one isolated git worktree and per-change review workflow.

## Architecture

- **`node-bot/coding-hub/worktree-manager.js`**: `execFile`-only git worktree manager (`createWorktree`, `collectWorktreeChanges`, `cleanupWorktree`). Creates isolated detached git worktrees in a temporary directory and extracts unified diffs (`diff` / `Diff.createTwoFilesPatch`) plus before/after contents for modified, added, and deleted files.
- **`node-bot/coding-hub/agent-adapters.js`**: Pluggable registry (`createAgentRegistry`) with uniform adapter contract:
  `{ id, name, kind: "local" | "cloud", isAvailable(), run({ task, worktreePath, signal, onProgress }) }`.
  Built-in adapters:
  - `local` (`kind: "local"`): Mana's own local coding agent.
  - `claude-code` (`kind: "cloud"`): wraps `ai/claude-code-runner.js` and `claudeCodeAvailable`.
  - `codex` (`kind: "cloud"`): wraps `codex` / `MANA_CODEX_BIN` via `execFile`.
- **`node-bot/coding-hub/handoff-policy.js`**: Local-first selection, explicit prompt parsing (`"have Codex do it"`, `"use Claude Code"`), handoff suggestion heuristics, and hard cloud-consent enforcement.
- **`node-bot/coding-hub/preferences-store.js`**: Atomic JSON persistence (`node-bot/data/coding-hub-preferences.json`) mapping normalized `projectPath` -> `{ preferredAgent, updatedAt }`.
- **`node-bot/coding-hub/coding-hub.js`**: Orchestrates worktrees, adapter execution, `agentActivity` + `/ws/tray` `"working"` progress relay (`#661`), local failure tracking, cloud approval/cancellation, and conversion into pending review entries.
- **`node-bot/routes/coding-hub.js`**: Admin-gated, rate-limited Express routes wired in `node-bot/server.js`.

## Selection & Cloud Consent Rules

1. **Local-first default**: Tasks default to `local` (free, private, offline).
2. **Explicit naming & per-project preferences**:
   - Explicit `agent` parameter or prompt phrasing (`"have Codex do it"`, `"use Claude Code"`) overrides the default.
   - Otherwise, a saved per-project preference is used if present.
3. **Handoff suggestions**: When running locally, Mana suggests handing off (`"This looks big - want me to hand it to Claude Code?"`) on big-task indicators (`many_files` >= 5, `failing_tests`, `"refactor"`, or `long_goal` >= 300 chars / 50 words) and after `>= 2` consecutive local failures on the project.
4. **Hard cloud-consent gate**: Any `kind: "cloud"` agent (`claude-code`, `codex`, or custom cloud adapters) **never executes automatically** without explicit approval (`approvedCloud: true` or `POST /coding-hub/runs/:id/approve`). Without it, the run pauses in `awaiting_cloud_approval` with no worktree created.

## Worktree-to-Review Flow

1. On execution, `worktreeManager.createWorktree` creates an isolated detached git worktree at `baseRef` (default `HEAD`). The user's real branch and working tree remain untouched.
2. Adapter progress relays to `agentActivity` and `/ws/tray` (`type: "coding-hub"`, `state: "working"`, `working: true`).
3. When the agent finishes, `worktreeManager.collectWorktreeChanges` inspects tracked changes vs `baseCommit` and untracked new files:
   - **Modified files** are converted into normal pending edit proposals via `zedIntegration.createEditProposal` (visible in `/editors/workspace/proposals`).
   - **Added and deleted files** are recorded as safe pending review entries (`pendingReviews`) without modifying the real branch before approval.
4. The temporary worktree is always cleaned up (`cleanupWorktree`) on completion, failure, or cancellation.

## HTTP API

All `/coding-hub/*` endpoints require admin authentication (`checkAdminAuth`), use `express-rate-limit`, and are excluded from `admin-key.js`'s satellite allowlist (satellite device tokens receive `403 Forbidden`).

| Method & Path | Purpose |
| --- | --- |
| `GET /coding-hub/agents` | List registered agents and live availability |
| `GET /coding-hub/preferences` | Get one (`?projectPath=...`) or all per-project preferences |
| `PUT /coding-hub/preferences` | Save or clear per-project preferred agent |
| `POST /coding-hub/runs` | Start a run (or pause in `awaiting_cloud_approval` for cloud agents) |
| `GET /coding-hub/runs` | List coding-hub runs |
| `GET /coding-hub/runs/:id` | Get a specific run, progress, proposals, and pending reviews |
| `POST /coding-hub/runs/:id/approve` | Explicitly approve and run a `awaiting_cloud_approval` cloud run |
| `POST /coding-hub/runs/:id/cancel` | Cancel a waiting or in-flight run |
