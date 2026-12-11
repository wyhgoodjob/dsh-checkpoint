/**
 * dsh-checkpoint browser half: the rewind rule under every completed turn.
 *
 * Rendered as a classic-script module factory (`window.__ModuleLoader__.load`)
 * because the Web boot graph loads client bundles as plain `<script>` elements;
 * a bare ESM bundle never registers.
 *
 * Two contributions:
 *   - `conversation.chat.turnTail` — a dashed rule with a gray scissors that
 *     appears on hover at the end of each completed turn. Clicking it asks the
 *     Host to rewind to the user message of that turn (file snapshot restore +
 *     conversation fork), then opens the child session.
 *   - `conversation.input.overlay` — a headless entry that drops the rewound
 *     prompt text back into the newly opened session's composer, so the user can
 *     edit and send again.
 *
 * The Host route is `/api/dsh-checkpoint` (registered by the Host half through
 * `ctx.connection.fetch`). Until the Host half is mounted the rule stays inert
 * and reports the failure in its tooltip.
 */

window.__ModuleLoader__.load({
  id: 'dsh-checkpoint',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ROUTE = '/api/dsh-checkpoint'
    const CSS_ATTR = 'data-plugin-css="dsh-checkpoint"'

    /** Child session id -> prompt text to refill once that session's composer mounts. */
    const pendingDrafts = new Map()

    /**
     * One-time ordering hint. DSH switches the sidebar to "Manual" order after a
     * drag, and that browser-local list appends every session it has never seen,
     * so a rewound conversation can land at the bottom. The plugin can only set
     * the workspace account order; this tells the user about the switch once.
     */
    const ORDER_HINT_KEY = 'dsh-checkpoint:order-hint-dismissed'
    let orderHintFor

    function orderHintWanted() {
      try {
        return typeof localStorage === 'undefined' || localStorage.getItem(ORDER_HINT_KEY) !== '1'
      } catch {
        return false
      }
    }

    function queueOrderHint(childId) {
      if (!orderHintWanted()) return
      orderHintFor = childId
    }

    function dismissOrderHint() {
      orderHintFor = undefined
      try {
        localStorage.setItem(ORDER_HINT_KEY, '1')
      } catch {
        // private mode: the hint simply comes back next session
      }
    }

    const CSS = `
.dshcp-rule{display:flex;align-items:center;gap:8px;height:20px;margin:2px 0 10px;cursor:pointer;color:var(--dsw-alias-label-secondary,currentColor)}
.dshcp-rule[data-busy="true"]{cursor:progress}
.dshcp-line{flex:1;border-top:1px dashed currentColor;opacity:.18;transition:opacity .12s ease}
.dshcp-rule:hover .dshcp-line,.dshcp-rule:focus-visible .dshcp-line{opacity:.55}
.dshcp-mark{display:flex;align-items:center;gap:5px;opacity:0;transition:opacity .12s ease}
.dshcp-rule:hover .dshcp-mark,.dshcp-rule:focus-visible .dshcp-mark{opacity:1}
.dshcp-label{font:var(--dsw-font-xxs-12,11px/1.4 system-ui);white-space:nowrap}
.dshcp-error{font:var(--dsw-font-xxs-12,11px/1.4 system-ui);color:var(--dsw-alias-label-danger,inherit);white-space:nowrap;max-width:40ch;overflow:hidden;text-overflow:ellipsis}
.dshcp-rule:focus-visible{outline:2px solid currentColor;outline-offset:2px;border-radius:4px}
.dshcp-hint{display:flex;align-items:center;gap:8px;margin:6px 2px;padding:6px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.10));color:var(--dsw-alias-label-secondary,inherit);font:var(--dsw-font-xxs-12,11px/1.5 system-ui)}
.dshcp-hint-text{flex:1;min-width:0}
.dshcp-hint-close{appearance:none;background:none;border:none;padding:0 2px;cursor:pointer;color:inherit;font-size:14px;line-height:1}
`

    function ensureCss() {
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[${CSS_ATTR}]`) !== null) return
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin-css', 'dsh-checkpoint')
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    function ScissorsIcon() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round',
        'aria-hidden': 'true',
      },
      h('circle', { cx: 5.5, cy: 6.5, r: 2.4 }),
      h('circle', { cx: 5.5, cy: 17.5, r: 2.4 }),
      h('path', { d: 'M7.6 8.2 20 18.5M7.6 15.8 20 5.5' }))
    }

    const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

    async function rpc(endpoint, payload, timeout = 30000) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeout)
      try {
        const response = await fetch(ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint, ...payload }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`rewind failed (HTTP ${response.status})`)
        const data = await response.json()
        if (!data || data.ok !== true) {
          throw new Error(data && data.error && data.error.message ? data.error.message : 'rewind failed')
        }
        return data.value
      } finally {
        clearTimeout(timer)
      }
    }

    function apply(ctx) {
      ensureCss()
      const { sessions, uiWorkspace, slots } = ctx
      if (sessions === undefined || uiWorkspace === undefined || slots === undefined) return

      /**
       * Hide the rewound conversation once its fork is open. Archiving is a
       * visibility change: the log stays, and the session can be restored from
       * the sidebar's archived filter. A session that is still running refuses
       * the archive, which is the outcome we want — never stop work silently.
       */
      async function archiveSource(parentId) {
        try {
          await uiWorkspace.archiveSession(parentId)
        } catch (failure) {
          console.warn('dsh-checkpoint: the source conversation was not archived', failure)
        }
      }

      /** Open a just-forked child, waiting out the client catalog lag. */
      async function openChild(childId) {
        for (let attempt = 0; attempt < 12; attempt++) {
          try {
            uiWorkspace.openSession(childId)
            return true
          } catch {
            try {
              await sessions.refresh()
            } catch {
              // keep retrying; the next attempt refreshes again
            }
            await delay(150)
          }
        }
        return false
      }

      function RewindRule(props) {
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState(null)
        const turn = props.turn
        const turnNumber = turn !== undefined && turn !== null && typeof turn.turn === 'number'
          ? turn.turn
          : undefined
        if (turnNumber === undefined || props.sessionId === undefined) return null

        const run = async () => {
          if (busy) return
          setBusy(true)
          setError(null)
          const parentId = props.sessionId
          try {
            const value = await rpc('rewind', { sessionId: parentId, turn: turnNumber })
            if (value && typeof value.childSessionId === 'string') {
              if (typeof value.promptText === 'string' && value.promptText.length > 0) {
                pendingDrafts.set(value.childSessionId, value.promptText)
              }
              queueOrderHint(value.childSessionId)
              const opened = await openChild(value.childSessionId)
              if (!opened) {
                setError('restored, but the new conversation could not be opened')
              } else if (value.archiveParent === true) {
                await archiveSource(parentId)
              }
            } else {
              setError('the conversation fork was refused')
            }
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure))
          } finally {
            setBusy(false)
          }
        }

        return h('div', {
          className: 'dshcp-rule',
          'data-busy': busy ? 'true' : 'false',
          role: 'button',
          tabIndex: 0,
          title: error ?? `回到这条消息发出前的状态（第 ${turnNumber} 轮），并把原文放回输入框；新会话在工作区置顶，侧栏「手动排序」下除外`,
          onClick: run,
          onKeyDown: event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              void run()
            }
          },
        },
        h('span', { className: 'dshcp-line' }),
        h('span', { className: 'dshcp-mark' },
          error === null ? null : h('span', { className: 'dshcp-error', title: error }, error),
          h(ScissorsIcon, null),
          h('span', { className: 'dshcp-label' }, busy ? '正在回退…' : '回到这条消息'),
        ),
        h('span', { className: 'dshcp-line' }))
      }

      function DraftFiller(props) {
        const sessionId = props.sessionId
        const inputActions = props.inputActions
        // A freshly opened Session renders its centred "blank" composer until the
        // inherited history arrives; filling the draft during that window shows the
        // same text in two composers. Wait for the real conversation instead.
        const blank = typeof props.useSession === 'function'
          ? props.useSession(snapshot => snapshot.blank === true)
          : false
        const [hintClosed, setHintClosed] = React.useState(false)
        React.useEffect(() => {
          if (blank) return
          if (sessionId === undefined || inputActions === undefined) return
          const text = pendingDrafts.get(sessionId)
          if (text === undefined) return
          pendingDrafts.delete(sessionId)
          try {
            // `setDraft` alone: the composer binds draft persistence itself on
            // mount and persists the current document, so a second explicit
            // persist would write the same draft twice.
            inputActions.setDraft(text)
          } catch (failure) {
            console.error('dsh-checkpoint: could not refill the composer', failure)
          }
        }, [sessionId, inputActions, blank])

        const showHint = !hintClosed
          && sessionId !== undefined
          && sessionId === orderHintFor
        if (!showHint) return null
        return h('div', { className: 'dshcp-hint', role: 'status' },
          h('span', { className: 'dshcp-hint-text' },
            '新会话如果排在侧栏末尾，把「视图选项 → 排序方式」切回「最近更新」；DSH 拖动过会话后会一直停在「手动排序」。'),
          h('button', {
            type: 'button',
            className: 'dshcp-hint-close',
            'aria-label': '关闭提示',
            title: '不再提示',
            onClick: () => {
              setHintClosed(true)
              dismissOrderHint()
            },
          }, '×'))
      }

      // `slots.inject` already owns a nested effect for the declaration lifetime,
      // so the contributions are registered directly (the shipped plugins do the
      // same) instead of being wrapped in another ctx.effect.
      slots.inject('conversation.chat.turnTail', () => slots.register({
        name: 'conversation.chat.turnTail',
        id: 'dsh-checkpoint:rewind',
        order: 1000,
        label: '回到这条消息',
      }, RewindRule))

      slots.inject('conversation.input.overlay', () => slots.register({
        name: 'conversation.input.overlay',
        id: 'dsh-checkpoint:draft',
        order: 1000,
      }, DraftFiller))
    }

    return {
      name: 'dsh-checkpoint',
      inject: ['slots', 'sessions', 'uiWorkspace'],
      apply,
    }
  },
})
