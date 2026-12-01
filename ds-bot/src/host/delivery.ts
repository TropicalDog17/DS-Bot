import { HANDOFF_ACK } from './constants.ts'
import type { Surface } from './send-policy.ts'

export function pushSurfaces(kind: string, preference: string | undefined, last: Surface | undefined): Surface[] {
  const preferred = preference === 'phone' ? 'phone' : preference === 'telegram' ? 'im' : last ?? 'phone'
  if (kind === 'question' || kind === 'approval' || kind === 'board' || kind === 'secret') {
    return preferred === 'im' ? ['im', 'phone'] : ['phone']
  }
  return [preferred]
}

export function surfaceOf(requestId): Surface {
  if (typeof requestId === 'string') {
    if (requestId.startsWith('im:')) return 'im'
    if (requestId.startsWith('phone:')) return 'phone'
  }
  return 'web'
}

export function install(rt) {
  const { state, ctx } = rt
  const active = new Map()
  const completed = new Map()
  const visible = new Map()

  const place = (sessionId) => {
    const room = rt.roomOf(sessionId)
    const member = rt.groupOwners.get(sessionId)
    const botId = rt.chatOwners.get(sessionId) ?? member?.botId
    const roomId = room?.id ?? member?.roomId
    const cardId = rt.cardOfSession?.(sessionId)
    return {
      sessionId, botId, roomId, cardId, threadId: member?.threadId,
      conversation: cardId !== undefined ? botId : roomId ?? botId,
    }
  }
  const routes = (kind, owner, sessionId?) => pushSurfaces(kind, state.prefs?.pushSurface,
    rt.hasReplyOrigin?.(sessionId) === true ? 'im' : state.surfaceUse?.[owner])
  const recordUse = (owner, origin: Surface) => {
    if (owner === undefined || state.surfaceUse?.[owner] === origin) return
    ;(state.surfaceUse ??= {})[owner] = origin
    queueMicrotask(() => { void rt.save().catch(() => {}) })
  }

  const publish = (event, data) => rt.publishFeed(event, { revision: state.revision, ...data })
  rt.pushSurfaces = (kind, entry) => routes(kind, entry.roomId ?? entry.botId, entry.sessionId)
  rt.recordSurfaceUse = recordUse
  rt.deliveryPlace = place
  rt.roomDelivery = (room, line, root) => {
    const type = line.threadId !== undefined ? 'thread.line' : 'room.line'
    rt.afterSaveEvent(type, {
      ...place(room.sessionId ?? room.id), roomId: room.id, botId: line.botId, threadId: line.threadId,
      rootSeq: line.threadId, line, root, push: routes('reply', room.id, room.sessionId ?? room.id),
    })
    void rt.save().catch(() => {})
  }

  rt.roomTurnState = (room, threadId, status) => publish('turn.state', { roomId: room.id, sessionId: room.sessionId ?? room.id, threadId, status })

  const sendState = (sessionId, status) => {
    const target = place(sessionId)
    if (target.conversation !== undefined) publish('turn.state', { ...target, status, push: routes('reply', target.conversation, sessionId) })
  }
  rt.deliveryActive = () => [...active.keys()].map(place)
  ctx.on('session/event', (session, event) => {
    const { id } = session
    const target = place(id)
    if (target.conversation === undefined) return
    const content = event.data?.message?.content
    switch (event.type) {
      case 'turn/start':
        active.set(id, true)
        completed.delete(id)
        visible.delete(id)
        sendState(id, 'running')
        break
      case 'user/message': {
        const source = event.data?.source
        if (source?.kind === 'user' || typeof source?.rpcId === 'string') {
          recordUse(target.conversation, surfaceOf(source.rpcId))
          if (active.has(id) || target.roomId !== undefined) sendState(id, active.has(id) ? 'running' : 'idle')
        }
        break
      }
      case 'assistant/message': {
        if (target.roomId !== undefined || (state.exchangeTurns[id] ?? []).includes(event.data?.turn)) break
        const text = (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
        const called = (content ?? []).some(block => block.type === 'tool-call')
        if (text.trim() === '' || text === HANDOFF_ACK) break
        const push = routes('reply', target.conversation, id)
        if (!called) {
          completed.set(id, { text, push })
          publish('step', { ...target, text, push: push.includes('im') ? ['im'] : [] })
          visible.set(id, push.includes('im'))
        }
        break
      }
      case 'deliverables/presented': {
        const files = (event.data?.files ?? []).filter(file => typeof file?.path === 'string')
        if (files.length > 0 && target.roomId === undefined) publish('step', { ...target, files, push: routes('reply', target.conversation, id) })
        break
      }
      case 'tool/result': {
        if (target.roomId !== undefined) break
        const items = rt.displayItems(id, [event]).filter(item => item.kind === 'view')
        if (items.length > 0) publish('step', { ...target, items, push: routes('reply', target.conversation, id) })
        break
      }
      case 'turn/end': {
        const answer = completed.get(id)
        if (answer !== undefined && (event.data?.reason === undefined || event.data.reason.kind === 'completed')) {
          const push = answer.push.filter(surface => surface !== 'im' || visible.get(id) !== true)
          publish('reply', { ...target, text: answer.text, push })
        }
        completed.delete(id)
        visible.delete(id)
        active.delete(id)
        sendState(id, 'idle')
        break
      }
    }
  })

  rt.feedTap((event, entry) => {
    if (event !== 'card.open' || entry.sessionId === undefined) return
    sendState(entry.sessionId, 'waiting')
  })
}
