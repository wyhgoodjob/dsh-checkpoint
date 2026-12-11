/**
 * Client-half unit test: the browser artifact must be a classic-script
 * `__ModuleLoader__` registration (a bare ESM bundle never registers), it must
 * contribute the rewind rule and the draft refill, and clicking the rule must
 * ask the Host route to rewind and then open the returned child session.
 *
 * Runs in Node with a fake Context plus a fake `react`, so it stays harness
 * free and needs no DOM.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Registration {
  id: string
  factory(require: (name: string) => unknown): {
    name: string
    inject: readonly string[]
    apply(ctx: unknown): void
  }
}

let registration: Registration | undefined

beforeEach(async () => {
  vi.resetModules()
  registration = undefined
  ;(globalThis as unknown as { window: unknown }).window = {
    __ModuleLoader__: {
      load: (next: Registration) => { registration = next },
    },
  }
  await import('../src/client.js')
})

/** Minimal React stand-in: element trees plus inert hooks. */
function fakeReact() {
  return {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    }),
    useState: (initial: unknown) => [initial, () => {}],
    useEffect: (callback: () => void) => { callback() },
  }
}

interface FakeElement {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

function element(value: unknown): FakeElement {
  return value as FakeElement
}

function setup() {
  const registrations: { name: string; options: Record<string, unknown> }[] = []
  const injected: string[] = []
  const openSession = vi.fn()
  const refresh = vi.fn(async () => {})
  const archiveSession = vi.fn(async () => {})
  const ctx = {
    slots: {
      inject: (name: string, callback: () => unknown) => {
        injected.push(name)
        callback()
      },
      register: (options: Record<string, unknown>, component: unknown) => {
        registrations.push({ name: String(options.name), options, component: component as never })
        return () => {}
      },
    },
    sessions: { refresh },
    uiWorkspace: { openSession, archiveSession },
    effect: (callback: () => () => void) => callback(),
  }
  const moduleExports = registration!.factory(() => fakeReact())
  moduleExports.apply(ctx)
  return { registrations, injected, openSession, refresh, archiveSession, moduleExports }
}

function componentFor(registrations: { name: string; options: Record<string, unknown>; component?: unknown }[], name: string): (props: unknown) => unknown {
  const found = registrations.find(entry => entry.name === name)
  if (found === undefined) throw new Error(`no registration for ${name}`)
  return found.component as (props: unknown) => unknown
}

describe('checkpoint client half', () => {
  it('registers a classic-script module factory named after the package', () => {
    expect(registration).toBeDefined()
    expect(registration!.id).toBe('dsh-checkpoint')
    const { moduleExports } = setup()
    expect(moduleExports.name).toBe('dsh-checkpoint')
    expect(moduleExports.inject).toEqual(['slots', 'sessions', 'uiWorkspace'])
  })

  it('contributes the rewind rule and the composer refill', () => {
    const { injected, registrations } = setup()
    expect(injected).toEqual([
      'conversation.chat.turnTail',
      'sidebar.session.row.leading',
      'conversation.input.overlay',
    ])
    expect(registrations.map(entry => entry.options.id)).toEqual([
      'dsh-checkpoint:rewind',
      'dsh-checkpoint:rewind-mark',
      'dsh-checkpoint:draft',
    ])
  })

  it('renders one rule per completed turn and stays quiet without a turn', () => {
    const { registrations } = setup()
    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    const rendered = element(Rule({ turn: { turn: 3 }, seq: 42, sessionId: 's-1' }))
    expect(rendered.type).toBe('div')
    expect(rendered.props.className).toBe('dshcp-rule')
    expect(String(rendered.props.title)).toContain('第 3 轮')
    expect(Rule({ seq: 42, sessionId: 's-1' })).toBeNull()
  })

  it('asks the Host to rewind, then opens the returned child session and refills the composer', async () => {
    const { registrations, openSession, archiveSession } = setup()
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        value: {
          childSessionId: 'child-9',
          promptText: 'do the thing',
          restored: ['a.txt', 'b.txt'],
          undoPoint: -3,
          turn: 2,
          sourceTitle: 'Fix login',
          archiveParent: true,
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    const rendered = element(Rule({ turn: { turn: 2 }, seq: 11, sessionId: 's-1' }))
    await (rendered.props.onClick as () => Promise<void>)()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }]
    expect(url).toBe('/api/dsh-checkpoint')
    expect(JSON.parse(init.body)).toEqual({ endpoint: 'rewind', sessionId: 's-1', turn: 2 })
    expect(openSession).toHaveBeenCalledWith('child-9')
    // The rewound conversation is archived so the sidebar keeps one conversation.
    expect(archiveSession).toHaveBeenCalledWith('s-1')
    // Archive happens after the fork is on screen, never before.
    expect(openSession.mock.invocationCallOrder[0]).toBeLessThan(archiveSession.mock.invocationCallOrder[0]!)

    // The refill entry applies the stashed prompt to the session just opened,
    // reports how many files the rewind rewrote (with its undo id), and shows the
    // one-time ordering hint next to the composer.
    const setDraft = vi.fn()
    const Fill = componentFor(registrations, 'conversation.input.overlay')
    const stack = element(Fill({ sessionId: 'child-9', inputActions: { setDraft } }))
    expect(setDraft).toHaveBeenCalledWith('do the thing')
    expect(stack.props.className).toBe('dshcp-stack')
    const lines = stack.children.map(child => String(element(element(child).children[0]).children[0]))
    expect(lines[0]).toContain('从「Fix login」第 2 轮回退')
    expect(lines[0]).toContain('还原 2 个文件')
    expect(lines[0]).toContain('/checkpoint -3')
    expect(lines[1]).toContain('排序方式')
    vi.unstubAllGlobals()
  })

  it('reports a Host refusal instead of navigating', async () => {
    const { registrations, openSession } = setup()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { message: 'this is the first message of the session' } }),
    })))
    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    const rendered = element(Rule({ turn: { turn: 1 }, seq: 3, sessionId: 's-1' }))
    await (rendered.props.onClick as () => Promise<void>)()
    expect(openSession).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('keeps the source conversation when the Host does not ask for an archive', async () => {
    const { registrations, openSession, archiveSession } = setup()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, value: { childSessionId: 'child-9', promptText: 'the prompt' } }),
    })))
    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    const rendered = element(Rule({ turn: { turn: 2 }, seq: 11, sessionId: 's-1' }))
    await (rendered.props.onClick as () => Promise<void>)()
    expect(openSession).toHaveBeenCalledWith('child-9')
    expect(archiveSession).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('survives a refused archive without losing the fork', async () => {
    const { registrations, openSession, archiveSession } = setup()
    archiveSession.mockRejectedValueOnce(new Error('workspace/session-active'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        value: { childSessionId: 'child-9', promptText: 'the prompt', archiveParent: true },
      }),
    })))
    const rule = componentFor(registrations, 'conversation.chat.turnTail')
    const rendered = element(rule({ turn: { turn: 2 }, seq: 11, sessionId: 's-1' }))
    await (rendered.props.onClick as () => Promise<void>)()
    expect(openSession).toHaveBeenCalledWith('child-9')
    expect(archiveSession).toHaveBeenCalledWith('s-1')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    vi.unstubAllGlobals()
  })

  it('waits for the restored conversation to load before refilling', async () => {
    const { registrations } = setup()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, value: { childSessionId: 'child-9', promptText: 'the prompt' } }),
    })))
    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    const rendered = element(Rule({ turn: { turn: 2 }, seq: 11, sessionId: 's-1' }))
    await (rendered.props.onClick as () => Promise<void>)()

    // A freshly opened Session is blank until its inherited history arrives; the
    // centred blank composer and the docked one would otherwise both show the text.
    const setDraft = vi.fn()
    const Fill = componentFor(registrations, 'conversation.input.overlay')
    Fill({ sessionId: 'child-9', inputActions: { setDraft }, useSession: () => true })
    expect(setDraft).not.toHaveBeenCalled()
    Fill({ sessionId: 'child-9', inputActions: { setDraft }, useSession: () => false })
    expect(setDraft).toHaveBeenCalledWith('the prompt')
    vi.unstubAllGlobals()
  })

  it('shows the ordering hint once and stays quiet after dismissal', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    })
    const { registrations } = setup()
    const rewound = (childId: string) => vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        value: { childSessionId: childId, promptText: 'again', archiveParent: false },
      }),
    }))
    vi.stubGlobal('fetch', rewound('child-1'))

    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    const Fill = componentFor(registrations, 'conversation.input.overlay')
    await (element(Rule({ turn: { turn: 2 }, seq: 11, sessionId: 's-1' })).props.onClick as () => Promise<void>)()

    const stack = element(Fill({ sessionId: 'child-1', inputActions: { setDraft: vi.fn() } }))
    // [receipt, hint] — the receipt always accompanies a rewind.
    const hint = element(stack.children[1])
    expect(hint.props.className).toBe('dshcp-hint')
    const close = element(hint.children[1])
    ;(close.props.onClick as () => void)()
    expect(store.get('dsh-checkpoint:order-hint-dismissed')).toBe('1')

    // A later rewind in the same browser no longer queues the ordering hint; the
    // restore receipt still appears, because it describes this rewind.
    vi.stubGlobal('fetch', rewound('child-2'))
    await (element(Rule({ turn: { turn: 2 }, seq: 11, sessionId: 's-1' })).props.onClick as () => Promise<void>)()
    const later = element(Fill({ sessionId: 'child-2', inputActions: { setDraft: vi.fn() } }))
    const laterLines = later.children.map(child => String(element(element(child).children[0]).children[0]))
    expect(laterLines.some(line => line.includes('排序方式'))).toBe(false)
    expect(laterLines.some(line => line.includes('回退'))).toBe(true)
    vi.unstubAllGlobals()
  })

  it('marks the rewound conversation in the sidebar with its origin', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    })
    const { registrations } = setup()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        value: {
          childSessionId: 'child-9',
          promptText: 'again',
          restored: [],
          turn: 6,
          sourceTitle: 'Fix login',
        },
      }),
    })))
    const Rule = componentFor(registrations, 'conversation.chat.turnTail')
    await (element(Rule({ turn: { turn: 6 }, seq: 21, sessionId: 's-1' })).props.onClick as () => Promise<void>)()

    const Mark = componentFor(registrations, 'sidebar.session.row.leading')
    const marker = element(Mark({ sessionId: 'child-9' }))
    expect(marker.props.className).toBe('dshcp-rewind-mark')
    expect(String(marker.props.title)).toContain('回退自「Fix login」第 6 轮')
    expect(Mark({ sessionId: 'another-session' })).toBeNull()
    vi.unstubAllGlobals()
  })

  it('leaves a session without a pending rewind alone', () => {
    const { registrations } = setup()
    const setDraft = vi.fn()
    const Fill = componentFor(registrations, 'conversation.input.overlay')
    expect(Fill({ sessionId: 'unrelated', inputActions: { setDraft } })).toBeNull()
    expect(setDraft).not.toHaveBeenCalled()
  })
})
