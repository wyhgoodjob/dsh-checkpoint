/**
 * Client-half unit test: the browser bundle must open the restored child only
 * on a fresh append of a checkpoint restore result, and retry until the
 * Client session catalog knows the child. Runs in Node with a fake Context —
 * `src/client.ts` deliberately has no runtime harness imports.
 */

import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client.ts'

interface FeedEntry {
  event: { type: string; data?: { meta?: unknown } }
}

interface FeedChange {
  kind: string
  entries: FeedEntry[]
}

function setup(openSessionImpl?: (id: string) => void) {
  let listener: (() => void) | undefined
  let change: FeedChange = { kind: 'append', entries: [] }
  const binding = {
    sessionId: 's-1',
    ctx: { effect: (callback: () => () => void) => callback() },
    eventSource: {
      subscribe: (next: () => void) => {
        listener = next
        return () => { listener = undefined }
      },
      getSnapshot: () => ({ change }),
    },
  }
  const openSession = vi.fn((id: string) => { openSessionImpl?.(id) })
  const refresh = vi.fn(async () => {})
  let resolveBinding: ((materialized: unknown) => unknown) | undefined
  const provide = vi.fn((descriptor: { resolve(materialized: unknown): unknown }) => {
    resolveBinding = descriptor.resolve.bind(descriptor)
    return () => {}
  })
  apply({
    sessions: { refresh },
    uiSession: { provide },
    uiWorkspace: { openSession },
  } as never)
  return {
    openSession,
    refresh,
    deliver(next: FeedChange) {
      change = next
      resolveBinding?.(binding)
      listener?.()
    },
  }
}

const RESTORE_RESULT: FeedEntry = {
  event: { type: 'tool/result', data: { meta: { checkpoint: { childSessionId: 'child-1', undoPoint: -1 } } } },
}

describe('checkpoint client half', () => {
  it('opens the restored child on a fresh append of the restore result', () => {
    const harness = setup()
    harness.deliver({ kind: 'append', entries: [RESTORE_RESULT] })
    expect(harness.openSession).toHaveBeenCalledTimes(1)
    expect(harness.openSession).toHaveBeenCalledWith('child-1')
  })

  it('ignores history loads, other events, and results without the checkpoint meta', () => {
    const harness = setup()
    harness.deliver({ kind: 'replace', entries: [RESTORE_RESULT] })
    harness.deliver({ kind: 'append', entries: [{ event: { type: 'assistant/message' } }] })
    harness.deliver({ kind: 'append', entries: [{ event: { type: 'tool/result', data: { meta: { other: true } } } }] })
    harness.deliver({ kind: 'append', entries: [{ event: { type: 'tool/result' } }] })
    expect(harness.openSession).not.toHaveBeenCalled()
  })

  it('retries after refreshing the session catalog when the child is not known yet', async () => {
    let attempts = 0
    const harness = setup(() => {
      attempts += 1
      if (attempts === 1) throw new Error('unknown session child-1')
    })
    harness.deliver({ kind: 'append', entries: [RESTORE_RESULT] })
    expect(harness.refresh).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => { expect(harness.openSession).toHaveBeenCalledTimes(2) })
  })
})
