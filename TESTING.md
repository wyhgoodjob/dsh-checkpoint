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

The package is a **bundle**, so `dsh plugin add` both links it and activates its
row. Do not hand-write a `- name:` row: a profile patch entry without an `id` is
skipped with `patch: id is required for non-insert patches`.

```sh
dsh plugin --profile web add /path/to/dsh-checkpoint
```

That appends the package to `dsh.profile.bundles` and applies
`cordis.patch.yml` (`- insert: [{ id: dsh-checkpoint, name: dsh-checkpoint }]`).
Restart dsh, reload the page, and run a session whose workspace is a **git
repository**:

1. Ask the model to make a file change, then send a second prompt that changes
   another file. Each completed turn now ends with a dashed rule and a gray
   scissors that appears on hover — "回到这条消息".
2. Hover the rule under the last turn and click it. Expect: the second file
   disappears, the first stays, the UI switches to a new conversation whose
   transcript ends where that prompt began, and the composer holds that prompt's
   exact text.
3. Edit the refilled text and send. The new turn starts from the rewound
   conversation.
4. The first message of a session has no earlier state, so its rule reports
   `this is the first message of the session` and does nothing.
5. The model-facing path still works: `checkpoint_list`, `checkpoint_restore`,
   and `/checkpoint <turn>` rewind to a turn's *end* (files restored to the
   post-turn tree), which is the older semantic. `checkpoint_restore(-1)` undoes
   the last file restore.

Because a rewind forks, the original conversation stays in the sidebar as a
branch. Nothing is deleted from its log.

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
| `pnpm build` fails with module-not-found under `@deepseek-ai/...` | the sibling `deepseek-harness` checkout is missing or not built (`pnpm install && pnpm run build` there first). The build emits `lib/index.js`; `scripts/build-client.mjs` then copies `src/client.js` to `lib/client.js` |
| The dashed rule never appears | `lib/client.js` must be a `window.__ModuleLoader__.load({ id: 'dsh-checkpoint', ... })` classic script (not ESM). `npm run build` regenerates it; a reload picks up the new bundle |
| Clicking the rule reports `HTTP 404` | the Host half is not mounted, so `/api/dsh-checkpoint` is unregistered; check the profile row loaded |
| `checkpoint_restore` says no checkpoint for that turn | captures land at `turn/end`; wait for the turn to finish, or check `checkpoint_list` for available turns |
| `checkpoint_list` reports `isGitRepo: false` in a git repo | the session workspace is not the git worktree root, or `git` is missing from `PATH` |
| Restore works but the UI does not jump to the restored session | the package must declare `dsh.client` and ship `lib/client.js` (`exports["./client"]`); rebuild and reload the page |
| The restored child cannot be prompted / is missing from the sidebar | the profile has no `sessionController` (the fork fell back to the bare SessionStore fork); run the real web profile, which provides it |
| Plugin row fails to load in the profile | the package was installed before the build (no `lib/`); rebuild and reinstall |
| Windows | `git` must be on `PATH`; the plugin runs it through the harness subprocess seam, so no special flags are needed |

## About the automated checks

The repo-local vitest suite covers `git-snapshot.ts` and `client.ts`. `tests/harness-checkpoint.spec.ts` is the real-composition smoke (capture + restore + fork + lineage + non-git degradation); it imports harness packages and a scratch copy of the plugin source, so it runs inside a deepseek-harness checkout — see §3.

## License

MIT
