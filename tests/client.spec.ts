/**
 * Client-half unit test: the browser artifact must be a classic-script
 * `__ModuleLoader__` registration (a bare ESM bundle never registers), it must
 * contribute the rewind rule, the sidebar marker, and the composer refill, and
 * the rule must ask before touching files.
 *
 * Runs in Node with a fake Context plus a fake `react`, so it stays harness
 * free and needs no DOM. `withHooks` feeds the component's `useState` cells so a
 * later stage (the choice row, a dismissed hint) can be rendered directly.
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
/** Values handed to the next rendered component's `useState` calls, in order. */
let hookQueue: unknown[] = []

beforeEach(async () => {
  vi.resetModules()
  registration = undefined
  hookQueue = []
  ;(globalThis as unknown as { window: unknown }).window = {
    __ModuleLoader__: {
      load: (next: Registration) => { registration = next },
    },
  }
  await import('../src/client.js')
})

/** Minimal React stand-in: element trees, queued hook state, eager effects. */
function fakeReact() {
  let index = 0
  return {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    }),
    useState: (initial: unknown) => {
      const value = index < hookQueue.length ? hookQueue[index] : initial
      index += 1
      return [value, () => {}]
    },
    useEffect: (callback: () => void) => { callback() },
  }
}

function withHooks<T>(values: unknown[], render: () => T): T {
  hookQueue = values
  try {
    return render()
  } finally {
    hookQueue = []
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
  const registrations: { name: string; options: Record<string, unknown>; component?: unknown }[] = []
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
        registrations.push({ name: String(options.name), options, component })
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

function componentFor(
  registrations: { name: string; options: Record<string, unknown>; component?: unknown }[],
  name: string,
): (props: unknown) => unknown {
  const found = registrations.find(entry => entry.name === name)
  if (found === undefined) throw new Error(`no registration for ${name}`)
  return found.component as (props: unknown) => unknown
}

/** The rule rendered in a later stage: [stage, isGitRepo, error]. */
function ruleAt(
  registrations: { name: string; options: Record<string, unknown>; component?: unknown }[],
  stage: string,
  isGitRepo: boolean | null,
  props: Record<string, unknown> = { turn: { turn: 2 }, seq: 11, sessionId: 's-1' },
): FakeElement {
  const Rule = componentFor(registrations, 'conversation.chat.turnTail')
  return withHooks([stage, isGitRepo, null], () => element(Rule(props)))
}

/** Buttons of the choice row, which is the wrapper's second child. */
function choiceButtons(tree: FakeElement): FakeElement[] {
  const choice = element(tree.children[1])
  return choice.children
    .filter(child => child !== null && child !== undefined && element(child).type === 'button')
    .map(element)
}

function buttonLabelled(tree: FakeElement, label: string): FakeElement {
  const button = choiceButtons(tree).find(candidate => candidate.children[0] === label)
  if (button === undefined) throw new Error(`no button labelled ${label}`)
  return button
}

function overlayFor(
  registrations: { name: string; options: Record<string, unknown>; component?: unknown }[],
  sessionId: string,
  inputActions: unknown,
): FakeElement | null {
  const Fill = componentFor(registrations, 'conversation.input.overlay')
  const rendered = withHooks([false, false], () => Fill({ sessionId, inputActions }))
  return rendered === null ? null : element(rendered)
}

function stackLines(stack: FakeElement): string[] {
  return stack.children.map(child => String(element(element(child).children[0]).children[0]))
}

const REWIND_VALUE = {
  childSessionId: 'child-9',
  promptText: 'do the thing',
  restored: ['a.txt', 'b.txt'],
  undoPoint: -3,
  turn: 2,
  sourceTitle: 'Fix login',
  filesRestored: true,
  archiveParent: true,
}

function mockFetch(value: unknown = REWIND_VALUE) {
  return vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { endpoint: string }
    return {
      ok: true,
      json: async () => (body.endpoint === 'status'
        ? { ok: true, value: { isGitRepo: true } }
        : { ok: true, value }),
    }
  })
}

