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

    /**
     * Restore receipt: a rewind rewrites every tracked file in the worktree, and
     * nothing else in the UI says so. Carried into the new conversation's
     * composer, where the user can also read the undo id.
     */
    let restoreNoticeFor
    let restoreNoticeText

    /**
     * One rewind at a time. Two overlapping navigation requests leave two
     * conversation views painted until a reload, so a second click is ignored
     * while the first is opening, and the view is given a moment to settle.
     */
    let rewindInFlight = false

    /**
     * Durable (per-browser) memory of the rewinds, so the sidebar can mark a
     * conversation as "rewound from …" even after a reload. Capped because it is
     * only a hint: the host index and lineage files stay the source of truth.
     */
    const REWINDS_KEY = 'dsh-checkpoint:rewinds'
    const REWINDS_MAX = 30

    function readRewinds() {
      try {
        if (typeof localStorage === 'undefined') return {}
        const parsed = JSON.parse(localStorage.getItem(REWINDS_KEY) ?? '{}')
        return parsed !== null && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    function rememberRewind(entry) {
      try {
        if (typeof localStorage === 'undefined') return
        const all = readRewinds()
        all[entry.id] = entry
        const ids = Object.keys(all).sort((a, b) => (all[b].at ?? 0) - (all[a].at ?? 0)).slice(0, REWINDS_MAX)
        const trimmed = {}
        for (const id of ids) trimmed[id] = all[id]
        localStorage.setItem(REWINDS_KEY, JSON.stringify(trimmed))
      } catch {
        // private mode: the receipt still renders for this session
      }
    }

    function rewindOf(sessionId) {
      const all = readRewinds()
      return all[sessionId]
    }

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
.dshcp-choice{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:-4px 0 10px;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.08));color:var(--dsw-alias-label-secondary,inherit);font:var(--dsw-font-xxs-12,11px/1.5 system-ui)}
.dshcp-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2,currentColor);background:transparent;color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit}
.dshcp-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}
.dshcp-btn[disabled]{opacity:.5;cursor:default}
.dshcp-rule:focus-visible{outline:2px solid currentColor;outline-offset:2px;border-radius:4px}
.dshcp-hint{display:flex;align-items:center;gap:8px;margin:6px 2px;padding:6px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.10));color:var(--dsw-alias-label-secondary,inherit);font:var(--dsw-font-xxs-12,11px/1.5 system-ui)}
.dshcp-hint-text{flex:1;min-width:0}
.dshcp-hint-close{appearance:none;background:none;border:none;padding:0 2px;cursor:pointer;color:inherit;font-size:14px;line-height:1}
.dshcp-rewind-mark{font-size:11px;line-height:1;opacity:.8;color:var(--dsw-alias-label-secondary,currentColor)}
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
        const [stage, setStage] = React.useState('idle')
        const [isGitRepo, setIsGitRepo] = React.useState(null)
        const [error, setError] = React.useState(null)
        const turn = props.turn
        const turnNumber = turn !== undefined && turn !== null && typeof turn.turn === 'number'
          ? turn.turn
          : undefined
        if (turnNumber === undefined || props.sessionId === undefined) return null

        const openChoice = async () => {
          if (stage === 'busy') return
          if (stage === 'choosing') {
            setStage('idle')
            return
          }
          setStage('choosing')
          setError(null)
          setIsGitRepo(null)
          try {
            const value = await rpc('status', { sessionId: props.sessionId })
            setIsGitRepo(value !== null && value !== undefined && value.isGitRepo === true)
          } catch {
            // Unknown means "offer the choice anyway"; the host no-ops the file
            // layer when the workspace has no snapshot store.
            setIsGitRepo(true)
          }
        }

        const run = async (restoreFiles) => {
          if (stage === 'busy' || rewindInFlight) return
          rewindInFlight = true
          setStage('busy')
          setError(null)
          const parentId = props.sessionId
          let opened = false
          try {
            const value = await rpc('rewind', { sessionId: parentId, turn: turnNumber, restoreFiles })
            if (value && typeof value.childSessionId === 'string') {
              if (typeof value.promptText === 'string' && value.promptText.length > 0) {
                pendingDrafts.set(value.childSessionId, value.promptText)
              }
              queueOrderHint(value.childSessionId)
              const rewoundTurn = typeof value.turn === 'number' ? value.turn : turnNumber
              const from = typeof value.sourceTitle === 'string' && value.sourceTitle.length > 0
                ? `从「${value.sourceTitle}」`
                : ''
              rememberRewind({
                id: value.childSessionId,
                turn: rewoundTurn,
                ...(from === '' ? {} : { from: value.sourceTitle }),
                at: Date.now(),
              })
              const restoredCount = Array.isArray(value.restored) ? value.restored.length : 0
              restoreNoticeFor = value.childSessionId
              restoreNoticeText = [
                `${from}第 ${rewoundTurn} 轮回退`,
                value.filesRestored === false
                  ? '只回退了对话'
                  : restoredCount > 0 ? `还原 ${restoredCount} 个文件` : '没有文件改动',
                typeof value.undoPoint === 'number' ? `撤销：/checkpoint ${value.undoPoint}` : '',
              ].filter(part => part.length > 0).join(' · ')
              opened = await openChild(value.childSessionId)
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
            setStage(opened ? 'idle' : 'choosing')
            // Let the new view finish mounting before another rewind is allowed.
            if (opened) await delay(400)
            rewindInFlight = false
          }
        }

        const choiceChildren = stage === 'busy'
          ? [h('span', { key: 'busy' }, '正在回退…')]
          : isGitRepo === null
            ? [h('span', { key: 'probe' }, '正在检查工作区…')]
            : [
              h('span', { key: 'lead' }, '回退到这一轮之前：'),
              h('button', {
                key: 'chat',
                type: 'button',
                className: 'dshcp-btn',
                onClick: () => { void run(false) },
              }, '只回退对话'),
              isGitRepo === true
                ? h('button', {
                  key: 'files',
                  type: 'button',
                  className: 'dshcp-btn',
                  onClick: () => { void run(true) },
                }, '同时还原文件')
                : null,
              h('button', {
                key: 'cancel',
                type: 'button',
                className: 'dshcp-btn',
                onClick: () => { setStage('idle') },
              }, '取消'),
            ]
        const choice = stage === 'idle'
          ? null
          : h('div', { className: 'dshcp-choice', role: 'group' }, ...choiceChildren)

        return h('div', { className: 'dshcp-rule-wrap' },
          h('div', {
            className: 'dshcp-rule',
            'data-busy': stage === 'busy' ? 'true' : 'false',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': stage === 'idle' ? 'false' : 'true',
            title: error ?? `回到这条消息发出前的状态（第 ${turnNumber} 轮）；点开后可选择是否同时还原文件`,
            onClick: () => { void openChoice() },
            onKeyDown: event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                void openChoice()
              }
            },
          },
          h('span', { className: 'dshcp-line' }),
          h('span', { className: 'dshcp-mark' },
            error === null ? null : h('span', { className: 'dshcp-error', title: error }, error),
            h(ScissorsIcon, null),
            h('span', { className: 'dshcp-label' }, stage === 'busy' ? '正在回退…' : '回到这条消息'),
          ),
          h('span', { className: 'dshcp-line' })),
          choice)
      }

      function RewindMark(props) {
        const sessionId = props.sessionId
        if (sessionId === undefined) return null
        const entry = rewindOf(String(sessionId))
        if (entry === undefined) return null
        const from = typeof entry.from === 'string' && entry.from.length > 0 ? `「${entry.from}」` : ''
        return h('span', {
          className: 'dshcp-rewind-mark',
          title: `回退自${from}第 ${entry.turn} 轮`,
          'aria-label': `回退自${from}第 ${entry.turn} 轮`,
        }, '↩')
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
        const [noticeClosed, setNoticeClosed] = React.useState(false)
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

        const parts = []
        if (!noticeClosed
          && sessionId !== undefined
          && sessionId === restoreNoticeFor
          && typeof restoreNoticeText === 'string') {
          parts.push(h('div', { className: 'dshcp-hint', role: 'status', key: 'restore' },
            h('span', { className: 'dshcp-hint-text' }, restoreNoticeText),
            h('button', {
              type: 'button',
              className: 'dshcp-hint-close',
              'aria-label': '关闭提示',
              onClick: () => {
                setNoticeClosed(true)
                restoreNoticeFor = undefined
                restoreNoticeText = undefined
              },
            }, '×')))
        }
        if (!hintClosed
          && sessionId !== undefined
          && sessionId === orderHintFor) {
          parts.push(h('div', { className: 'dshcp-hint', role: 'status', key: 'order' },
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
            }, '×')))
        }
        if (parts.length === 0) return null
        return h('div', { className: 'dshcp-stack' }, ...parts)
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

      slots.inject('sidebar.session.row.leading', () => slots.register({
        name: 'sidebar.session.row.leading',
        id: 'dsh-checkpoint:rewind-mark',
        order: 100,
      }, RewindMark))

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
