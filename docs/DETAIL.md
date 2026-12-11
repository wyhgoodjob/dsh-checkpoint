# Checkpoint rewind

Every completed turn in the Web UI ends with a dashed rule and a gray scissors.
Clicking it opens a choice:

- **Conversation only** — fork the session just before that turn and leave the
  worktree untouched;
- **Also restore files** — additionally rewrite the tracked files to the state
  that message was sent from. The option appears only inside a git worktree.

Either way the original prompt returns to the composer, the new conversation is
titled `Title - V2` (`- V3` when a V2 is rewound again), and a `↩` marker in the
sidebar records where it was cut from.

## What it adds

- the model tools `checkpoint_list` and `checkpoint_restore`, and the human
  command `/checkpoint <turn>` (`-1` undoes the last file restore);
- the dashed rewind rule at the end of each completed turn;
- a private git object database per session under
  `~/.dsh/checkpoint/checkpoint/<sessionId>/`. Your repository gets no commits,
  branches or refs.

## Limits

- Only tracked files are restored: `.gitignore` entries and untracked files above
  the size cap are skipped.
- A rewind forks; the source conversation stays on disk (archived by default) and
  can be unarchived from the sidebar's archived filter.
- Turns completed before the plugin was installed have no snapshot.
- The rule sits at the end of a turn, not under the prompt bubble.
