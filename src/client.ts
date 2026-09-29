/**
 * dsh-checkpoint browser half: open the restored fork.
 *
 * The host half restores files and forks the conversation at the checkpoint,
 * then projects `{ checkpoint: { childSessionId, undoPoint } }` onto the
 * `tool/result` that carries the outcome. This half watches each materialized
 * session's event feed and, on a fresh append of that result, navigates the
 * UI to the child session. The child's transcript is seeded through the
 * checkpoint, so the discarded tail is no longer displayed (the native dsh
 * equivalent of an opencode-style restore) and the next prompt continues the
 * clean context.
 *
 * Kept free of runtime imports: the bundle only touches client services
 * through the Cordis Context, so the emitted `lib/client.js` is a single
 * dependency-free ESM module the web boot graph can serve.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

export const inject = ['sessions', 'uiSession', 'uiWorkspace'] as const

interface CheckpointResultMeta {
  checkpoint?: {
    childSessionId?: unknown
  }
}

interface SessionEventLike {
  type: string
  data?: { meta?: unknown }
}

interface EventFeed {
  subscribe(listener: () => void): () => void
  getSnapshot(): {
    change: {
      kind: string
      entries?: readonly { event: SessionEventLike }[]
    }
  }
}

interface SessionBindingLike {
  sessionId: SessionId
  ctx: Context
  eventSource: EventFeed
}

interface ClientFacade {
  sessions: { refresh(): Promise<void> }
  uiSession: {
    provide(descriptor: {
      resolve(binding: SessionBindingLike): Record<string, never>
    }): () => void
  }
  uiWorkspace: {
    openSession(target: SessionId): void
  }
}

/** The child session id a checkpoint restore result carries, when any. */
function restoredChild(event: SessionEventLike): string | undefined {
  if (event.type !== 'tool/result') return undefined
  const meta = event.data?.meta as CheckpointResultMeta | undefined
  const child = meta?.checkpoint?.childSessionId
  return typeof child === 'string' && child.length > 0 ? child : undefined
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Open the restored session once the Client catalog knows it. The Host
 * creates the child before appending the tool result, but the Client list
 * mutation may arrive afterwards, so refresh and retry briefly.
 */
async function openRestored(ctx: ClientFacade, child: string): Promise<void> {
  const target = child as unknown as SessionId
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      ctx.uiWorkspace.openSession(target)
      return
    } catch {
      try {
        await ctx.sessions.refresh()
      } catch {
        // A failed refresh keeps the retry loop alive; the next attempt retries it.
      }
      await delay(150)
    }
  }
}

export function apply(ctxIn: Context): void {
  const ctx = ctxIn as unknown as ClientFacade
  if (ctx.uiSession === undefined || ctx.uiWorkspace === undefined) return
  ctx.uiSession.provide({
    resolve: (binding) => {
      binding.ctx.effect(() => {
        const stop = binding.eventSource.subscribe(() => {
          const { change } = binding.eventSource.getSnapshot()
          if (change.kind !== 'append') return
          for (const entry of change.entries ?? []) {
            const child = restoredChild(entry.event)
            if (child !== undefined) void openRestored(ctx, child)
          }
        })
        return stop
      }, 'dsh-checkpoint: open the restored session')
      return {}
    },
  })
}
