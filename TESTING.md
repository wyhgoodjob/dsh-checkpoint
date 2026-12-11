# Testing dsh-checkpoint

Three levels: the harness-free unit suite, a build, and a tryout in a real
profile.

## 1. Unit tests (no DSH needed)

```sh
pnpm install
pnpm test          # 12 tests: git-snapshot (5) + browser half (7)
```

The git layer runs against a real `git` binary (so `git` must be on `PATH`); the
browser half runs against a fake Context and a fake React, and asserts the module
factory, the two slot contributions, the rule's render, the click → route → open
→ refill flow, and the "wait until the session is no longer blank" gate.

## 2. Build

```sh
pnpm build
```

- `tsc -p tsconfig.json` emits `lib/index.js`, `lib/git-snapshot.js` and their
  `.d.ts` files from `src/*.ts`.
- `node scripts/build-client.mjs` copies `src/client.js` to `lib/client.js`.

The browser half is authored directly in the form the Web boot graph loads
(`window.__ModuleLoader__.load({ id, factory })`), so there is nothing to compile
there — a `tsc` emit would produce ESM, which the loader silently refuses to
register.

`tsconfig.json` resolves `@deepseek-ai/*` through `paths` that point at a sibling
`deepseek-harness` checkout. If you do not have one, point those paths at the
installed DSH packages (or keep `node_modules` linked to them) before building.

## 3. Composition checks (needs the DSH packages)

Heavier checks mount the plugin next to the real packages instead of a fake
Context:

```ts
const ctx = new Context()
await ctx.plugin(SessionStore)
await ctx.plugin(SystemPrompt, { persona: '' })
await ctx.plugin(ToolRuntime)
await ctx.plugin(NativeToolExecutor)          // @deepseek-ai/dsh-tool-executor-native
await ctx.plugin(LocalSubprocessRuntime)      // @deepseek-ai/dsh-subprocess-local
await ctx.plugin(Checkpoint)                  // no config: a bare loader row
```

They cover: capture and file restore on a real git worktree, `checkpoint_list`,
`checkpoint_restore` plus its undo, the `/api/dsh-checkpoint` rewind route
(pre-turn tree restored, fork at the previous boundary, prompt text returned),
mounting without a `config:` key, and the non-git degradation path.

These import `@deepseek-ai/dsh-*`, so they are not part of `pnpm test` until the
packages are declared as devDependencies (see TODO).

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
2. Hover the rule under the last turn and click it: it expands into
   **只回退对话** / **同时还原文件** (the file button appears only in a git
   worktree). Pick **同时还原文件**. Expect: the second file disappears, the
   first stays, the UI switches to a new conversation whose
   transcript ends where that prompt began, the composer holds that prompt's
   exact text, the rewound conversation leaves the sidebar (archived), a receipt
   above the composer reports how many files were rewritten with the undo
   command, and a one-time hint about sidebar ordering appears beside it.
   Restore it from the sidebar's "All conversations (show archived)" filter.
3. Edit the refilled text and send. The new turn starts from the rewound
   conversation.
4. The first message of a session has no earlier state, so its rule reports
   `this is the first message of the session` and does nothing.
5. The new conversation is titled after the old one (`… - V2` on the first
   rewind, `… - V3` when that child is rewound again) and carries a `↩` marker in
   the sidebar whose tooltip names the source and turn.
6. The model-facing path still works: `checkpoint_list`, `checkpoint_restore`,
   and `/checkpoint <turn>` rewind to a turn's *end*, which is the older
   semantic. `checkpoint_restore(-1)` undoes the last file restore.

Because a rewind forks, the original conversation stays in the sidebar as a
branch. Nothing is deleted from its log.

State lives under `~/.dsh/checkpoint/checkpoint/<sessionId>/`: an isolated git
object database, `index.json`, and, for a forked child, `lineage.json`. Your
repo's own git history is never touched.

## Uninstall

```sh
dsh plugin --profile web remove dsh-checkpoint
# optional: rm -rf ~/.dsh/checkpoint        # captured snapshots
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `pnpm build` fails with module-not-found under `@deepseek-ai/...` | the `tsconfig.json` paths point at a sibling `deepseek-harness` checkout that is missing or not built |
| A loader row warns `did not activate` and logs `Cannot read properties of undefined (reading 'dataDir')` | the plugin is older than `apply(ctx, input?)`; rebuild |
| The dashed rule never appears | `lib/client.js` must be a `window.__ModuleLoader__.load({ id: 'dsh-checkpoint', ... })` classic script. Rebuild, then restart dsh and reload the page |
| Clicking the rule reports `HTTP 404` | the Host half is not mounted, so `/api/dsh-checkpoint` is unregistered; check the profile row loaded |
| The rule says `no checkpoint for turn N (turns: none)` | that turn completed before the plugin was installed; only post-install turns are captured |
| The rule says `this is the first message of the session` | there is no earlier conversation state to fork from |
| `checkpoint_list` reports `isGitRepo: false` in a git repo | the session workspace is not the worktree root, or `git` is missing from `PATH` |
| Two composers show the refilled text | the refill must wait for the restored session's history; rebuild the browser half |
| The new conversation appears at the bottom, or under Ungrouped | the build predates the workspace placement fix (rebuild and restart), or the sidebar is in "Manual" order: dragging a session switches it there, and that browser-local list appends unseen sessions. Switch View options → Order by → Last updated |
| The old conversation is still in the sidebar after a rewind | either it had running work (the archive is refused on purpose) or `archiveParentAfterRewind` is `false` |

## License

MIT
