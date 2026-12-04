# dsh-checkpoint

English | [中文](README.zh.md)

Git-snapshot **checkpoint/rollback** capability for [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (`dsh`).

Roll a session back to a previous **user turn**: the files changed since that turn are restored, the conversation continues in a forked session seeded at the turn boundary, and the browser half opens that fork, so the discarded tail disappears from the transcript — the native dsh equivalent of an opencode-style restore. In a non-git worktree only the conversation rollback happens and the tool result says so.

> **Status:** the Host half is verified against DSH 0.2.2-rc.5 (capture, tools,
> command, browser route, fork, undo). The browser half is now a classic-script
> `__ModuleLoader__` module that renders the rewind rule; it has **not** been
> exercised in a live browser yet. Sections below that describe the browser half
> as an ESM bundle watching `tool/result.meta` describe the previous design and
> are kept only as history — see "Rewind rule (browser half)" instead.

## Design

- **Capture granularity: per turn**, not per model step. One turn = one user interaction plus its agent work, so rollback points land exactly on user-initiated nodes. `turn/start` captures the pre-turn tree; `turn/end` stores the post-turn tree, the changed paths, a short user-message label, and the `turn/end` event seq. Per-step capture is explicitly out of scope.
- **Storage: an isolated git object database** per session at `<dataDir>/checkpoint/<sessionId>/git/` (`git init` with `GIT_DIR`/`GIT_WORK_TREE`), holding **tree hashes only** — no commits, branches, or refs in the user's repo. When the workspace is already a git repo, the store is seeded from it via `objects/info/alternates` plus a copied index, so already-hashed blobs are reused (near-zero cost on large repos). Ignored files are skipped; untracked files above a size cap (default 2 MiB) are skipped.
- **Snapshot index is a plugin-owned file** at `<dataDir>/checkpoint/<sessionId>/index.json` (version 2: `points` per turn plus a separate `undos` list). See §Task 0 for why the index does not live in the session log.
- **Git detection with graceful degradation**: resolve a git worktree once per session (`git rev-parse --is-inside-work-tree`). Git repo → file+conversation rollback. Not a git repo (or no `git` binary) → conversation-only rollback; `checkpoint_list` reports `isGitRepo: false` and `checkpoint_restore` never touches files.
- **Rollback = fork + reseed**, preserving the append-only session-log invariant. The conversation is forked at the target turn's inclusive `turn/end` seq; the git layer restores files to the same boundary. There is no in-place truncation, so the human transcript stays durable while the model continues in the clean child.
- **Fork through the Session Controller when present** (`ctx.sessionController.fork`): the child is agent-composed with the source's preset, model selection, persistence, and workspace attachment, so it is immediately continuable and visible in the UI. A bare `ctx.sessions.fork` is the fallback for minimal compositions (unit/smoke harnesses).
- **Rollback points survive repeated rewinds**: every fork writes `lineage.json` (`{ parentSessionId, forkedTurn }`) in the child's state directory. `checkpoint_list` and `checkpoint_restore` merge inherited points (turn ≤ forkedTurn) with the child's own, and the child's git store reads the ancestors' object databases through alternates, so restoring further back from a child works.
- **Staged revert**: before restoring, the current tree is captured into an `undos` record with a negative id. Undo ids are decoupled from turn numbers, so the restore turn's own capture can never overwrite them.

## Task 0 — spike outcome (option B)

Question: **can this plugin's live events carry `ignorable: true`?** Answer: **no**.

- `Session.append` (`packages/core/session/src/index.ts`) builds the envelope from `{ type, seq, time, data, surfaceOp?, sourceEventSeqs? }` only; `SurfaceIntent` has no further fields. The live path has no channel for the marker.
- The persistence read path (`session-persistence/src/coordinator.ts`, the unknown-type guard) refuses any event type outside `KNOWN_SESSION_EVENT_TYPES` unless the persisted envelope carries `ignorable: true`.
- No producer in the harness writes `ignorable: true`; the seed/restore envelope validator accepts the key, but live production cannot reach it.

Consequence: the plugin appends **no custom session events**. The snapshot index is a plugin-owned file; model visibility rides on the two tools, whose `tool/call`/`tool/result` are known event types (reload-safe). The browser half also rides on the known `tool/result` event: the host projects a durable `meta` payload onto it (see below). If the harness later opens an ignorable path for live appends, the plugin can migrate back to logged `checkpoint/captured` events plus a projection — do not re-add events before that.

## Interface contract

### Side-store index (`<dataDir>/checkpoint/<sessionId>/index.json`)

```ts
interface CheckpointRecord {
  turn: number
  treeHash: string | null   // null when the workspace is not a git repo
  changed: string[]         // paths changed during this turn
  capturedAt: number        // epoch ms
  endSeq: number | null     // inclusive turn/end event seq (null on legacy records)
  label?: string            // first text of the turn's user message
}

interface UndoRecord {
  id: number                // negative, cannot collide with turn numbers
  forTurn: number | null    // restored point, when the undo came from a turn restore
  treeHash: string          // pre-restore tree
  changed: string[]
  capturedAt: number
}

interface IndexFile {
  version: 2
  points: CheckpointRecord[]
  undos: UndoRecord[]
}
```

Legacy v1 files (a bare `CheckpointRecord[]`) are read transparently; `endSeq` is then recovered from the session log when needed.

`lineage.json` (`{ parentSessionId, forkedTurn }`) marks a forked child and bounds which parent points it inherits.

### Tools

- `checkpoint_list` — args `{}`; result `{ isGitRepo, points: { turn, changedCount, capturedAt, label? }[], undoPoint? }`. Inherited points from fork parents appear in the same list.
- `checkpoint_restore` — args `{ turn: number }`; `turn > 0` restores that turn, `turn < 0` restores an undo id. Performs file restore + fork + pre-revert self-snapshot; result `{ restored: string[], childSessionId?, contextOnly: boolean, undoPoint? }`. The output also carries `presentationMeta` `{ checkpoint: { childSessionId, undoPoint } }`, the durable channel the browser half reads. In a non-git worktree, `restored` is empty and `contextOnly: true`.

### Command

- `/checkpoint <turn>` — registered on the harness commands service when present (user-invoked from the command palette; no model turn involved). Rolls the active session back like `checkpoint_restore`, rendering the outcome directly in the UI. Negative input names an undo. Empty input replies with usage and the available turns.

### Config

```ts
interface Config {
  dataDir?: string               // default: <dsh home>/checkpoint
  untrackedFileMaxBytes?: number // default 2 MiB
}
```

Host plugin shape: function plugin, named exports `name` / `inject` / `Config` / `apply`, no default export (harness convention). Injects `subprocess`, `sessions`, `tools`; `sessionController` and `commands` are optional (`ctx.get`). Appends no session events.

### Rewind rule (browser half, `src/client.js` → `lib/client.js`)

The browser half is a classic-script module factory
(`window.__ModuleLoader__.load({ id: 'dsh-checkpoint', factory })`); a bare ESM
bundle is served but never registers, because the boot graph loads bundles with
`<script src>`.

- `conversation.chat.turnTail` — a dashed rule with a gray scissors that fades
  in on hover at the end of every completed turn. Clicking it POSTs
  `{ endpoint: 'rewind', sessionId, turn }` to `/api/dsh-checkpoint`.
- `conversation.input.overlay` — a headless entry that drops the returned prompt
  text into the composer of the session that was just opened.

The Host side of that route restores the worktree to the turn's `preTreeHash`,
forks the conversation just before the turn (previous turn's `endSeq`), records
an undo point, and returns `{ restored, childSessionId, promptText, undoPoint }`.
Rewinding the first message of a session is refused: there is no earlier
conversation state to fork from.

### Previous browser half (`src/client.ts`, removed)

Packaged per the client-modules convention: `"dsh": { "client": { "platform": "web" } }` and `exports["./client"]`. The bundle has **no runtime imports** (it only touches client services through the Cordis Context), so `tsc` emits it as a single dependency-free ESM module the web boot graph can serve.

Behavior: register a `uiSession.provide` contribution for every materialized session binding; watch the binding's `eventSource`; on a fresh `append` of a `tool/result` whose `meta.checkpoint.childSessionId` is set, refresh the client session catalog and `ctx.uiWorkspace.openSession(childId)` (with a short retry while the catalog catches up). The child transcript contains only the seeded prefix, so the discarded tail is not displayed and the next prompt continues the clean context. History loads (`change.kind !== 'append'`) never trigger navigation.

## Pinned harness extension points (verified)

- **`session/event` feed** is the capture trigger — the plugin only READS it. Listen for `turn/start`, `user/message` (label), and `turn/end` (post-tree + changed paths + `endSeq`). The session's workspace is `session.header.cwd` (durable). Log scans are a compatibility fallback only: current builds expose `session.snapshotEvents()`, older ones `session.events`.
- **`ctx.sessions.flush(session)`** before a controller fork, so the `turn/end` boundary is durable when the controller reads it.
- **`ctx.sessionController.fork({ sessionId, atSeq })`** — the official server-side fork: it observes the persisted session, composes the source preset, creates the agent with the seed, and attaches the child to the source workspace. `ctx.sessions.fork(session, boundary)` remains the low-level fallback (live child, no agent composition).
- **`ToolOutputDefinition.presentationMeta(args, value)`** — projects the durable `tool/result.meta` payload (client-navigable without a custom event type).
- **Client modules** (`docs/subsystems/client-modules.md`): a package joins the browser boot graph by declaring `dsh.client` and exporting `exports["./client"]`.
- **Subprocess** — run git through `ctx.subprocess.spawn({ argv, cwd, ... })`; resolve the binary with `ctx.subprocess.resolveExecutable('git')` and degrade gracefully when it resolves to nothing. No `process.platform` branching anywhere.

## Implementation order

1. ✅ Spike (§Task 0) — outcome B recorded.
2. ✅ `src/git-snapshot.ts` — isolated git object DB (init/track/patch/restore), seeding, alternates (workspace seed + fork lineage), untracked size cap. Unit-tested against a real `git` binary in a tmpdir.
3. ✅ `src/index.ts` — capture hooks, index v2 with `endSeq` and labels, undo list with negative ids, Session Controller fork with SessionStore fallback, lineage merge + alternates, tools, command.
4. ✅ `src/client.ts` — browser half that opens the restored fork; unit-tested against a fake Context.
5. ✅ Tests — repo-local unit suite (`pnpm test`, harness-free) plus the real-composition smoke (`tests/harness-checkpoint.spec.ts`) run inside a harness checkout.
6. ✅ README (this file) + packaging.

## Acceptance criteria

- In a git worktree: run a turn that edits files, `checkpoint_restore` to a previous turn — files restored, conversation forked at that turn, the browser half opens the child, and the restore itself is undoable (undo ids survive later turn captures).
- In a non-git worktree: `checkpoint_list` reports `isGitRepo: false`; `checkpoint_restore` forks the conversation and reports `contextOnly: true`; files untouched.
- Repeated rewinds: after switching to a child, restoring to a turn inherited from the parent works (points merged, tree objects resolved through alternates).
- Sessions carrying checkpoint activity reload cleanly in a first-party build (no custom events in the log).
- No `bin` entry; ESM-only; host and browser halves ship from one package.

## Developing against a harness checkout

The harness packages are not yet on a stable public registry cadence, so develop with a local checkout:

1. Clone `deepseek-harness` next to this repo, `pnpm install && pnpm run build` (the build generates `lib/typert.*` artifacts and the fresh `lib/types` the plugin compiles against).
2. `pnpm test` in this repo runs the harness-free unit suite (git-snapshot + client half).
3. For the real-composition smoke: copy `src/index.ts`, `src/git-snapshot.ts`, `src/client.ts` into `<harness>/.scratch-checkpoint/`, copy `tests/harness-checkpoint.spec.ts` into `<harness>/packages/preset/agent-presets/tests/`, and run
   `pnpm exec vitest run packages/preset/agent-presets/tests/harness-checkpoint.spec.ts --disableConsoleIntercept`.
4. Client-half manual check: install the built package into a profile (see TESTING.md) and confirm a restore navigates the UI to the restored session (the sidebar entry keeps the parent title; the parent stays as a branch).

## Boundaries and non-goals

- Per-turn only (no per-step capture).
- Local git worktrees only; no filesystem-copy fallback for non-git workspaces or remote backends (e2b/subprocess).
- Conversation rollback always works; file rollback is explicitly best-effort and scoped to snapshotted files (ignored files, oversized untracked files, and shell side effects are never restored).
- The browser half needs a client UI (`uiSession` + `uiWorkspace`); headless/CLI callers get the forked child id from the tool result and continue there themselves.
- The parent session is left as a branch; it is not archived or mutated.

## License

MIT
