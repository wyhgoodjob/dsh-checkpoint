# Design notes

Technical reference for `dsh-checkpoint`. The user-facing introduction lives in
[README.md](../README.md); the task list lives in [TODO.md](../TODO.md).

## Goals and non-goals

**Goal** — let a human step back to any user message in a DSH conversation and
retry it with the files and the context both rewound, without corrupting
anything the Harness already wrote.

**Non-goals** — per-step rollback; rewriting or truncating the session log;
restoring ignored files, large untracked files, or shell side effects; a
filesystem-copy fallback for non-git workspaces; remote backends.

## Capture lifecycle

Capture is driven by the session event feed, which the plugin only reads.

| Event | What it records |
|---|---|
| `turn/start` | installs one `PendingTurn { startSeq, pre: null, label: null, prompt: null }` |
| `user/message` (source `user`) | fills `label` (80 chars, collapsed) and `prompt` (full text, capped at 20 000 chars) on the current `PendingTurn` |
| `turn/end` | claims the `PendingTurn`, snapshots the post-turn tree, writes one `CheckpointRecord` |

Two ordering facts shape this:

1. The agent loop appends `user/message` immediately after `turn/start`, so the
   pre-tree snapshot (an async `git add --all` + `write-tree`) is still in flight
   when the label and prompt arrive. Per-turn state is therefore installed
   synchronously on `turn/start` and never cleared by the async step.
2. A capture can outlive its turn: the next turn may already have started when
   the previous `turn/end` chain finishes. Each turn owns a distinct
   `PendingTurn` object and the chain only writes back through that object, so a
   slow capture can never clear or overwrite the next turn's state.

The snapshot work is serialised per session through `state.chain`, so `track()`
and `restore()` never interleave.

The workspace is `session.header.cwd`. DSH also has a `workingDirectory` service
for sessions that change directory mid-conversation; that case is not handled yet
(see TODO).

## Storage

```
<dataDir>/checkpoint/<sessionId>/
├── git/            isolated git dir: objects, index, info/exclude, info/alternates
├── index.json      version 2: { points, undos }
└── lineage.json    only on a forked child: { parentSessionId, forkedTurn }
```

`dataDir` defaults to `<home>/.dsh/checkpoint`.

The git dir holds **tree hashes only** — no commits, branches, or refs in the
user's repository. It is seeded from the workspace repo (`objects/info/alternates`
plus a copy of its index) so already-hashed blobs are reused instead of re-hashed.
A forked child adds its ancestors' object directories as alternates, so inherited
turns keep resolving.

### `CheckpointRecord`

```ts
interface CheckpointRecord {
  turn: number
  treeHash: string | null        // post-turn tree; the turn-end restore target
  preTreeHash?: string | null    // pre-turn tree; the rewind target
  changed: string[]              // paths changed during the turn
  capturedAt: number             // epoch ms
  endSeq: number | null          // inclusive turn/end seq
  startSeq?: number | null       // turn/start seq
  label?: string                 // first text of the prompt, for menus
  promptText?: string            // full prompt, for composer refill
}
```

Version 1 files (a bare `CheckpointRecord[]`) are read transparently.

### `UndoRecord`

```ts
interface UndoRecord {
  id: number                     // negative, cannot collide with turn numbers
  forTurn: number | null
  treeHash: string               // tree captured before the restore
  changed: string[]
  capturedAt: number
}
```

Undo ids are decoupled from turn numbers so the restore's own turn capture can
never overwrite them.

## Rewind path (browser half)

```text
turnTail rule click
  └─ POST /api/dsh-checkpoint { endpoint: "status", sessionId }   // is this a git worktree?
  └─ the rule expands: 只回退对话 | 同时还原文件 (only when the status said git)
  └─ POST /api/dsh-checkpoint { endpoint: "rewind", sessionId, turn, restoreFiles }
       └─ Host: restore preTreeHash → fork at previous.endSeq → push undo
            └─ { restored, childSessionId, promptText, undoPoint }
  └─ open the child session, stash promptText, remember the origin per browser
       ├─ archive the source conversation (`archiveParentAfterRewind`, default on)
       └─ composer mounts for the child (and the session is no longer blank)
            └─ inputActions.setDraft(promptText)
```

### Route contract

`POST /api/dsh-checkpoint`, registered through `ctx.connection.fetch` inside
`ctx.inject(['connection'])` — headless compositions never see it.

