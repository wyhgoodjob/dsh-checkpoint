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

export const name = 'checkpoint'
export const inject = ['subprocess', 'sessions', 'tools'] as const

export interface Config {
  /** Root for checkpoint state; defaults to `<home>/.dsh/checkpoint`. */
  dataDir?: string
  /** Untracked files at or above this byte size are excluded from capture. */
  untrackedFileMaxBytes?: number
}

/** One completed turn's rollback point. */
export interface CheckpointRecord {
  turn: number
  treeHash: string | null
  changed: string[]
  capturedAt: number
  /** Inclusive `turn/end` event seq; null on records written before this field existed. */
  endSeq: number | null
  /** First text of the user message that opened the turn, for the restore menu. */
  label?: string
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

interface SessionState {
  sessionId: string
  cwd: string
  isGitRepo: boolean
  store: GitSnapshotStore | null
  points: CheckpointRecord[]
  undos: UndoRecord[]
  pendingPre: string | null
  pendingLabel: string | null
  lastTracked: string
  /** Next undo id magnitude; ids are `-undoSeq`. */
  undoSeq: number
  chain: Promise<unknown>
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
  return {
    turn,
    treeHash: typeof treeHash === 'string' ? treeHash : null,
    changed: Array.isArray(changed) ? changed.filter((path): path is string => typeof path === 'string') : [],
    capturedAt: typeof capturedAt === 'number' ? capturedAt : 0,
    endSeq: typeof endSeq === 'number' && Number.isSafeInteger(endSeq) ? endSeq : null,
    ...(typeof label === 'string' && label.length > 0 ? { label } : {}),
  }
}

export function apply(ctx: Context, config: Config): void {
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
      pendingPre: null,
      pendingLabel: null,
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
      void ensureState(session).then((state) => {
        if (!state.isGitRepo || state.store === null) return
        state.chain = state.chain
          .then(async () => {
            state.pendingPre = await state.store!.track()
            state.pendingLabel = null
          })
          .catch((error: unknown) => {
            ctx.logger.warn(`checkpoint: turn-start capture failed: ${String(error)}`)
          })
      })
    } else if (event.type === 'user/message') {
      const label = userTextOf(event)
      if (label !== undefined) {
        void ensureState(session).then((state) => {
          if (state.pendingLabel === null) state.pendingLabel = label
        })
      }
    } else if (event.type === 'turn/end') {
      const turn = event.data.turn
      const endSeq = event.seq
      void ensureState(session).then((state) => {
        state.chain = state.chain
          .then(async () => {
            const label = state.pendingLabel
            if (state.isGitRepo && state.store !== null) {
              const pre = state.pendingPre ?? state.lastTracked
              const post = await state.store.track()
              const changed = pre === post ? [] : await state.store.patch(pre, post)
              const record: CheckpointRecord = {
                turn,
                treeHash: post,
                changed,
                capturedAt: Date.now(),
                endSeq,
                ...(label === null ? {} : { label }),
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
                ...(label === null ? {} : { label }),
              }
              state.points = [...state.points.filter(item => item.turn !== turn), record]
            }
            state.pendingPre = null
            state.pendingLabel = null
            persistIndex(state)
          })
          .catch((error: unknown) => {
            ctx.logger.warn(`checkpoint: turn-end capture failed: ${String(error)}`)
          })
      })
    }
  })

  /** Fork the conversation at a turn boundary, preferring the Session Controller. */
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
        return childId
      } catch (error) {
        ctx.logger.warn(`checkpoint: session-controller fork failed, falling back: ${String(error)}`)
      }
    }
    try {
      const child = ctx.sessions.fork(session, boundary)
      const childId = String(child.id)
      writeLineage(childId, { parentSessionId: state.sessionId, forkedTurn })
      return childId
    } catch (error) {
      ctx.logger.warn(`checkpoint: session fork failed: ${String(error)}`)
      return undefined
    }
  }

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
