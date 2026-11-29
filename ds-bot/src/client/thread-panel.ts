import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownText } from './dsh-primitives.ts'
import { BotMark } from './mark.ts'
import { ArrowUpIcon, CloseIcon } from './icons.ts'
import { hostText, mdLabels, t } from './i18n.ts'
import { sendsOnEnter } from './enter-key.ts'
import { clockLabel, linkMentions, messageClock, relativeShort } from './text.ts'
import { stackReplies } from '../shared/group-replies.ts'
import { GroupMessage, RelayEvent, Shimmer, workPhrase } from './cells.ts'
import { ViaTag } from './user-message.ts'
import { useEscape } from './overlay-hooks.ts'

export function ThreadBar({ thread, roster, onOpen }) {
  if (!thread || !(thread.count > 0)) return null
  const label = thread.count === 1 ? t('1 reply') : t('{count} replies', { count: thread.count })
  const bots = (thread.botIds ?? []).slice(0, 3).map(id => roster.byId?.[id]).filter(Boolean)
  return h('button', { type: 'button', className: 'bt-thread-bar', onClick: onOpen },
    h('span', { className: 'bt-thread-marks' },
      bots.map(bot => h(BotMark, { key: bot.id, bot, size: 16 })),
      thread.hasUser && bots.length < 3 ? h('span', { className: 'bt-thread-you', 'aria-hidden': true }, t('Y')) : null),
    h('span', { className: 'bt-thread-count' }, label),
    Number.isFinite(thread.lastAt) && thread.lastAt > 0
      ? h('span', { className: 'bt-thread-time', title: clockLabel(thread.lastAt) }, relativeShort(thread.lastAt))
      : null)
}

function ThreadRoot({ root, roster }) {
  if (!root) return null
  const isUser = root.kind === 'user'
  const bot = isUser ? undefined : (roster.byId?.[root.botId] ?? { id: root.botId, name: root.name ?? t('Bot'), color: root.color ?? 'gray' })
  return h('div', { className: 'bt-thread-root' },
    h('div', { className: 'bt-thread-root-head' },
      bot ? h(BotMark, { bot, size: 20 }) : null,
      h('span', { className: 'bt-thread-root-who' }, isUser ? t('You') : bot.name),
      Number.isFinite(root.time) ? h('span', { className: 'bt-thread-time', title: clockLabel(root.time) }, messageClock(root.time)) : null),
    h('div', { className: 'bt-thread-root-body' },
      h(MarkdownText, {
        text: isUser ? root.text : linkMentions(root.text ?? '', roster.bots, bot?.id),
        labels: mdLabels(),
        variant: 'compact',
      })))
}