```ts
// status
{ endpoint: 'status', sessionId: string } -> { ok: true, value: { isGitRepo: boolean } }
// request (restoreFiles defaults to true for API callers; the browser always sends it)
{ endpoint: 'rewind', sessionId: string, turn: number, restoreFiles?: boolean }
// success
{ ok: true, value: {
    restored: string[], filesRestored: boolean, childSessionId?: string, promptText: string,
    turn: number, sourceTitle?: string, undoPoint?: number, archiveParent: boolean,
  } }
// failure
{ ok: false, error: { message: string } }
```

Rules:

- Only turns that exist in the merged point list can be rewound.
- The cut is the **previous** turn's `endSeq`, falling back to `startSeq - 1`.
  The first message of a session has no earlier boundary and is refused.
- The file target is the turn's `preTreeHash`, falling back to the previous
  turn's post-tree. When neither exists (non-git workspace) files are untouched
  and only the conversation forks. `restoreFiles: false` skips the file layer
  entirely, including the undo record, so the worktree is provably untouched.
- One rewind runs at a time: a second click is ignored while the first is opening,
  and the new view gets a short settle window. Two overlapping navigations leave
  two conversation views painted until a reload.
- The lineage bound written for the child is the previous turn, so the child can
  still rewind to anything the parent captured.
- After the fork the plugin puts the child first in its workspace account
  (`attachSession` then `insertSessionBefore(child, firstMember)`). The Session
  Controller already prepends when it attaches, but the bare-SessionStore
  fallback attaches nothing, which would leave the child ungrouped at the end of
  the sidebar. The explicit placement makes the result independent of the path.
- The child's title is versioned through the optional `sessionTitle` service:
  `Fix login` forks to `Fix login - V2`, and rewinding that child (a `- V2`
  title) yields `- V3`. DSH's own client fork increments a trailing `(n)`
  instead; the conventions do not collide because the plugin never writes `(n)`.
  `renameForkedSession: false` opts out.
