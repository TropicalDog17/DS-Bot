export function ownerOfSession(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const candidates = []
  const chat = rt.chatOwners.get(sessionId)
  if (chat !== undefined) candidates.push({ botId: chat })
  const group = rt.groupOwners.get(sessionId)
  if (group !== undefined) candidates.push(group)
  const past = rt.pastOwners.get(sessionId)
  if (past?.botId !== undefined) candidates.push(past)
  if (rt.roomOwners.has(sessionId) || past && past.botId === undefined) return undefined
  const first = candidates[0]
  if (!first || !rt.botOf(first.botId)) return undefined
  if (candidates.some(owner => owner.botId !== first.botId || owner.roomId !== first.roomId)) return undefined
  const card = rt.cardThreads?.ofSession(sessionId)
  const cardId = card?.botId === first.botId ? card.cardId : undefined
  const roomId = first.roomId ?? (cardId === undefined ? undefined : rt.cardThreads.roomOfSession(sessionId))
  return Object.freeze({ botId: first.botId, ...(roomId === undefined ? {} : { roomId }), ...(cardId === undefined ? {} : { cardId }) })
}

export function install(rt) {
  const isClosedCardSession = (sessionId) => {
    const past = rt.pastOwners.get(sessionId)
    const bot = past?.botId === undefined ? undefined : rt.botOf(past.botId)
    if (bot === undefined) return false
    if ((bot.openParts ?? []).some(part => part?.card !== undefined && (part.segments ?? []).some(s => s.sessionId === sessionId))) return true
    return (bot.closedCards ?? []).some(closed => closed?.sessionId === sessionId || (closed?.segments ?? []).some(s => s.sessionId === sessionId))
  }
  const service = Object.freeze({
    ownerOfSession: sessionId => ownerOfSession(rt, sessionId),
    subscribe: listener => rt.onSessionIdentityChange(listener),
    readOnly: () => rt.readOnly?.() !== undefined,
    isCardSession: sessionId => ownerOfSession(rt, sessionId)?.cardId !== undefined || isClosedCardSession(sessionId),
  })
  rt.ownerOfSession = service.ownerOfSession
  if (typeof rt.ctx.provide !== 'function') return
  rt.ctx.provide('botSessionIdentity', service)
}
