/**
 * dsh-checkpoint — git-snapshot checkpoint/rollback capability.
 *
 * Per the Task 0 spike outcome (option B), this plugin appends no custom
 * session events: the snapshot index is a plugin-owned file, and model
 * visibility rides on the tools. Capture is driven by the session event feed
 * (read-only): `turn/start` records the pre-turn tree, `turn/end` records the
 * post-turn tree, the changed paths, and the `turn/end` seq.
 *
 * Restore rewinds the files to a turn's post-tree and forks the conversation
 * at that turn's `turn/end` boundary. When the profile provides the Session
 * Controller (`ctx.sessionController`), the fork goes through it, so the child
 * is agent-composed, persisted, workspace-attached, and immediately
 * continuable; a bare SessionStore fork is the fallback for minimal
 * compositions. The child records a lineage file, so rollback points stay
 * available (and files keep resolving through object alternates) after
 * repeated rewinds.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  EMPTY_TREE,
  GitSnapshotStore,
  type CommandRunner,
} from './git-snapshot.ts'
import { versionedTitle } from './title.ts'

export { versionedTitle } from './title.ts'

export const name = 'checkpoint'
export const inject = ['subprocess', 'sessions', 'tools'] as const

export interface Config {
  /** Root for checkpoint state; defaults to `<home>/.dsh/checkpoint`. */
  dataDir?: string
  /** Untracked files at or above this byte size are excluded from capture. */
  untrackedFileMaxBytes?: number
  /**
   * Archive the rewound conversation once its fork is open, so the sidebar keeps
   * one conversation instead of a visible branch. Archiving is a visibility
   * change only: the log stays on disk and the session can be unarchived from
   * the sidebar's archived filter. Defaults to `true`.
   */
  archiveParentAfterRewind?: boolean
  /**
   * Give the forked conversation a versioned title: `Title - V2`, then
   * `Title - V3` when that child is rewound again. Defaults to `true`.
   */
  renameForkedSession?: boolean
}

/** One completed turn's rollback point. */
export interface CheckpointRecord {
  turn: number
  /** Worktree tree after the turn; the restore-to-turn-end target. */
  treeHash: string | null
  changed: string[]
  capturedAt: number
  /** Inclusive `turn/end` event seq; null on records written before this field existed. */
  endSeq: number | null
  /** First text of the user message that opened the turn, for the restore menu. */
  label?: string
  /** Worktree tree captured when the turn started: the state the user message was sent from. */
  preTreeHash?: string | null
  /** `turn/start` event seq, so a rewind can cut just before the turn opened. */
  startSeq?: number | null
  /** Full text of the turn's user message, for refilling the composer after a rewind. */
  promptText?: string
}

/** One pre-restore snapshot; ids are negative so they cannot collide with turns. */
export interface UndoRecord {
  id: number
  forTurn: number | null
  treeHash: string
  changed: string[]
  capturedAt: number
}

interface IndexFile {
  version: 2
  points: CheckpointRecord[]
  undos: UndoRecord[]
}

/**
 * Fork lineage: the child inherits every rollback point of `parentSessionId`
 * with `turn <= forkedTurn`, and resolves their git objects through the
 * parent's store.
 */
interface Lineage {
  parentSessionId: string
  forkedTurn: number
}

/**
 * One turn's in-flight capture. Each `turn/start` installs a fresh object and
 * the matching `turn/end` claims it, so a slow capture from the previous turn
 * can never clear state that the next turn already wrote.
 */
interface PendingTurn {
  startSeq: number
  pre: string | null
  label: string | null
  prompt: string | null
}

interface SessionState {
  sessionId: string
  cwd: string
  isGitRepo: boolean
  store: GitSnapshotStore | null
  points: CheckpointRecord[]
  undos: UndoRecord[]
  pending: PendingTurn | null
  lastTracked: string
  /** Next undo id magnitude; ids are `-undoSeq`. */
  undoSeq: number
  chain: Promise<unknown>
}

/** What the browser route reports after rewinding one user message. */
export interface RewindOutcome {
  /** Paths the file restore deleted or rewrote. */
  restored: string[]
  /** Whether the caller asked for the file layer at all. */
  filesRestored: boolean
  /** Child session to open, absent when the fork was refused. */
  childSessionId?: string
  /** The rewound user message text, for refilling the composer. */
  promptText: string
  /** The rewound turn, echoed so the client can name the starting point. */
  turn: number
  /** Title of the conversation that was rewound, when it had one. */
  sourceTitle?: string
  /** Negative undo id for the pre-rewind snapshot. */
  undoPoint?: number
  /** Whether the browser half should archive the source session after opening the child. */
  archiveParent: boolean
}