describe('checkpoint client half', () => {
  it('registers a classic-script module factory named after the package', () => {
    expect(registration).toBeDefined()
    expect(registration!.id).toBe('dsh-checkpoint')
    const { moduleExports } = setup()
    expect(moduleExports.name).toBe('dsh-checkpoint')
    expect(moduleExports.inject).toEqual(['slots', 'sessions', 'uiWorkspace'])
  })

  it('contributes the rule, the sidebar marker, and the composer refill', () => {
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
    expect(rendered.props.className).toBe('dshcp-rule-wrap')
    const row = element(rendered.children[0])
    expect(row.props.className).toBe('dshcp-rule')
    expect(String(row.props.title)).toContain('第 3 轮')
    expect(Rule({ seq: 42, sessionId: 's-1' })).toBeNull()
  })

  it('opens a choice instead of rewinding on the first click', async () => {
    const { registrations } = setup()
    const fetchMock = mockFetch()
    vi.stubGlobal('fetch', fetchMock)
    const tree = ruleAt(registrations, 'idle', null)
    await (element(tree.children[0]).props.onClick as () => Promise<void>)()

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    expect(body).toEqual({ endpoint: 'status', sessionId: 's-1' })
    vi.unstubAllGlobals()
  })

  it('rewinds conversation-only when the user asks for that', async () => {
    const { registrations, openSession, archiveSession } = setup()
    const fetchMock = mockFetch()
    vi.stubGlobal('fetch', fetchMock)
    const tree = ruleAt(registrations, 'choosing', true)
    expect(choiceButtons(tree).map(button => button.children[0])).toEqual([
      '只回退对话',
      '同时还原文件',
      '取消',
    ])

    await (buttonLabelled(tree, '只回退对话').props.onClick as () => void)()
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('child-9'))

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    expect(body).toEqual({ endpoint: 'rewind', sessionId: 's-1', turn: 2, restoreFiles: false })
    // Archive still follows the navigation; the file layer is the only opt-out.
    expect(archiveSession).toHaveBeenCalledWith('s-1')
    expect(openSession.mock.invocationCallOrder[0]).toBeLessThan(archiveSession.mock.invocationCallOrder[0]!)
    vi.unstubAllGlobals()
  })

  it('rewinds the files too when the user asks for them, then refills the composer', async () => {
    const { registrations, openSession } = setup()
    const fetchMock = mockFetch()
    vi.stubGlobal('fetch', fetchMock)
    const tree = ruleAt(registrations, 'choosing', true)

    await (buttonLabelled(tree, '同时还原文件').props.onClick as () => void)()
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('child-9'))

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    expect(body).toEqual({ endpoint: 'rewind', sessionId: 's-1', turn: 2, restoreFiles: true })

    const setDraft = vi.fn()
    const stack = overlayFor(registrations, 'child-9', { setDraft })
    expect(setDraft).toHaveBeenCalledWith('do the thing')
    const lines = stackLines(stack!)
    expect(lines[0]).toContain('从「Fix login」第 2 轮回退')
    expect(lines[0]).toContain('还原 2 个文件')
    expect(lines[0]).toContain('/checkpoint -3')
    expect(lines[1]).toContain('排序方式')
    vi.unstubAllGlobals()
  })

  it('does not offer the file option outside a git worktree', () => {
    const { registrations } = setup()
    const tree = ruleAt(registrations, 'choosing', false)
    expect(choiceButtons(tree).map(button => button.children[0])).toEqual(['只回退对话', '取消'])
  })

  it('shows the ordering hint once and stays quiet after dismissal', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    })
    const { registrations, openSession } = setup()
    vi.stubGlobal('fetch', mockFetch({ ...REWIND_VALUE, childSessionId: 'child-1', restored: [] }))

    const tree = ruleAt(registrations, 'choosing', true)
    await (buttonLabelled(tree, '只回退对话').props.onClick as () => void)()
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('child-1'))

    const stack = overlayFor(registrations, 'child-1', { setDraft: vi.fn() })!
    const hint = element(stack.children.find(child => element(child).props.className === 'dshcp-hint'
      && String(element(element(child).children[0]).children[0]).includes('排序方式'))!)
    expect(hint).toBeDefined()
    ;(element(hint.children[1]).props.onClick as () => void)()
    expect(store.get('dsh-checkpoint:order-hint-dismissed')).toBe('1')
    vi.unstubAllGlobals()
  })

  it('marks the rewound conversation in the sidebar with its origin', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    })
    const { registrations, openSession } = setup()
    vi.stubGlobal('fetch', mockFetch({ ...REWIND_VALUE, restored: [], turn: 6 }))

    const tree = ruleAt(registrations, 'choosing', true)
    await (buttonLabelled(tree, '只回退对话').props.onClick as () => void)()
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('child-9'))

    const Mark = componentFor(registrations, 'sidebar.session.row.leading')
    const marker = element(Mark({ sessionId: 'child-9' }))
    expect(marker.props.className).toBe('dshcp-rewind-mark')
    expect(String(marker.props.title)).toContain('回退自「Fix login」第 6 轮')
    expect(Mark({ sessionId: 'another-session' })).toBeNull()
    vi.unstubAllGlobals()
  })

  it('waits for the restored conversation to load before refilling', async () => {
    const { registrations, openSession } = setup()
    vi.stubGlobal('fetch', mockFetch({ ...REWIND_VALUE, restored: [] }))
    const tree = ruleAt(registrations, 'choosing', true)
    await (buttonLabelled(tree, '只回退对话').props.onClick as () => void)()
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('child-9'))

    const setDraft = vi.fn()
    const Fill = componentFor(registrations, 'conversation.input.overlay')
    // A freshly opened Session is blank until its inherited history arrives.
    withHooks([false, false], () => Fill({
      sessionId: 'child-9',
      inputActions: { setDraft },
      useSession: () => true,
    }))
    expect(setDraft).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('leaves a session without a pending rewind alone', () => {
    const { registrations } = setup()
    expect(overlayFor(registrations, 'unrelated', { setDraft: vi.fn() })).toBeNull()
  })
})