- The route also returns `restored`, `undoPoint`, `turn`, and the source title,
  which the composer entry renders as a receipt ("从「X」第 N 轮回退 · 还原 K 个文件 ·
  撤销：/checkpoint -U"): a rewind rewrites every tracked file, and nothing else in
  the UI says so. The same four fields feed a `↩` marker in
  `sidebar.session.row.leading` (`replaceRisk: none`), durable per browser through
  `localStorage['dsh-checkpoint:rewinds']` (capped at 30 entries). Ignored files never participate because the snapshot stages through
  `git add --all`, which honours `.gitignore`.
- `archiveParent` reports `config.archiveParentAfterRewind !== false`. The browser
  half archives the source only after the child is on screen, and tolerates a
  refusal: DSH refuses to archive a session with running work, and stopping work
  silently is never what a rewind should do.

### What archiving does and does not do

`uiWorkspace.archiveSession` adds the id to the Workspace registry's durable
`archivedSessionIds` set and drops its pin. The transcript stays on disk, the
session cannot run a model step until it is unarchived, and the sidebar's
"All conversations (show archived)" filter is the way back. This plugin therefore
archives for *sidebar* hygiene, not disk usage; see TODO.md for the cleanup
question (a child's object database reads its parent's through alternates, so a
session cleanup must be lineage-aware).

## Model-facing path

The two tools and the command predate the rule and keep their semantics: they
rewind to a turn's **end** (post-turn tree, fork at `endSeq`).

- `checkpoint_list` → `{ isGitRepo, points: { turn, changedCount, capturedAt, label? }[], undoPoint? }`
- `checkpoint_restore(turn)` → `{ restored, childSessionId?, contextOnly, undoPoint? }`; a negative `turn` is an undo id
- `/checkpoint <turn>` → the same restore, rendered by the commands service

`checkpoint_restore` still projects `{ checkpoint: { childSessionId, undoPoint } }`
onto `tool/result.meta` through `output.presentationMeta`. The current browser
half does not need it, but it keeps the durable record available to other
consumers.

## Why the plugin appends no session events (Task 0)

The original question was whether a plugin can log its own `checkpoint/captured`
event. It cannot: the live `Session.append` path has no channel to set
`ignorable: true`, and the persistence read path rejects unknown event types
without it. The plugin therefore keeps its index in a plugin-owned file and rides
only on known event types (`tool/call`, `tool/result`, plus the read-only
`turn/*` feed).

If DSH ever opens an ignorable append path, a logged `checkpoint/captured` event
plus a projection would be the cleaner design. Do not re-add custom events before
that.

## Pinned DSH extension points

Verified against the installed DSH `0.2.2-rc.5`; re-verify after upgrading.

| Contract | Use |
|---|---|
| `ctx.on('session/event')` | capture trigger (`turn/start`, `user/message`, `turn/end`); read-only |
| `ctx.on('session/created')` | warm the per-session state |
| `session.header.cwd` | the snapshotted worktree |
| `session.snapshotEvents()` | log scan fallback for `endSeq` |
| `ctx.subprocess.resolveExecutable` / `.spawn` | run `git` without platform branching |
| `ctx.sessions.flush(session)` | make the turn boundary durable before a controller fork |
| `ctx.sessionController.fork({ sessionId, atSeq })` | the official server-side fork; falls back to `ctx.sessions.fork(session, seq)` |
| `ctx.sessions.fork(source, boundary)` | low-level fallback; `boundary` is the branded `SessionSeq` from 0.2.x |
| `ctx.tools.register(defineTool(...))` | both tools, including `output.schema`/`render`/`presentationMeta` |
| `ctx.commands.register` | `/checkpoint` |
| `ctx.connection.fetch.register` | the browser route |
| `conversation.chat.turnTail` slot | the rewind rule (owner props: `turn`, `seq`; additive, `replaceRisk: none`) |
| `conversation.input.overlay` slot | headless composer refill (`sessionId`, `inputActions`, `useSession`) |
| `dsh.client` + `exports["./client"]` | browser bundle discovery |
| `window.__ModuleLoader__.load({ id, factory })` | the only accepted browser bundle shape — a classic script, not ESM |
| `dsh.bundle.patch` | the profile layer that inserts the row |

### Notes that cost us a debugging session

- The browser bundle **must** be a `__ModuleLoader__` factory. A bare ESM bundle is
  served, then reported as `loaded without registering` and never applies. This
  was true in 0.1.7 as well; the original "dependency-free ESM" assumption was
  simply wrong.
- A profile patch entry needs an `id`. `- name: dsh-checkpoint` is skipped with
  `patch: id is required for non-insert patches`, in 0.1.7 and now.
- A loader row without a `config:` key passes `undefined` to `apply()`. Because the
  module exports `Config` as a type only, Cordis has no schema to fill defaults;
  `apply(ctx, input?)` must tolerate it.
- Sidebar order is not one thing, and a plugin reaches only one of the three:
  - the grouped view follows the workspace account order — the plugin sets it;
  - the flat view in "Last updated" mode follows `updatedAt = max(createdAt,
    lastPromptAt)`, so a fresh fork is naturally first;
  - the flat view in "Manual" mode reads a browser-local list
    (`dsh.workspace.view.v5` in localStorage) that appends every session it has
    never seen. Dragging any session switches the sidebar into this mode
    (`setSessionOrder` sets `orderBy = 'manual'`), and the only account→local sync
    covers the current *blank* session, so a forked child is never re-synced.
    The README tells the user to switch back to "Last updated".
- `Session.header.cwd` is the *original project* from 0.2.1 on. Sessions that use
  `working_directory({ cd })` would need `ctx.workingDirectory.get(session)`.

## Packaging notes

- `dsh.bundle.patch` inserts the loader row, so `dsh plugin add` activates it.
- `locale/en.json` and `locale/zh.json` carry `meta.title`, `meta.description`, and
  `meta.detail`. Without a `meta.detail` the Plugins page falls back to the package
  README, which is English-only; each locale therefore points at its own
  `docs/DETAIL.md` / `docs/DETAIL.zh.md`. `locale` and `docs` are in `files`.
- The browser half is a copied classic script (`scripts/build-client.mjs`), not a
  `tsc` emit.

## Version history

- **0.1.7-rc.2 (2026-09)** — first implementation, developed against a source
  checkout. Its browser half never ran (see above) and the profile row was never
  valid.
- **0.2.2-rc.5 (2026-12)** — re-verified against the published packages:
  browser half rebuilt as a `__ModuleLoader__` module, bundle packaging added,
  pre-tree/prompt capture added, the rewind route added, the per-turn capture
  race fixed, and the undefined-config crash fixed. `engines.dsh` now pins the
  supported range.

## Testing

`pnpm test` runs the harness-free suite: the git snapshot store against a real
`git` binary, and the browser half against a fake Context and a fake React. See
[TESTING.md](../TESTING.md) for the profile tryout.
