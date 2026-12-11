# dsh-checkpoint

A rewind rule for [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (DSH) conversations.

Every completed turn in the Web UI ends with a dashed rule and a gray scissors.
Click it, choose whether files should move, and that prompt's turn is undone:

- **files (optional)** — you decide per rewind whether the worktree goes back to the state that message was sent from, restored from a git snapshot kept outside your repository;
- **conversation** — you continue in a fork cut just before that turn, so the later messages are no longer in context (nothing is deleted from the original log);
- **your words** — the original prompt is back in the composer, ready to edit and send again;
- **its name** — the new conversation is titled `Title - V2`, so the two branches stay distinguishable (`- V3` when you rewind a V2).

## What you get

| | |
|---|---|
| Web client | a dashed rule with a scissors at the end of every completed turn, asking conversation-only or with files |
| Model tools | `checkpoint_list`, `checkpoint_restore` |
| Human command | `/checkpoint <turn>` (`-1` undoes the last file restore) |
| Storage | an isolated git object database per session; your repo gets no commits, branches or refs |

## Requirements

- DSH `>= 0.2.2-rc.5 < 0.3.0` (the Web GUI with the standard session and chat packages).
- `git` on `PATH` for file restoration. Without a git worktree the plugin still forks the conversation and says so.

## Install

The package is a bundle, so one command both links it and activates its row:

```sh
dsh plugin --profile web add /path/to/dsh-checkpoint
```

Then restart `dsh web`. (Editing a rebuilt package needs a restart for the Host half and a page reload for the browser half.)

To remove it:

```sh
dsh plugin --profile web remove dsh-checkpoint
```

## Use

1. Send two prompts, each making a file change.
2. Hover the dashed rule under the last turn — the scissors and "回到这条消息" appear.
3. Click it and pick one of the two buttons:
   - **只回退对话 / Conversation only** — fork only; every file stays exactly as you left it;
   - **同时还原文件 / Also restore files** — additionally rewrite tracked files to that snapshot (this button is offered only in a git worktree).
   Either way the view switches to a new conversation seeded at that point, the composer holds that prompt's text, the old conversation leaves the sidebar (archived — see the "All conversations (show archived)" filter), and a receipt above the composer says where you came from and, when files moved, how many with the undo command.
   The new conversation also carries a `↩` marker in the sidebar whose tooltip names the source and the turn it was cut from.
   Restoring files rewrites **every tracked file** in the worktree to that snapshot, including content you committed after the turn. In a repository you are actively developing, commit first; `git checkout HEAD -- .` restores the committed state afterwards. Ignored files (`node_modules`, build output) are never touched.
4. Edit the text and send: the new turn starts from the rewound conversation.

The first message of a session has no earlier state, so its rule reports that and does nothing.

### If the new conversation is at the bottom of the sidebar

Two DSH behaviours decide that position, and neither is obvious:

- **Dragging any session switches the sidebar to "Manual" order** and it stays
  there. Manual order is a browser-local list that appends conversations it has
  never seen — so every new conversation, rewound or not, lands at the end.
- The grouped ("Group by → Workspace") view follows the workspace's own account
  order instead. This plugin always puts the rewound conversation first there,
  and switches the rule's tooltip to say so.

The flat list in Manual order is browser-local and cannot be changed by a plugin.
Set **View options → Order by → Last updated** to get the new conversation on top.

The first rewind in a browser also shows a one-time hint above the composer
saying the same thing; dismiss it with × and it does not come back.

### Model-facing APIs

The same snapshots are exposed to the agent:

- `checkpoint_list` — the captured turns for this session.
- `checkpoint_restore(turn)` — restores files to that turn's **end** and forks there (the pre-rewind state is snapshotted first, so `checkpoint_restore(-1)` undoes it).
- `/checkpoint <turn>` — the same restore, invoked by a human.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `dataDir` | `<home>/.dsh/checkpoint` | root of the snapshot state |
| `untrackedFileMaxBytes` | `2097152` (2 MiB) | untracked files at or above this size are skipped |
| `archiveParentAfterRewind` | `true` | archive the rewound conversation once its fork is open |
| `renameForkedSession` | `true` | give the fork a versioned title: `Title - V2`, then `Title - V3` |

```yaml
- insert:
    - id: dsh-checkpoint
      name: dsh-checkpoint
      config:
        untrackedFileMaxBytes: 8388608
```

## How it works, briefly

- Capture is **per turn**: `turn/start` snapshots the worktree, `turn/end` records the post-turn tree, the changed paths, the event seq, and the full prompt text.
- Snapshots are **tree hashes** in a private git object database at `<dataDir>/checkpoint/<sessionId>/git/`, seeded from your repo so unchanged blobs are reused.
- A rewind **restores the pre-turn tree** and **forks the session** at the previous turn's end; the browser half then opens the child and refills the composer.
- The session log is append-only, so nothing is rewritten — the original conversation stays as a branch.

## Limitations

- Only turns completed **after** the plugin was installed have snapshots.
- The rule renders at the **end of a turn** (the only supported slot that carries the turn number); it is not glued under the prompt bubble.
- Archiving the rewound conversation only hides it: the log stays on disk and it can be unarchived from the sidebar's archived filter. Set `archiveParentAfterRewind: false` to keep it visible.
- Ignored files, untracked files above the size cap, and shell side effects are not restored.
- Per-step rollback is out of scope. Local git worktrees only.

## Documentation

- [TESTING.md](TESTING.md) — unit tests, build, and how to try it in a profile.
- [docs/DESIGN.md](docs/DESIGN.md) — capture lifecycle, index format, route contract, pinned DSH extension points, version history.
- [TODO.md](TODO.md) — open questions and the task list.

## License

MIT
