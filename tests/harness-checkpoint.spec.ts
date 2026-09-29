/**
 * Real-composition smoke for dsh-checkpoint, run inside a deepseek-harness
 * checkout (it imports harness packages and a scratch copy of the plugin):
 *
 *   1. Copy src/index.ts, src/git-snapshot.ts, and src/client.ts into the
 *      harness checkout at .scratch-checkpoint/ (the import below resolves
 *      that path).
 *   2. Copy this file to packages/preset/agent-presets/tests/ in the harness.
 *   3. pnpm exec vitest run packages/preset/agent-presets/tests/harness-checkpoint.spec.ts
 *
 * Covers: git-worktree capture + checkpoint_restore (file revert + fork at the
 * turn boundary), staged undo (negative undo ids survive the current turn's
 * capture), fork lineage (a child restores to an inherited turn through the
 * parent's object database), and non-git context-only degradation.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Group from '@deepseek-ai/cordis-plugin-group'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import * as Checkpoint from '../../../../.scratch-checkpoint/index.ts'
import { describe, expect, it } from 'vitest'

const APP_BASE = pathToFileURL('/home/clover/deepseek-harness/apps/cli').href + '/'

async function harness(dataDir: string, onCommandRegister?: (definition: unknown) => void): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = APP_BASE
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubprocessLocal)
  if (onCommandRegister !== undefined) {
    ctx.provide('commands', { register: (definition: unknown) => { onCommandRegister(definition); return () => {} } } as never)
  } else {
    await ctx.plugin(CommandRuntime)
  }
  await ctx.plugin(Checkpoint, { dataDir })
  return ctx
}

async function poll(check: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now()
  while (true) {
    try {
      if (check()) return
    } catch {
      // The index file may not exist yet.
    }
    if (Date.now() - start > ms) throw new Error('poll timeout')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

async function execute(ctx: Context, name: string, args: unknown, agent: never): Promise<any> {
  return ctx.tools.execute({
    callId: 'scratch-call' as never,
    name,
    arguments: args,
    agent,
    signal: new AbortController().signal,
  } as never)
}

interface IndexShape {
  version: number
  points: { turn: number; treeHash: string | null; changed: string[]; endSeq: number | null }[]
  undos: { id: number; forTurn: number | null; treeHash: string; changed: string[] }[]
}

function readIndex(file: string): IndexShape {
  return JSON.parse(readFileSync(file, 'utf8')) as IndexShape
}

function listFiles(dir: string): string[] {
  return execFileSync('ls', [dir], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort()
}

describe('scratch: dsh-checkpoint plugin', () => {
  it('captures turns and restores files via fork+reseed in a git worktree', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-smoke-'))
    const work = join(base, 'work')
    mkdirSync(work, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: work })
    const dataDir = join(base, 'data')

    const ctx = await harness(dataDir)
    const handle = await ctx.agents.create({
      sessionId: SessionId('s-cp'),
      meta: { cwd: work },
      setup: async () => {},
    })
    const session = handle.agent.session
    const indexFile = join(dataDir, 'checkpoint', 's-cp', 'index.json')

    session.append('turn/start', { turn: 1 })
    // First capture pays for git init plus the initial index scan; give it
    // time so the pre-turn tree is provably empty when a.txt is written.
    await new Promise(resolve => setTimeout(resolve, 3000))
    writeFileSync(join(work, 'a.txt'), 'v1')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await poll(() => existsSync(indexFile) && readIndex(indexFile).points.some(record => record.turn === 1))
    const firstIndex = readIndex(indexFile)
    expect(firstIndex.version).toBe(2)
    expect(firstIndex.points.find(record => record.turn === 1)?.changed).toEqual(['a.txt'])
    expect(typeof firstIndex.points.find(record => record.turn === 1)?.endSeq).toBe('number')

    session.append('turn/start', { turn: 2 })
    await new Promise(resolve => setTimeout(resolve, 300))
    writeFileSync(join(work, 'a.txt'), 'v2')
    writeFileSync(join(work, 'b.txt'), 'extra')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await poll(() => readIndex(indexFile).points.some(record => record.turn === 2))

    const restoreResult = await execute(ctx, 'checkpoint_restore', { turn: 1 }, handle.agent as never)
    console.log('RESTORE RESULT:', JSON.stringify(restoreResult).slice(0, 400))

    await poll(() => readFileSync(join(work, 'a.txt'), 'utf8') === 'v1')
    expect(existsSync(join(work, 'b.txt'))).toBe(false)

    const childId = String(restoreResult.value.childSessionId)
    const lineage = JSON.parse(readFileSync(join(dataDir, 'checkpoint', childId, 'lineage.json'), 'utf8')) as unknown
    expect(lineage).toEqual({ parentSessionId: 's-cp', forkedTurn: 1 })
    expect(restoreResult.value.undoPoint).toBe(-1)

    const listResult = await execute(ctx, 'checkpoint_list', {}, handle.agent as never)
    console.log('LIST RESULT:', JSON.stringify(listResult).slice(0, 300))
    expect(JSON.stringify(listResult)).toContain('"isGitRepo":true')

    await handle.dispose()
  }, 90_000)

  it('keeps the staged undo after the restore turn completes, and undoing restores the files', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-undo-'))
    const work = join(base, 'work')
    mkdirSync(work, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: work })
    const dataDir = join(base, 'data')

    const ctx = await harness(dataDir)
    const handle = await ctx.agents.create({
      sessionId: SessionId('s-undo'),
      meta: { cwd: work },
      setup: async () => {},
    })
    const session = handle.agent.session
    const indexFile = join(dataDir, 'checkpoint', 's-undo', 'index.json')

    session.append('turn/start', { turn: 1 })
    await new Promise(resolve => setTimeout(resolve, 3000))
    writeFileSync(join(work, 'f1.txt'), 'one')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await poll(() => existsSync(indexFile) && readIndex(indexFile).points.some(record => record.turn === 1))

    session.append('turn/start', { turn: 2 })
    await new Promise(resolve => setTimeout(resolve, 300))
    writeFileSync(join(work, 'f2.txt'), 'two')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await poll(() => readIndex(indexFile).points.some(record => record.turn === 2))

    // A tool call happens inside an open turn: restore to turn 1 while turn 3 is open.
    session.append('turn/start', { turn: 3 })
    const restoreResult = await execute(ctx, 'checkpoint_restore', { turn: 1 }, handle.agent as never)
    const undoPoint = restoreResult.value.undoPoint as number
    expect(undoPoint).toBe(-1)
    expect(listFiles(work)).toEqual(['f1.txt'])

    const beforeTurnEnd = readIndex(indexFile)
    const undoTree = beforeTurnEnd.undos.find(record => record.id === undoPoint)?.treeHash
    expect(typeof undoTree).toBe('string')

    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    await poll(() => readIndex(indexFile).points.some(record => record.turn === 3))
    const afterTurnEnd = readIndex(indexFile)
    // The turn-3 capture replaced the point for turn 3, never the undo.
    expect(afterTurnEnd.undos).toHaveLength(1)
    expect(afterTurnEnd.undos[0]?.id).toBe(undoPoint)
    expect(afterTurnEnd.undos[0]?.treeHash).toBe(undoTree)

    const undoResult = await execute(ctx, 'checkpoint_restore', { turn: undoPoint }, handle.agent as never)
    console.log('UNDO RESULT:', JSON.stringify(undoResult).slice(0, 300))
    expect(undoResult.value.childSessionId).toBeUndefined()
    expect(listFiles(work)).toEqual(['f1.txt', 'f2.txt'])
    expect(undoResult.value.undoPoint).toBe(-2)

    await handle.dispose()
  }, 90_000)

  it('restores an inherited turn from a forked child through the parent object database', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-lineage-'))
    const work = join(base, 'work')
    mkdirSync(work, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: work })
    const dataDir = join(base, 'data')

    let captured: unknown
    const ctx = await harness(dataDir, (definition) => { captured = definition })
    const handle = await ctx.agents.create({
      sessionId: SessionId('s-lineage'),
      meta: { cwd: work },
      setup: async () => {},
    })
    const session = handle.agent.session
    const indexFile = join(dataDir, 'checkpoint', 's-lineage', 'index.json')

    for (const turn of [1, 2]) {
      session.append('turn/start', { turn })
      await new Promise(resolve => setTimeout(resolve, turn === 1 ? 3000 : 300))
      writeFileSync(join(work, `f${turn}.txt`), `v${turn}`)
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      await poll(() => readIndex(indexFile).points.some(record => record.turn === turn))
    }

    const restoreResult = await execute(ctx, 'checkpoint_restore', { turn: 2 }, handle.agent as never)
    const childId = String(restoreResult.value.childSessionId)
    const child = ctx.sessions.get(SessionId(childId))
    expect(child).toBeDefined()
    await poll(() => existsSync(join(dataDir, 'checkpoint', childId, 'lineage.json')))

    // The child inherits turns 1-2; its own controller can still restore to turn 1
    // even though f2's deletion needs the parent's tree objects.
    const definition = captured as { handler: (invocation: unknown) => Promise<{ kind: string; text?: string }> }
    const inherited = await definition.handler({ agent: { session: child }, rawInput: '1' })
    console.log('INHERITED RESTORE:', JSON.stringify(inherited))
    expect(inherited.kind).toBe('success')
    expect(listFiles(work)).toEqual(['f1.txt'])

    await handle.dispose()
  }, 90_000)

  it('degrades to context-only rollback outside a git worktree', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-nongit-'))
    const work = join(base, 'work')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'plain.txt'), 'keep')
    const dataDir = join(base, 'data')

    const ctx = await harness(dataDir)
    const handle = await ctx.agents.create({
      sessionId: SessionId('s-ng'),
      meta: { cwd: work },
      setup: async () => {},
    })
    const session = handle.agent.session

    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const indexFile = join(dataDir, 'checkpoint', 's-ng', 'index.json')
    await poll(() => existsSync(indexFile) && readIndex(indexFile).points.some(record => record.turn === 1))
    console.log('NONGIT INDEX FILE:', readFileSync(indexFile, 'utf8'))

    const listResult = await execute(ctx, 'checkpoint_list', {}, handle.agent as never)
    console.log('NONGIT LIST RESULT:', JSON.stringify(listResult).slice(0, 300))
    expect(JSON.stringify(listResult)).toContain('"isGitRepo":false')

    const restoreResult = await execute(ctx, 'checkpoint_restore', { turn: 1 }, handle.agent as never)
    console.log('NONGIT RESTORE RESULT:', JSON.stringify(restoreResult).slice(0, 300))
    expect(JSON.stringify(restoreResult)).toContain('"contextOnly":true')
    expect(readFileSync(join(work, 'plain.txt'), 'utf8')).toBe('keep')

    await handle.dispose()
  }, 60_000)

  it('registers the /checkpoint command on the real commands registry', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-cmd-'))
    const work = join(base, 'work')
    mkdirSync(work, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: work })

    const ctx = await harness(join(base, 'data'))
    const handle = await ctx.agents.create({
      sessionId: SessionId('s-cmd'),
      meta: { cwd: work },
      setup: async () => {},
    })
    const names = ctx.tools.schemas(handle.agent).map(schema => schema.name)
    expect(names).toContain('checkpoint_list')
    expect(names).toContain('checkpoint_restore')
    await handle.dispose()
  }, 60_000)

  it('command handler rolls back from the rawInput turn argument', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-checkpoint-cmdrun-'))
    const work = join(base, 'work')
    mkdirSync(work, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: work })
    const dataDir = join(base, 'data')

    expect(Checkpoint.parseTurnArg('3')).toBe(3)
    expect(Checkpoint.parseTurnArg('-1')).toBe(-1)
    expect(Checkpoint.parseTurnArg('0')).toBeUndefined()
    expect(Checkpoint.parseTurnArg('')).toBeUndefined()
    expect(Checkpoint.parseTurnArg('abc')).toBeUndefined()

    let captured: unknown
    const ctx = await harness(dataDir, (definition) => { captured = definition })
    const handle = await ctx.agents.create({
      sessionId: SessionId('s-cmdrun'),
      meta: { cwd: work },
      setup: async () => {},
    })
    const session = handle.agent.session
    const indexFile = join(dataDir, 'checkpoint', 's-cmdrun', 'index.json')

    session.append('turn/start', { turn: 1 })
    await new Promise(resolve => setTimeout(resolve, 3000))
    writeFileSync(join(work, 'a.txt'), 'v1')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await poll(() => existsSync(indexFile) && readIndex(indexFile).points.some(record => record.turn === 1))

    session.append('turn/start', { turn: 2 })
    await new Promise(resolve => setTimeout(resolve, 300))
    writeFileSync(join(work, 'a.txt'), 'v2')
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await poll(() => readIndex(indexFile).points.some(record => record.turn === 2))

    const definition = captured as { handler: (invocation: unknown) => Promise<{ kind: string; text?: string }> }
    const result = await definition.handler({ agent: handle.agent, rawInput: '1' })
    console.log('COMMAND RESULT:', JSON.stringify(result))

    expect(result.kind).toBe('success')
    await poll(() => readFileSync(join(work, 'a.txt'), 'utf8') === 'v1')

    const noArg = await definition.handler({ agent: handle.agent, rawInput: '' })
    expect(noArg.kind).toBe('error')
    expect(noArg.text ?? '').toContain('usage')

    await handle.dispose()
  }, 90_000)
})
