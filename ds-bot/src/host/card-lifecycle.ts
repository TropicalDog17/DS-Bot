import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { validateViewAnswer } from 'deep-view/core'
import { questionReply, viewReply } from './parts.ts'

const collection = { question: 'questions', view: 'views' } as const
const prefix = { question: 'q', view: 'v', approval: 'a', board: 'b', secret: 's' } as const
export const REOPEN_SAVE_ATTEMPTS = 5
type SavedKind = keyof typeof collection
type Kind = keyof typeof prefix
type Outcome = 'answered' | 'dismissed' | 'replied' | 'expired' | 'removed'

export const cardKey = (kind: Kind, id: string) => `${prefix[kind]}:${id}`
const stale = () => Object.assign(new Error('This card is already closed'), { code: 'bot/stale' })
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function install(rt) {
  const { state, ctx } = rt
  const delivering = new Map<string, Promise<void>>()
  const retries = new Set<ReturnType<typeof setTimeout>>()
  let disposed = false
  const rows = kind => state[collection[kind]]
  const describe = (kind: Kind, sessionId, card) => ({
    key: cardKey(kind, card.id), kind, id: card.id, sessionId, card,
    botId: card.botId ?? rt.chatOwners.get(sessionId) ?? rt.groupOwners.get(sessionId)?.botId ?? rt.pastOwners.get(sessionId)?.botId,
    roomId: card.roomId ?? rt.groupOwners.get(sessionId)?.roomId,
    threadId: rt.groupOwners.get(sessionId)?.threadId,
  })
  const emit = (event, entry) => rt.afterSaveEvent(event, entry)
  const openCards = () => [
    ...(['question', 'view'] as const).flatMap(kind => Object.entries<any>(rows(kind) ?? {})
      .map(([sessionId, { answering, ...card }]) => describe(kind, sessionId, card))),
    ...(rt.approvalsView?.() ?? []).map(card => describe('approval', card.sessionId, card)),
    ...Object.entries(state.secretRequests ?? {}).flatMap(([botId, cards]: [string, any]) => cards
      .filter(card => card.status === 'pending').map(card => describe('secret', card.sessionId, { ...card, botId }))),
    ...(rt.boardAsks?.() ?? []).map(card => describe('board', card.sessionId, card)),
  ]
  const open = (kind: SavedKind, sessionId, card) => {
    close(kind, sessionId, 'removed')
    rows(kind)[sessionId] = card
    emit('card.open', describe(kind, sessionId, card))
  }
  const close = (kind: SavedKind, sessionId, outcome: Outcome, picked?, accepted?) => {
    const card = rt.own(rows(kind), sessionId)
    if (card === undefined) return false
    const answering = card.answering?.message?.id
    if (accepted !== undefined ? answering !== accepted.message.id : answering !== undefined && outcome !== 'removed') return false
    delete rows(kind)[sessionId]
    if (outcome !== 'answered' && typeof card.callId === 'string') {
      const target = card.callSessionId ?? sessionId
      state.closedCards[target] = { ...rt.own(state.closedCards, target), [card.callId]: outcome }
    }
    emit('card.closed', { ...describe(kind, sessionId, card), outcome, picked })
    return true
  }
  const closeSession = (sessionId, outcome: Outcome) => {
    const question = close('question', sessionId, outcome)
    const view = close('view', sessionId, outcome)
    return question || view
  }
  const closeRoom = (roomId, threadId, outcome: Outcome) => {
    let changed = false
    for (const [sessionId, owner] of rt.groupOwners) {
      if (owner.roomId === roomId && owner.threadId === threadId) changed = closeSession(sessionId, outcome) || changed
    }
    return changed
  }
  const move = (from, to) => {
    for (const kind of ['question', 'view'] as const) {
      const card = rt.own(rows(kind), from)
      if (card === undefined) continue
      if (card.callId && !card.callSessionId) card.callSessionId = from
      rows(kind)[to] = card
      delete rows(kind)[from]
      emit('card.moved', { ...describe(kind, to, card), from })
    }
  }
  const read = (kind: SavedKind, sessionRef, id?) => {
    const current = rt.dispatch.resolveOwnThread(sessionRef) ?? sessionRef
    const sessionId = rt.own(rows(kind), sessionRef)?.id === id ? sessionRef : current
    const card = rt.own(rows(kind), sessionId)
    if (card === undefined || (id !== undefined && card.id !== id) || card.answering !== undefined) throw stale()
    return { sessionId, card }
  }

  async function seen(agent, sessionId, messageId, answerId) {
    const known = message => message?.id === messageId
    if (agent.inbox?.nextStep?.some(known) || agent.inbox?.nextTurn?.some(known)) return true
    for await (const event of rt.eventsBackwards(sessionId, AbortSignal.timeout(5000), Infinity)) {
      if (event.type === 'user/message' && (event.data?.id === messageId || event.data?.source?.cardAnswerId === answerId)) return true
    }
    return false
  }

  const currentPart = from => rt.dispatch.resolveOwnThread(from) ?? from
  const heldPart = (kind: SavedKind, from, card) => {
    const current = currentPart(from)
    return rt.own(rows(kind), current)?.id === card.id ? current : from
  }

  function retry(work: () => Promise<void>, delay = 250, left = Infinity, stopWhenReadOnly = false) {
    if (disposed || left <= 0) return
    const timer = setTimeout(() => {
      retries.delete(timer)
      if (rt.readOnly() !== undefined) {
        if (!stopWhenReadOnly) retry(work, Math.min(delay * 2, 30_000), left, stopWhenReadOnly)
        return
      }
      void work().catch(error => {
        rt.warn('ds-bot: card answer retry failed: %s', error)
        retry(work, Math.min(delay * 2, 30_000), left - 1, stopWhenReadOnly)
      })
    }, delay)
    timer.unref?.()
    retries.add(timer)
  }

  async function reopen(kind: SavedKind, from, card, accepted) {
    const held = heldPart(kind, from, card)
    const heldCard = rt.own(rows(kind), held)
    if (heldCard?.answering?.message?.id !== accepted.message.id) return
    delete heldCard.answering
    emit('card.open', describe(kind, held, heldCard))
    const save = () => rt.save({ required: true })
    try { await save() } catch (error) {
      rt.warn('ds-bot: restored card could not be saved: %s', error)
      retry(save, 250, REOPEN_SAVE_ATTEMPTS, true)
    }
  }

  function deliver(kind: SavedKind, from, card, recovering = false): Promise<void> {
    const accepted = card.answering
    const { message, picked } = accepted
    const acceptedId = message.id
    const current = delivering.get(message.id)
    if (current !== undefined) return current
    let session
    let flushed = false
    let closed = false
    const stillAccepted = () => rt.own(rows(kind), heldPart(kind, from, card))?.answering?.message?.id === acceptedId
    const attempt = async () => {
      if (session === undefined) {
        if (!stillAccepted()) return
        const sessionId = currentPart(from)
        await rt.ensureCapabilities(sessionId)
        const agent = await rt.resolveAgent(sessionId)
        const delivered = recovering && await seen(agent, sessionId, message.id, message.source.cardAnswerId)
        if (!stillAccepted()) return
        if (!delivered) agent.followup(message)
        session = agent.session
      }
      if (!flushed) {
        await ctx.sessions.flush(session)
        flushed = true
        closed = close(kind, heldPart(kind, from, card), 'answered', picked, accepted)
      }
      if (closed) await rt.save({ required: true })
    }
    const run = attempt().catch(async error => {
      if (session !== undefined) {
        retry(attempt)
        return
      }
      if (recovering) {
        retry(attempt)
        throw error
      }
      await reopen(kind, from, card, accepted)
      throw error
    }).finally(() => delivering.delete(message.id))
    delivering.set(message.id, run)
    return run
  }

  async function answerCard({ kind, sessionId: sessionRef, id, answer, requestId, origin }) {
    if (kind === 'approval') {
      const card = rt.approvalsView().find(entry => entry.id === id)
      rt.answerApproval(id, answer)
      if (origin !== undefined) rt.recordSurfaceUse(card?.roomId ?? card?.botId, origin)
      return true
    }
    if (kind === 'board') {
      const result = await rt.answerBoardAsk?.({ id, answer, requestId, origin })
      if (result === undefined || result.code === 'bot/stale') throw stale()
      if (result.error !== undefined) throw invalid(result.error)
      return true
    }
    const { sessionId, card } = read(kind, sessionRef, id)
    if (kind === 'view') {
      if (answer === null || typeof answer !== 'object') throw invalid('Nothing to send')
      const checked = validateViewAnswer(card.view, answer.action, answer.values)
      if (checked.error !== undefined) throw invalid(checked.error)
    }
    const reply = kind === 'question' ? questionReply(card, answer) : viewReply(card, answer.action, answer.values)
    if (reply === undefined) throw invalid('Nothing to send')
    const message = createUserMessage({ content: [{ type: 'text', text: reply.text }], source: {
      ...reply.source, cardAnswerId: cardKey(kind, card.id), ...(origin === undefined ? {} : { surfaceOrigin: origin }), ...(requestId === undefined ? {} : { rpcId: requestId }),
    } })
    const picked = kind === 'question' ? (answer?.selected?.join(', ') || answer?.custom || reply.text) : answer.action
    const accepted = { message, picked, origin }
    card.answering = accepted
    try { await rt.save({ required: true }) } catch (error) {
      await reopen(kind, sessionId, card, accepted)
      throw error
    }
    await deliver(kind, sessionId, card)
    return true
  }

  async function dismissCard({ kind, sessionId: sessionRef, id }) {
    const { sessionId } = read(kind, sessionRef, id)
    close(kind, sessionId, 'dismissed')
    await rt.save({ required: true })
    return true
  }

  const recover = async () => {
    await rt.load()
    if (rt.readOnly() !== undefined) return
    for (const kind of ['question', 'view'] as const) {
      for (const [sessionId, card] of Object.entries(rows(kind)) as [string, any][]) {
        if (card.answering?.message?.id === undefined) continue
        await deliver(kind, sessionId, card, true).catch(error => rt.warn('ds-bot: card answer recovery failed: %s', error))
      }
    }
  }

  Object.assign(rt, {
    openCard: open, closeCardsForSession: closeSession, closeCardsForRoom: closeRoom, moveCards: move, openCards,
    answerCard, dismissCard, recoverCardAnswers: recover,
    questionCard: id => openCards().find(entry => entry.kind === 'question' && entry.id === id),
    historicalCards: () => state.closedCards,
    secretRequestCards: () => state.secretRequests ?? {},
    promptCards: kind => Object.fromEntries(openCards().filter(entry => entry.kind === kind).map(entry => [entry.sessionId,
      entry.roomId === undefined ? entry.card : { ...entry.card, botId: entry.botId, roomId: entry.roomId, threadId: entry.threadId, sessionId: entry.sessionId },
    ])),
    cardEvent: (event, kind: Kind, sessionId, card, fields = {}) => emit(event, { ...describe(kind, sessionId, card), ...fields }),
  })
  ctx.effect(() => {
    void recover().catch(error => rt.warn('ds-bot: card recovery failed: %s', error))
    return () => {
      disposed = true
      for (const timer of retries) clearTimeout(timer)
      retries.clear()
    }
  }, 'ds-bot: recover card answers')
}