interface RestoreOutcome {
  restored: string[]
  childSessionId?: string
  contextOnly: boolean
  undoPoint?: number
}

/**
 * Read the session's committed events across harness versions: current builds
 * expose `snapshotEvents()`, older ones a plain `events` array. Only the
 * legacy-index fallback needs a log scan, so this stays off the hot path.
 */
function sessionEvents(session: Session): readonly SessionEvent[] {
  const candidate = session as unknown as {
    snapshotEvents?: () => readonly SessionEvent[]
    events?: readonly SessionEvent[]
  }
  if (typeof candidate.snapshotEvents === 'function') return candidate.snapshotEvents()
  return candidate.events ?? []
}

function findTurnEndSeq(session: Session, turn: number): number | undefined {
  for (const event of sessionEvents(session)) {
    if (event.type === 'turn/end' && event.data.turn === turn) return event.seq
  }
  return undefined
}

/** First text block of a real user prompt (injected context is not a label). */
function userTextOf(event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const data = event.data as { source?: { kind?: unknown }; content?: readonly { type?: unknown; text?: unknown }[] }
  if (data.source?.kind !== 'user') return undefined
  const text = data.content?.find(block => block.type === 'text')?.text
  if (typeof text !== 'string') return undefined
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  return collapsed.length === 0 ? undefined : collapsed.slice(0, 80)
}

/**
 * Full text of a real user prompt, for refilling the composer after a rewind.
 * Bounded so a pasted log cannot bloat the index file.
 */
function userPromptTextOf(event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const data = event.data as { source?: { kind?: unknown }; content?: readonly { type?: unknown; text?: unknown }[] }
  if (data.source?.kind !== 'user') return undefined
  const text = data.content?.find(block => block.type === 'text')?.text
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.slice(0, 20_000)
}

/** Parse a `/checkpoint <turn>` argument; `undefined` for an empty or invalid tail. */
export function parseTurnArg(rawInput: string): number | undefined {
  const trimmed = rawInput.trim()
  if (trimmed.length === 0) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : undefined
}

function latestTree(points: readonly CheckpointRecord[]): string | undefined {
  let latest: CheckpointRecord | undefined
  for (const point of points) {
    if (latest === undefined || point.turn > latest.turn) latest = point
  }
  return latest?.treeHash ?? undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRecord(raw: unknown): CheckpointRecord | undefined {
  if (!isRecord(raw)) return undefined
  const turn = raw['turn']
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn)) return undefined
  const treeHash = raw['treeHash']
  const changed = raw['changed']
  const capturedAt = raw['capturedAt']
  const endSeq = raw['endSeq']
  const label = raw['label']
  const preTreeHash = raw['preTreeHash']
  const startSeq = raw['startSeq']
  const promptText = raw['promptText']
  return {
    turn,
    treeHash: typeof treeHash === 'string' ? treeHash : null,
    changed: Array.isArray(changed) ? changed.filter((path): path is string => typeof path === 'string') : [],
    capturedAt: typeof capturedAt === 'number' ? capturedAt : 0,
    endSeq: typeof endSeq === 'number' && Number.isSafeInteger(endSeq) ? endSeq : null,
    ...(typeof label === 'string' && label.length > 0 ? { label } : {}),
    ...(typeof preTreeHash === 'string' ? { preTreeHash } : {}),
    ...(typeof startSeq === 'number' && Number.isSafeInteger(startSeq) ? { startSeq } : {}),
    ...(typeof promptText === 'string' && promptText.length > 0 ? { promptText } : {}),
  }
}

/**
 * `input` is optional on purpose: a Loader row without a `config:` key reaches
 * the plugin as `undefined`, and this module exports `Config` as a type only, so
 * Cordis has no schema to materialize defaults from.
 */
