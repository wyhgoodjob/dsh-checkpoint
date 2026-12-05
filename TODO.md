# TODO

Current task list for `dsh-checkpoint`. Design details and version history live
in [docs/DESIGN.md](docs/DESIGN.md); how to test in [TESTING.md](TESTING.md).

## Done (2026-12, DSH 0.2.2-rc.5)

- [x] Rebuilt the browser half as a `__ModuleLoader__` classic-script module; the
      previous ESM bundle was never registered by the loader.
- [x] Rewind rule at the end of every completed turn (`conversation.chat.turnTail`)
      and a headless composer refill (`conversation.input.overlay`).
- [x] Host route `POST /api/dsh-checkpoint` via `ctx.inject(['connection'])`.
- [x] Persist `preTreeHash` / `startSeq` / `promptText` per turn; new `rewindToPrompt()`.
- [x] Per-turn `PendingTurn` object: a slow capture from the previous turn can no
      longer clear the next turn's label or `startSeq`.
- [x] `apply(ctx, input?)` tolerates a loader row without `config:`.
- [x] Bundle packaging: `dsh.bundle` + `cordis.patch.yml` + `scripts/build-client.mjs`,
      `engines.dsh` pinned to `>=0.2.2-rc.5 <0.3.0`.
- [x] Deferred composer refill until the restored session finishes loading (it used
      to render in both the blank and the docked composer).
- [x] `archiveParentAfterRewind` (default on): the browser half archives the source
      conversation after the fork is open; a refusal (running work) is logged, not
      forced.

## P1

- [ ] Confirm the rewind flow in a live browser after the deferred-refill change.
- [ ] Ship the composition checks (rewind route, no-config mount, non-git path) in
      the repo. They import `@deepseek-ai/dsh-*`, which needs those packages
      declared as devDependencies and the stale `tsconfig.json` `paths` replaced.
- [ ] `session.header.cwd` is the *original project* since 0.2.1. Read
      `ctx.workingDirectory.get(session)` so a session that ran
      `working_directory({ cd })` snapshots the directory it actually edits.

## P2

- [ ] Visible progress and failure feedback on the rule (it currently reports only
      through the tooltip / a small inline message).
- [ ] Follow a session deletion (upstream has no `SessionPersistence.delete` as of
      0.2.2-rc.5) and remove the matching checkpoint directory. It must be
      lineage-aware: a child's object database reads its parent's through
      `objects/info/alternates`.
- [ ] Mark inherited points (from a fork parent) as such in `checkpoint_list` so
      the model can tell them apart.
- [ ] Consider a first-turn rewind: a session's first message has no earlier
      boundary, so the rule only reports an error.

## Not doing

- Per-step capture, in-place log truncation, non-git filesystem snapshots, remote
  backends.
- Backfilling checkpoints for turns completed before the plugin was installed.
