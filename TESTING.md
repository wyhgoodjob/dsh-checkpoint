# Testing dsh-checkpoint locally

A fast manual pass over the checkpoint plugin, in three levels: standalone unit tests (no harness needed), a real-composition smoke inside a harness checkout, and a real-profile tryout.

## 1. Standalone: unit tests

The git-snapshot core unit-tests against a real `git` binary, and the browser half against a fake Context; the harness is not involved.

```sh
git clone https://github.com/wyhgoodjob/dsh-checkpoint.git
cd dsh-checkpoint
pnpm install
pnpm test          # 8 tests: git-snapshot (5) + client half (3)
```

`tests/harness-checkpoint.spec.ts` is deliberately excluded from this suite (it imports harness packages); its header explains how to run it.

Requires `git` on `PATH`. `pnpm install` approves the esbuild build via `pnpm-workspace.yaml`; on older pnpm versions you may be asked to `pnpm approve-builds` once.

## 2. Build the plugin

The build resolves harness types through `tsconfig.json` paths that point at a sibling checkout, so the harness must be cloned next to this repo and built once:

```sh
cd ..                       # this repo and deepseek-harness live side by side
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install && pnpm run build
cd ../dsh-checkpoint
./node_modules/.bin/tsc -p tsconfig.json   # emits lib/index.js, lib/client.js, lib/git-snapshot.js
```

The emitted host half has one runtime peer (`@deepseek-ai/dsh-tools`), which the dsh profile resolves from its own installation. The emitted browser half is a single dependency-free ESM file.

## 3. Real-composition smoke inside the harness checkout

```sh
cd ../deepseek-harness
mkdir -p .scratch-checkpoint packages/preset/agent-presets/tests
cp ../dsh-checkpoint/src/index.ts ../dsh-checkpoint/src/git-snapshot.ts ../dsh-checkpoint/src/client.ts .scratch-checkpoint/
cp ../dsh-checkpoint/tests/harness-checkpoint.spec.ts packages/preset/agent-presets/tests/
pnpm exec vitest run packages/preset/agent-presets/tests/harness-checkpoint.spec.ts --disableConsoleIntercept
```

Six cases: capture + file restore + fork, staged undo surviving the restore turn's own capture, inherited restore from a forked child, non-git degradation, command registration, and the command handler. The first capture of each test waits ~3s so the async pre-turn tree is provably empty before the test writes its files.

## 4. Try it in a real profile

Install the built local package into a profile and mount it:

```sh
cd ~/deepseek-harness
dsh plugin --profile web add file:../dsh-checkpoint
```

Then add the row to the profile's patch layer (`~/.dsh/profiles/web/cordis.patch.yml`):

```yaml
- name: dsh-checkpoint
```

Restart dsh (`pnpm dsh web`, or your usual launch) and run a session whose workspace is a **git repository**:

1. Ask the model to make a small file change (write a scratch file, tweak a comment). Repeat for a second turn.
2. Ask it to call `checkpoint_list` — expect rollback points listing the completed turns with changed-file counts and labels.
3. Ask it to call `checkpoint_restore` with an earlier turn — expect the changed files to revert, the UI to jump to the restored session (same title, clean transcript), and `Undo with checkpoint_restore(-1)` in the result.
4. `checkpoint_restore(-1)` restores the files captured before that restore; it does not fork.
5. From the restored child, ask for `checkpoint_list` again — turns inherited from the parent are still listed, and restoring one of them works.
6. User-invoked (no model): type `/checkpoint <turn>` in the command palette — the harness commands service renders the outcome directly; `/checkpoint` alone prints usage and available turns.

In a **non-git** workspace the same flow works conversation-only: `checkpoint_list` reports `isGitRepo: false`, `checkpoint_restore` forks the conversation and reports `contextOnly: true` without touching files.

State lives under `~/.dsh/checkpoint/checkpoint/<sessionId>/`: an isolated git object database, `index.json` (version 2, `points` + `undos`), and, for a forked child, `lineage.json`. Your repo's own git history is never touched (no commits, branches, or refs).

## Uninstall

```sh
dsh plugin --profile web remove dsh-checkpoint
# remove the row from ~/.dsh/profiles/web/cordis.patch.yml and restart dsh
# optional: rm -rf ~/.dsh/checkpoint        # captured snapshots
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `pnpm build` fails with module-not-found under `@deepseek-ai/...` | the sibling `deepseek-harness` checkout is missing or not built (`pnpm install && pnpm run build` there first) |
| `checkpoint_restore` says no checkpoint for that turn | captures land at `turn/end`; wait for the turn to finish, or check `checkpoint_list` for available turns |
| `checkpoint_list` reports `isGitRepo: false` in a git repo | the session workspace is not the git worktree root, or `git` is missing from `PATH` |
| Restore works but the UI does not jump to the restored session | the package must declare `dsh.client` and ship `lib/client.js` (`exports["./client"]`); rebuild and reinstall, then reload the page |
| The restored child cannot be prompted / is missing from the sidebar | the profile has no `sessionController` (the fork fell back to the bare SessionStore fork); run the real web profile, which provides it |
| Plugin row fails to load in the profile | the package was installed before the build (no `lib/`); rebuild and reinstall |
| Windows | `git` must be on `PATH`; the plugin runs it through the harness subprocess seam, so no special flags are needed |

## About the automated checks

The repo-local vitest suite covers `git-snapshot.ts` and `client.ts`. `tests/harness-checkpoint.spec.ts` is the real-composition smoke (capture + restore + fork + lineage + non-git degradation); it imports harness packages and a scratch copy of the plugin source, so it runs inside a deepseek-harness checkout — see §3.

## License

MIT