export function ThreadPanel({ roomId, rootSeq, roster, actions, useUi, useWork }) {
  const [view, setView] = useState(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [mentionQuery, setMentionQuery] = useState(null)
  const scroll = useRef(null)
  const input = useRef(null)
  const follow = useRef(true)
  const room = roster.roomsById?.[roomId]
  const close = useCallback(() => actions.closeOverlay(), [actions])
  useEscape(close)

  const refresh = useCallback(async () => {
    const next = await actions.groupThreadRows?.(roomId, rootSeq)
    if (next && typeof next === 'object') setView(next)
    return next
  }, [actions, roomId, rootSeq])

  const active = view?.active === true
  useEffect(() => {
    let stop = false
    let timer
    const tick = async () => {
      const next = await actions.groupThreadRows?.(roomId, rootSeq)
      if (stop) return
      if (next && typeof next === 'object') setView(next)
      if (next?.active === true) timer = setTimeout(tick, document.hidden ? 5000 : 1000)
    }
    void tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [roomId, rootSeq, roster.revision, active])

  const rows = view?.rows ?? []
  const speaking = view?.speaking ?? []
  const doing = JSON.parse(useWork?.(work => JSON.stringify(speaking.map((id) => {
    const tool = work.bots?.[id]?.tool
    return tool ? [tool, workPhrase(work.bots[id])] : []
  }))) ?? '[]')

  useEffect(() => {
    const node = scroll.current
    if (node && follow.current) node.scrollTop = node.scrollHeight
  }, [roomId, rootSeq, rows.length, speaking.length])

  const members = useMemo(
    () => (room?.members ?? []).map(id => roster.byId?.[id]).filter(Boolean),
    [room, roster.byId],
  )
  const mentionMatches = useMemo(() => {
    if (mentionQuery === null) return []
    const q = mentionQuery.toLowerCase()
    return members.filter(bot => bot.name.toLowerCase().includes(q)).slice(0, 6)
  }, [mentionQuery, members])

  const onInput = (value) => {
    setDraft(value)
    if (error !== '') setError('')
    const match = /(?:^|\s)@([^\s@]*)$/.exec(value)
    setMentionQuery(match ? match[1] : null)
  }

  const pickMention = (bot) => {
    setDraft(current => current.replace(/(^|\s)@[^\s@]*$/, `$1@${bot.name} `))
    setMentionQuery(null)
    input.current?.focus()
  }

  const send = async () => {
    const text = draft.trim()
    if (text === '' || sending || roster.readOnly) return
    setDraft('')
    setMentionQuery(null)
    setError('')
    setSending(true)
    follow.current = true
    try {
      await actions.sendGroupThread(roomId, rootSeq, text)
      await refresh()
    } catch (failure) {
      setDraft(current => (current === '' ? text : current))
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setSending(false)
    }
  }

  const stop = async () => {
    try {
      await actions.stopGroupThread?.(roomId, rootSeq)
      await refresh()
    } catch {}
  }

  const replyCount = rows.filter(row => row.kind === 'user' || row.kind === undefined).length
  const sepLabel = replyCount === 1 ? t('1 reply') : t('{count} replies', { count: replyCount })

  return h('div', { className: 'bt-thread-panel' },
    h('div', { className: 'bt-subhead bt-thread-head' },
      h('span', { className: 'bt-subhead-title' }, t('Thread')),
      room?.name ? h('span', { className: 'bt-thread-room' }, room.name) : null,
      active ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: stop }, t('Stop')) : null,
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close thread'), onClick: close }, h(CloseIcon))),
    h('div', {
      className: 'bt-thread-scroll',
      ref: scroll,
      onScroll: (event) => {
        const node = event.currentTarget
        follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60
      },
    },
      h(ThreadRoot, { root: view?.root, roster }),
      h('div', { className: 'bt-thread-sep' }, h('span', null, sepLabel)),
      h('div', { className: 'bt-group-replies bt-thread-replies' },
        stackReplies(rows).map(({ reply, index, texts, time, duration, claims, changes }) => {
          const bot = roster.byId?.[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
          if (reply.kind === 'user') {
            return h('div', { key: `user-${reply.seq ?? index}`, className: 'bt-urow' },
              h('div', { className: 'bt-ububble', 'data-text-interaction-source': '' }, h(MarkdownText, { text: reply.text, labels: mdLabels(), variant: 'compact' })),
              (reply.via !== undefined || Number.isFinite(time))
                ? h('div', { className: 'bt-utime', title: clockLabel(time) },
                    ...(reply.via !== undefined ? [h(ViaTag, { key: 'via', via: reply.via })] : []),
                    Number.isFinite(time) ? messageClock(time) : null)
                : null)
          }
          if (reply.kind !== undefined) {
            return h(RelayEvent, { key: `${reply.botId ?? reply.kind}-${reply.seq ?? index}`, reply, bot, sessionId: roomId, actions })
          }
          return h(GroupMessage, {
            key: `${reply.botId}-${reply.seq ?? index}`, bot, texts, room, sessionId: roomId, roster, actions,
            msgKey: `thread:${roomId}:${rootSeq}:${reply.seq ?? index}`, useUi, time, duration, claims, changes,
          })
        }),
        speaking.map((id, at) => {
          const bot = roster.byId?.[id]
          if (!bot) return null
          const [tool, phrase] = doing[at] ?? []
          return h('div', { key: `pending-${id}`, className: 'bt-activity' },
            h(BotMark, { bot, size: 22, state: tool ? 'working' : 'thinking' }),
            h(Shimmer, null, phrase ? `${bot.name} · ${phrase}…` : t('{name} is typing…', { name: bot.name })))
        }))),
    roster.readOnly ? null : h('div', { className: 'bt-thread-compose' },
      mentionMatches.length > 0 ? h('div', { className: 'bt-thread-mentions', role: 'listbox' },
        mentionMatches.map(bot => h('button', {
          key: bot.id, type: 'button', className: 'bt-thread-mention-item', onMouseDown: (event) => { event.preventDefault(); pickMention(bot) },
        }, h(BotMark, { bot, size: 18 }), h('span', null, bot.name)))) : null,
      h('div', { className: 'bt-side-form' },
        h('textarea', {
          ref: input, className: 'bt-side-input', rows: 1, value: draft, disabled: sending,
          placeholder: t('Reply in thread'), 'aria-label': t('Reply in thread'),
          onChange: event => onInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Tab' && mentionMatches.length > 0) {
              event.preventDefault()
              pickMention(mentionMatches[0])
              return
            }
            if (event.key !== 'Enter' || !sendsOnEnter(roster?.prefs) || event.shiftKey || event.nativeEvent?.isComposing) return
            event.preventDefault()
            void send()
          },
        }),
        h('button', {
          type: 'button', className: 'bt-side-send', 'aria-label': t('Send message'),
          disabled: sending || draft.trim() === '', onClick: () => { void send() },
        }, h(ArrowUpIcon))),
      error !== '' ? h('p', { className: 'bt-side-fail' }, error) : null))
}