export function apply(ctx: Context, input?: Config | null): void {
  const config: Config = input ?? {}
  const dataDir = config.dataDir ?? join(homedir(), '.dsh', 'checkpoint')
  const untrackedFileMaxBytes = config.untrackedFileMaxBytes ?? 2 * 1024 * 1024
  if (!Number.isFinite(untrackedFileMaxBytes) || untrackedFileMaxBytes <= 0) {
    throw new Error('checkpoint: untrackedFileMaxBytes must be a positive finite number')
  }
  const subprocess = ctx.subprocess
  const gitPathPromise: Promise<string | undefined> = subprocess.resolveExecutable('git')
  const gitPath = (): Promise<string | undefined> => gitPathPromise

  const runnerFor = (git: string): CommandRunner => ({
    run: async (args, cwd, env) => {
      const handle = subprocess.spawn({
        argv: [git, ...args],
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 4 << 20, spill: { maxBytes: 64 << 20 } },
          stderr: { maxBytes: 1 << 20 },
        },
        graceMs: 10_000,
        env,
      })
      const outcome = await handle.done
      return {
        code: outcome.exitCode,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: handle.collected.stderr?.readFrom(0).text ?? '',
      }
    },
  })

  const plainRun = (git: string, args: string[], cwd: string) =>
    runnerFor(git).run(args, cwd, {})

  const states = new Map<string, SessionState>()
  const pending = new Map<string, Promise<SessionState>>()

  const stateDir = (id: string): string => join(dataDir, 'checkpoint', id)
  const indexFile = (id: string): string => join(stateDir(id), 'index.json')
  const lineageFile = (id: string): string => join(stateDir(id), 'lineage.json')

  function loadIndex(id: string): { points: CheckpointRecord[]; undos: UndoRecord[] } {
    try {
      const parsed: unknown = JSON.parse(readFileSync(indexFile(id), 'utf8'))
      if (Array.isArray(parsed)) {
        // Legacy v1 file: a bare point array.
        return {
          points: parsed.map(normalizeRecord).filter((record): record is CheckpointRecord => record !== undefined),
          undos: [],
        }
      }
      if (isRecord(parsed) && Array.isArray(parsed['points'])) {
        const undos = Array.isArray(parsed['undos']) ? parsed['undos'] : []
        return {
          points: parsed['points'].map(normalizeRecord)
            .filter((record): record is CheckpointRecord => record !== undefined),
          undos: undos.filter((record): record is UndoRecord => isRecord(record)
            && typeof record['id'] === 'number'
            && typeof record['treeHash'] === 'string'),
        }
      }
    } catch {
      // missing or corrupt index starts empty; captures rebuild it
    }
    return { points: [], undos: [] }
  }

  function persistIndex(state: SessionState): void {
    const file = indexFile(state.sessionId)
    mkdirSync(dirname(file), { recursive: true })
    const payload: IndexFile = { version: 2, points: state.points, undos: state.undos }
    writeFileSync(file, JSON.stringify(payload))
  }

  function loadLineage(id: string): Lineage | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(lineageFile(id), 'utf8'))
      if (!isRecord(parsed)) return undefined
      const parentSessionId = parsed['parentSessionId']
      const forkedTurn = parsed['forkedTurn']
      if (typeof parentSessionId !== 'string' || typeof forkedTurn !== 'number') return undefined
      if (!Number.isSafeInteger(forkedTurn)) return undefined
      return { parentSessionId, forkedTurn }
    } catch {
      return undefined
    }
  }

  function writeLineage(id: string, lineage: Lineage): void {
    const file = lineageFile(id)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(lineage))
  }

  /** All points a session may roll back to, oldest first (own plus inherited). */
  function effectivePoints(id: string, depth = 0): CheckpointRecord[] {
    const own = loadIndex(id).points
    if (depth >= 8) return own
    const lineage = loadLineage(id)
    if (lineage === undefined) return own
    const inherited = effectivePoints(lineage.parentSessionId, depth + 1)
      .filter(record => record.turn <= lineage.forkedTurn)
    const ownTurns = new Set(own.map(record => record.turn))
    return [
      ...inherited.filter(record => !ownTurns.has(record.turn)),
      ...own,
    ].sort((a, b) => a.turn - b.turn)
  }

  function mergedPoints(state: SessionState): CheckpointRecord[] {
    const lineage = loadLineage(state.sessionId)
    if (lineage === undefined) return state.points
    const inherited = effectivePoints(lineage.parentSessionId)
      .filter(record => record.turn <= lineage.forkedTurn)
    const ownTurns = new Set(state.points.map(record => record.turn))
    return [
      ...inherited.filter(record => !ownTurns.has(record.turn)),
      ...state.points,
    ].sort((a, b) => a.turn - b.turn)
  }

  /** Object databases of every ancestor checkpoint store, nearest first. */
  function ancestorObjectDirs(id: string): string[] {
    const dirs: string[] = []
    let current = id
    for (let depth = 0; depth < 8; depth++) {
      const lineage = loadLineage(current)
      if (lineage === undefined) break
      const objectsDir = join(stateDir(lineage.parentSessionId), 'git', 'objects')
      if (existsSync(objectsDir)) dirs.push(objectsDir)
      current = lineage.parentSessionId
    }
    return dirs
  }

  function nextUndoId(state: SessionState): number {
    return -(state.undoSeq++)
  }

  function pushUndo(
    state: SessionState,
    forTurn: number | null,
    treeHash: string,
    changed: string[],
  ): number {
    const id = nextUndoId(state)
    state.undos = [...state.undos, { id, forTurn, treeHash, changed, capturedAt: Date.now() }]
    return id
  }

  async function buildState(session: Session): Promise<SessionState> {
    const id = String(session.id)
    const cwd = session.header.cwd ?? ''
    const loaded = loadIndex(id)
    const undoMagnitudes = loaded.undos.map(record => Math.abs(record.id))
    const base: SessionState = {
      sessionId: id,
      cwd,
      isGitRepo: false,
      store: null,
      points: loaded.points,
      undos: loaded.undos,
      pending: null,
      lastTracked: EMPTY_TREE,
      undoSeq: (undoMagnitudes.length === 0 ? 0 : Math.max(...undoMagnitudes)) + 1,
      chain: Promise.resolve(),
    }
    base.lastTracked = latestTree(mergedPoints(base)) ?? EMPTY_TREE
    if (cwd.length === 0) return base
    const git = await gitPath()
    if (git === undefined) return base

    const probe = await plainRun(git, ['rev-parse', '--is-inside-work-tree'], cwd)
    if (probe.code !== 0 || probe.stdout.trim() !== 'true') return base

    const gitDirResult = await plainRun(git, ['rev-parse', '--absolute-git-dir'], cwd)
    const indexResult = await plainRun(git, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd)
    const sourceGitDir = gitDirResult.code === 0 ? gitDirResult.stdout.trim() : ''
    const sourceIndex = indexResult.code === 0 ? indexResult.stdout.trim() : ''
    if (sourceGitDir.length === 0 || sourceIndex.length === 0) return base

    const store = new GitSnapshotStore(runnerFor(git), {
      gitDir: join(stateDir(id), 'git'),
      workTree: cwd,
      untrackedFileMaxBytes,
      seed: { objectsDir: join(sourceGitDir, 'objects'), indexFile: sourceIndex },
      alternates: ancestorObjectDirs(id),
    })
    try {
      await store.init()
    } catch (error) {
      ctx.logger.warn(`checkpoint: failed to initialize snapshot store for ${id}: ${String(error)}`)
      return base
    }
    return { ...base, isGitRepo: true, store }
  }

  async function ensureState(session: Session): Promise<SessionState> {
    const id = String(session.id)
    const existing = states.get(id)
    if (existing !== undefined) return existing
    let building = pending.get(id)
    if (building === undefined) {
      building = buildState(session).then(built => {
        states.set(id, built)
        pending.delete(id)
        return built
      })
      pending.set(id, building)
    }
    return building
  }

  ctx.on('session/created', (session) => {
    void ensureState(session)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const startSeq = event.seq
      void ensureState(session).then((state) => {
        const pendingTurn: PendingTurn = { startSeq, pre: null, label: null, prompt: null }
        state.pending = pendingTurn
        if (!state.isGitRepo || state.store === null) return
        state.chain = state.chain
          .then(async () => {
            const captured = await state.store!.track()
            // Only the turn that installed this object may fill its pre-tree.
            if (state.pending === pendingTurn) pendingTurn.pre = captured
          })
          .catch((error: unknown) => {
            ctx.logger.warn(`checkpoint: turn-start capture failed: ${String(error)}`)
          })
      })
    } else if (event.type === 'user/message') {
      const label = userTextOf(event)
      const promptText = userPromptTextOf(event)
      if (label !== undefined || promptText !== undefined) {
        void ensureState(session).then((state) => {
          const pendingTurn = state.pending
          if (pendingTurn === null) return
          if (label !== undefined && pendingTurn.label === null) pendingTurn.label = label
          if (promptText !== undefined && pendingTurn.prompt === null) pendingTurn.prompt = promptText
        })
      }
    } else if (event.type === 'turn/end') {
      const turn = event.data.turn
      const endSeq = event.seq
      void ensureState(session).then((state) => {
        // Claim this turn's capture synchronously; the next turn installs its own.
        const pendingTurn = state.pending
        state.pending = null
        state.chain = state.chain
          .then(async () => {
            const label = pendingTurn?.label ?? undefined
            const promptText = pendingTurn?.prompt ?? undefined
            const startSeq = pendingTurn?.startSeq
            if (state.isGitRepo && state.store !== null) {
              const pre = pendingTurn?.pre ?? state.lastTracked
              const post = await state.store.track()
              const changed = pre === post ? [] : await state.store.patch(pre, post)
              const record: CheckpointRecord = {
                turn,
                treeHash: post,
                changed,
                capturedAt: Date.now(),
                endSeq,
                preTreeHash: pre,
                ...(startSeq === undefined ? {} : { startSeq }),
                ...(label === undefined ? {} : { label }),
                ...(promptText === undefined ? {} : { promptText }),
              }
              state.points = [...state.points.filter(item => item.turn !== turn), record]
              state.lastTracked = post
            } else {
              const record: CheckpointRecord = {
                turn,
                treeHash: null,
                changed: [],
                capturedAt: Date.now(),
                endSeq,
                ...(startSeq === undefined ? {} : { startSeq }),
                ...(label === undefined ? {} : { label }),
                ...(promptText === undefined ? {} : { promptText }),
              }
              state.points = [...state.points.filter(item => item.turn !== turn), record]
            }
            persistIndex(state)
          })
          .catch((error: unknown) => {
            ctx.logger.warn(`checkpoint: turn-end capture failed: ${String(error)}`)
          })
      })
    }
  })

  /** Fork the conversation at a turn boundary, preferring the Session Controller. */
  /**
   * Put one freshly forked child at the top of its workspace account.
   *
   * The Session Controller attaches a fork with `attachSession`, which prepends,
   * but only when it resolves a workspace from the source header — and the
   * bare-SessionStore fallback attaches nothing at all, which leaves the child
   * ungrouped at the end of the sidebar. Doing it here makes the placement
   * independent of which fork path ran. Ordering is cosmetic, so every failure
   * is contained.
   */
  async function placeChildFirst(parentId: string, childId: string): Promise<void> {
    const registry = (ctx as unknown as { get(name: string): unknown }).get('workspaceRegistry') as
      | {
        list(): {
          sessionIds: readonly string[]
          attachSession(sessionId: string): Promise<void>
          insertSessionBefore(sessionId: string, beforeSessionId?: string): Promise<void>
        }[]
      }
      | undefined
    if (registry === undefined || typeof registry.list !== 'function') return
    const workspace = registry.list().find(candidate => candidate.sessionIds.includes(parentId))
    if (workspace === undefined) return
    try {
      await workspace.attachSession(childId)
      const first = workspace.sessionIds.find(id => id !== childId)
      // `insertSessionBefore` without an anchor appends, so never pass undefined.
      if (first !== undefined) await workspace.insertSessionBefore(childId, first)
    } catch (error) {
      ctx.logger.warn(`checkpoint: could not place ${childId} first in its workspace: ${String(error)}`)
    }
  }

  /**
   * Version the forked conversation's title so the sidebar distinguishes the
   * branches: `Fix login` forks to `Fix login - V2`, and rewinding that child
   * yields `Fix login - V3`. The title service is optional and the rename is
   * cosmetic, so every failure is contained.
   */
  function titleOf(session: Session): string | undefined {
    const titles = (ctx as unknown as { get(name: string): unknown }).get('sessionTitle') as
      | { get(session: Session): { title?: string } | undefined }
      | undefined
    if (titles === undefined || typeof titles.get !== 'function') return undefined
    try {
      const title = titles.get(session)?.title
      return typeof title === 'string' && title.trim().length > 0 ? title : undefined
    } catch {
      return undefined
    }
  }

  function versionChildTitle(parent: Session, childId: string): void {
    if (config.renameForkedSession === false) return
    const titles = (ctx as unknown as { get(name: string): unknown }).get('sessionTitle') as
      | {
        get(session: Session): { title?: string } | undefined
        rename(session: Session, title: string): unknown
      }
      | undefined
    if (titles === undefined || typeof titles.get !== 'function' || typeof titles.rename !== 'function') return
    try {
      const source = titleOf(parent)
      if (source === undefined || source.trim().length === 0) return
      const child = ctx.sessions.get(childId as never)
      if (child === undefined) return
      const next = versionedTitle(source)
      if (next !== source) titles.rename(child, next)
    } catch (error) {
      ctx.logger.warn(`checkpoint: could not version the title of ${childId}: ${String(error)}`)
    }
  }

  async function forkAt(session: Session, state: SessionState, boundary: number, forkedTurn: number): Promise<string | undefined> {
    const forker = (ctx as unknown as { get(name: string): unknown }).get('sessionController') as
      | { fork(request: { sessionId: string; atSeq: number }): Promise<{ sessionId: string }> }
      | undefined
    if (forker !== undefined && typeof forker.fork === 'function') {
      try {
        await (ctx.sessions as unknown as { flush?(session: Session): Promise<unknown> }).flush?.(session)
        const child = await forker.fork({ sessionId: state.sessionId, atSeq: boundary })
        const childId = String(child.sessionId)
        writeLineage(childId, { parentSessionId: state.sessionId, forkedTurn })
        await placeChildFirst(state.sessionId, childId)
        versionChildTitle(session, childId)
        return childId
      } catch (error) {
        ctx.logger.warn(`checkpoint: session-controller fork failed, falling back: ${String(error)}`)
      }
    }
    try {
      // `boundary` is a plain number; from 0.2.x the parameter is the branded
      // `SessionSeq`, whose runtime constructor is the identity function.
      const child = ctx.sessions.fork(session, boundary as never)
      const childId = String(child.id)
      writeLineage(childId, { parentSessionId: state.sessionId, forkedTurn })
      // The bare store attaches nothing, so this is what keeps the child in the
      // workspace instead of dropping it into Ungrouped.
      await placeChildFirst(state.sessionId, childId)
      versionChildTitle(session, childId)
      return childId
    } catch (error) {
      ctx.logger.warn(`checkpoint: session fork failed: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Rewind one user message: restore the worktree to the state the message was
   * sent from and fork the conversation just before the turn that carried it.
   * This is the browser half's action; `performRestore` keeps the model-facing
   * "jump to a completed turn" semantics.
   */
  const rewindToPrompt = async (
    session: Session,
    turn: number,
    options: { restoreFiles: boolean },
  ): Promise<RewindOutcome> => {
    const state = await ensureState(session)
    const points = mergedPoints(state)
    const position = points.findIndex(record => record.turn === turn)
    if (position < 0) {
      const available = points.map(item => item.turn).join(', ') || 'none'
      throw new Error(`no checkpoint for turn ${turn} (turns: ${available})`)
    }
    const point = points[position]!
    const previous = position === 0 ? undefined : points[position - 1]!

    // The cut is the end of the previous turn; the turn/start fallback covers
    // sessions captured before `endSeq`/`startSeq` were recorded.
    const previousEnd = previous?.endSeq ?? (previous === undefined ? undefined : findTurnEndSeq(session, previous.turn))
    const beforeStart = point.startSeq === undefined || point.startSeq === null ? undefined : point.startSeq - 1
    const boundary = previousEnd ?? beforeStart
    if (boundary === undefined || boundary < 0) {
      throw new Error('this is the first message of the session; there is no earlier conversation state to restore')
    }

    let restored: string[] = []
    let undoPoint: number | undefined
    const target = point.preTreeHash ?? previous?.treeHash ?? null
    if (options.restoreFiles && state.isGitRepo && state.store !== null && target !== null) {
      for (const objectsDir of ancestorObjectDirs(state.sessionId)) state.store.addAlternate(objectsDir)
      const preRevert = await state.store.track()
      restored = await state.store.restore(target, preRevert)
      state.lastTracked = target
      undoPoint = pushUndo(state, turn, preRevert, restored)
      persistIndex(state)
    }

    const childSessionId = await forkAt(session, state, boundary, previous?.turn ?? 0)
    return {
      restored,
      filesRestored: options.restoreFiles,
      ...childSessionId === undefined ? {} : { childSessionId },
      promptText: point.promptText ?? point.label ?? '',
      turn,
      ...titleOf(session) === undefined ? {} : { sourceTitle: titleOf(session) },
      archiveParent: config.archiveParentAfterRewind !== false,
      ...undoPoint === undefined ? {} : { undoPoint },
    }
  }

  // Browser bridge: the client half renders the rewind rule and calls this
  // route. Optional — headless compositions have no connection service.
  ctx.inject(['connection'], (scoped) => {
    const connection = scoped.get('connection') as
      | {
        fetch: {
          register(route: {
            path: string
            methods: readonly string[]
            requestBody: 'buffered'
            fetch(request: Request): Promise<Response>
          }): () => void
        }
      }
      | undefined
    if (connection === undefined || typeof connection.fetch?.register !== 'function') return
    const json = (value: unknown): Response =>
      new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
    scoped.effect(() => connection.fetch.register({
      path: '/api/dsh-checkpoint',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await request.json() as {
            endpoint?: unknown
            sessionId?: unknown
            turn?: unknown
            restoreFiles?: unknown
          }
          const sessionId = String(body.sessionId ?? '')
          const session = sessionId.length === 0 ? undefined : ctx.sessions.get(sessionId as never)
          if (session === undefined) return json({ ok: false, error: { message: 'that session is not live on this host' } })
          if (body.endpoint === 'status') {
            // Lets the browser ask whether "also restore files" is a real choice.
            const state = await ensureState(session)
            return json({ ok: true, value: { isGitRepo: state.isGitRepo } })
          }
          if (body.endpoint !== 'rewind') return json({ ok: false, error: { message: `unknown endpoint: ${String(body.endpoint)}` } })
          const turn = Number(body.turn)
          if (!Number.isSafeInteger(turn) || turn <= 0) {
            return json({ ok: false, error: { message: 'sessionId and a positive turn are required' } })
          }
          return json({
            ok: true,
            value: await rewindToPrompt(session, turn, { restoreFiles: body.restoreFiles !== false }),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`checkpoint: rewind request failed: ${message}`)
          return json({ ok: false, error: { message } })
        }
      },
    }), 'dsh-checkpoint: browser route')
  })

  const performRestore = async (session: Session, turn: number): Promise<RestoreOutcome> => {
    const state = await ensureState(session)
    const point = turn > 0 ? mergedPoints(state).find(record => record.turn === turn) : undefined
    const undo = turn < 0 ? state.undos.find(record => record.id === turn) : undefined
    if (point === undefined && undo === undefined) {
      const available = mergedPoints(state).map(item => item.turn).join(', ') || 'none'
      const undoIds = state.undos.map(item => item.id).join(', ') || 'none'
      throw new Error(`no checkpoint for ${turn > 0 ? `turn ${turn}` : `undo ${turn}`} (turns: ${available}; undos: ${undoIds})`)
    }

    let restored: string[] = []
    let contextOnly = true
    let undoPoint: number | undefined
    if (state.isGitRepo && state.store !== null) {
      const targetHash = point?.treeHash ?? undo?.treeHash
      if (targetHash !== undefined && targetHash !== null) {
        for (const objectsDir of ancestorObjectDirs(state.sessionId)) state.store.addAlternate(objectsDir)
        const preRevert = await state.store.track()
        restored = await state.store.restore(targetHash, preRevert)
        contextOnly = false
        state.lastTracked = targetHash
        undoPoint = pushUndo(state, point?.turn ?? undo?.forTurn ?? null, preRevert, restored)
        persistIndex(state)
      }
    }

    let childSessionId: string | undefined
    if (point !== undefined) {
      const boundary = point.endSeq ?? findTurnEndSeq(session, point.turn)
      if (boundary !== undefined) {
        childSessionId = await forkAt(session, state, boundary, point.turn)
      }
    }
    return {
      restored,
      contextOnly,
      ...childSessionId === undefined ? {} : { childSessionId },
      ...undoPoint === undefined ? {} : { undoPoint },
    }
  }

  const describeOutcome = (turn: number, outcome: RestoreOutcome): string => {
    if (outcome.contextOnly) {
      return `Rolled the conversation back to turn ${turn} in session ${outcome.childSessionId ?? '(fork failed)'}; no files were restored (not a git workspace).`
    }
    if (turn < 0) {
      return `Undid the restore; restored ${outcome.restored.length} files. Undo with checkpoint_restore(${outcome.undoPoint ?? '?'}).`
    }
    return `Restored ${outcome.restored.length} files and opened the restored session ${outcome.childSessionId ?? '(fork failed)'} at turn ${turn}. Undo with checkpoint_restore(${outcome.undoPoint ?? '?'}).`
  }

  ctx.tools.register(defineTool({
    name: 'checkpoint_list',
    description: 'List the rollback points captured for this session, oldest first. Each point is one completed turn; in a git workspace the file changes of that turn are recorded too. Points inherited from a fork parent remain available.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          isGitRepo: { type: 'boolean', required: true },
          points: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                turn: { type: 'integer', required: true },
                changedCount: { type: 'integer', required: true },
                capturedAt: { type: 'number', required: true },
                label: { type: 'string' },
              },
            },
          },
          undoPoint: { type: 'number' },
        },
      },
      render: (_args, value) => {
        const points = value.points.map(point => {
          const label = point.label === undefined ? '' : ` "${point.label}"`
          return `turn ${point.turn}${label} (${point.changedCount} files)`
        })
        const undo = value.undoPoint === undefined ? '' : ` Latest undo: ${value.undoPoint}.`
        return [{
          type: 'text',
          text: `Rollback points: ${points.join(', ') || 'none'}. Git workspace: ${value.isGitRepo}.${undo}`,
        }]
      },
    },
    execute: async (_args, exec) => {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('checkpoint_list requires an agent session')
      const state = await ensureState(session)
      const points = mergedPoints(state)
      return {
        isGitRepo: state.isGitRepo,
        points: points.map(record => ({
          turn: record.turn,
          changedCount: record.changed.length,
          capturedAt: record.capturedAt,
          ...(record.label === undefined ? {} : { label: record.label }),
        })),
        ...state.undos.length === 0 ? {} : { undoPoint: state.undos[state.undos.length - 1]!.id },
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'checkpoint_restore',
    description: 'Roll the session back to a completed turn from checkpoint_list. In a git workspace the files changed after that turn are restored and the conversation continues in a forked session seeded at that turn. A negative turn is an undo id: it restores the files captured before the previous restore without forking. The current state is snapshotted first, so every restore stays undoable.',
    parameters: {
      turn: { type: 'number', required: true, description: 'Turn number from checkpoint_list, or a negative undo id from a previous restore.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          restored: { type: 'array', required: true, items: { type: 'string' } },
          childSessionId: { type: 'string' },
          contextOnly: { type: 'boolean', required: true },
          undoPoint: { type: 'number' },
        },
      },
      render: (args, value) => [{ type: 'text', text: describeOutcome(args.turn, value) }],
      // Durable presentation payload the browser half reads to open the restored session.
      presentationMeta: (_args, value) => {
        const outcome = value as { childSessionId?: unknown; undoPoint?: unknown }
        return {
          checkpoint: {
            ...typeof outcome.childSessionId === 'string' ? { childSessionId: outcome.childSessionId } : {},
            ...typeof outcome.undoPoint === 'number' ? { undoPoint: outcome.undoPoint } : {},
          },
        }
      },
    },
    execute: async (args, exec) => {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('checkpoint_restore requires an agent session')
      return performRestore(session, args.turn)
    },
  }))

  const commands = ctx.get('commands')
  if (commands !== undefined) {
    ctx.effect(() => {
      const unregister = commands.register({
        name: 'checkpoint',
        description: 'Roll this session back to a completed turn, restoring files and conversation',
        handler: async (invocation) => {
          try {
            const session = invocation.agent?.session
            if (session === undefined) return { kind: 'error', text: 'checkpoint requires an agent session' }
            const turn = parseTurnArg(invocation.rawInput)
            if (turn === undefined) {
              const state = await ensureState(session)
              const available = mergedPoints(state).map(item => item.turn).join(', ') || 'none'
              return { kind: 'error', text: `usage: /checkpoint <turn> (available turns: ${available})` }
            }
            const outcome = await performRestore(session, turn)
            return { kind: 'success', text: describeOutcome(turn, outcome) }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `checkpoint: ${message}` }
          }
        },
      })
      return () => {
        unregister()
      }
    }, 'dsh-checkpoint command lifecycle')
  }
}
