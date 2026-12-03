// Waits on herdr panes that outlive a restart. A Bot hands work to an agent in a pane,
// names the states it waits for and ends its turn. The wait is kept in board.json, not
// in a job of DSH (which a restart or a new part of the chat stops), and the board polls
// the pane and wakes the Bot where it asked once the pane gets there.

import { randomUUID } from 'node:crypto'
import { defineTool } from '../host/tool-schema.ts'
import { createBoard, paneTarget } from './cards.ts'
import { isOpen, oneLine } from './card-fields.ts'
import { isPaneId } from './herdr.ts'
import { every as schedule } from './poller.ts'

export const WAIT_STATES = ['idle', 'done', 'blocked']
// What herdr reports for a pane that runs no agent (a bare shell).
const NO_AGENT = 'unknown'
const WAIT_POLL_MS = 15_000
// A pane still idle right after the prompt has not started: it counts only once it was
// seen in another state, or after this long.
export const ARM_MS = 120_000
export const WAIT_MAX_MS = 24 * 60 * 60_000
export const WAITS_PER_BOT = 10
export const WAIT_NOTE_MAX = 500
export const SHOWN_LINES = 40

const states = until => (until.length === 1 ? until[0] : `${until.slice(0, -1).join(', ')} or ${until.at(-1)}`)

export function dropWaits(data, predicate) {
  if (data.waits === undefined) return false
  let dropped = false
  for (const [id, wait] of Object.entries<any>(data.waits)) {
    if (!predicate(wait)) continue
    delete data.waits[id]
    dropped = true
  }
  if (Object.keys(data.waits).length === 0) delete data.waits
  return dropped
}

export function addWait(waits: Record<string, any>, { pane, until, botId, roomId, cardId, note, id, at, armed, noAgentSince, terminal, seq }: any) {
  const wanted = Array.isArray(until) && until.length > 0 ? [...new Set(until)] : WAIT_STATES
  const unknown = wanted.find(state => !WAIT_STATES.includes(state))
  if (unknown !== undefined) return { error: `until is one or more of ${WAIT_STATES.join(', ')}.` }
  const earlier = Object.values(waits).find(wait => wait.botId === botId && wait.pane === pane)
  if (earlier === undefined && Object.values(waits).filter(wait => wait.botId === botId).length >= WAITS_PER_BOT) {
    return { error: `You already wait on ${WAITS_PER_BOT} panes. Stop one first (wait_pane with stop).` }
  }
  if (earlier !== undefined) delete waits[earlier.id]
  const text = oneLine(note, WAIT_NOTE_MAX)
  const wait = {
    id, pane, until: wanted, botId, since: at,
    ...(roomId === undefined ? {} : { roomId }),
    ...(cardId === undefined ? {} : { cardId }),
    ...(text === '' ? {} : { note: text }),
    ...(armed === true ? { armed: true } : {}),
    ...(typeof noAgentSince === 'number' ? { noAgentSince } : {}),
    ...(typeof terminal === 'string' && terminal !== '' ? { terminal } : {}),
    ...(typeof seq === 'number' ? { seq } : {}),
  }
  waits[id] = wait
  return { wait, replaced: earlier !== undefined }
}

// Interactive agents in herdr often settle to `idle` or `done` interchangeably (or leave
// one state before the next poll), so waiting for either settled state matches both.
const SETTLED_STATES = new Set(['idle', 'done'])
const matchesUntil = (until, status) =>
  until.includes(status) || (SETTLED_STATES.has(status) && until.some(state => SETTLED_STATES.has(state)))

// A pane without an agent never gets to done, idle or blocked: the agent ended (or never
// started) and left a shell, so after ARM_MS in that state the Bot is woken as well.
export function check(wait, seen, at): any {
  if (seen?.gone === true) return { kind: 'gone' }
  if (typeof wait.terminal === 'string' && wait.terminal !== '' && typeof seen?.terminal === 'string' && seen.terminal !== '' && seen.terminal !== wait.terminal) {
    return { kind: 'gone' }
  }
  if (at - wait.since >= WAIT_MAX_MS) return { kind: 'expired', ...(seen?.status ? { status: seen.status } : {}) }
  const status = seen?.status
  if (typeof status !== 'string') return undefined
  if (matchesUntil(wait.until, status)) {
    const seqAdvanced = typeof wait.seq === 'number' && typeof seen?.seq === 'number' && seen.seq > wait.seq
    if (wait.armed === true || seqAdvanced || at - wait.since >= ARM_MS) return { kind: 'match', status }
    return wait.noAgentSince !== undefined ? { noAgentSince: null } : undefined
  }
  const bare = status === NO_AGENT
  if (bare && wait.noAgentSince !== undefined && at - wait.noAgentSince >= ARM_MS) return { kind: 'left' }
  const marks = {
    ...(!bare && wait.armed !== true ? { armed: true } : {}),
    ...(bare && wait.noAgentSince === undefined ? { noAgentSince: at } : {}),
    ...(!bare && wait.noAgentSince !== undefined ? { noAgentSince: null } : {}),
  }
  return Object.keys(marks).length > 0 ? marks : undefined
}

function mark(wait, marks) {
  if (marks.armed === true) wait.armed = true
  if (marks.noAgentSince === null) delete wait.noAgentSince
  else if (marks.noAgentSince !== undefined) wait.noAgentSince = marks.noAgentSince
}

export function wakeText(wait, outcome, shown) {
  const head = outcome.kind === 'match'
    ? `herdr pane ${wait.pane} is ${outcome.status}.`
    : outcome.kind === 'gone'
      ? `herdr pane ${wait.pane} is gone (closed, or its agent left).`
      : outcome.kind === 'left'
        ? `herdr pane ${wait.pane} runs no agent any more: it ended without getting to ${states(wait.until)}, or it never started.`
        : `herdr pane ${wait.pane} did not get to ${states(wait.until)} within ${WAIT_MAX_MS / 3_600_000} hours${outcome.status ? `; it is ${outcome.status}` : ''}. The wait ended.`
  const lines = typeof shown === 'string' && shown.trim() !== '' ? shown.replace(/\s+$/, '').split('\n').slice(-SHOWN_LINES).join('\n') : ''
  return [
    head,
    ...(wait.cardId === undefined ? [] : [`It is the work of card ${wait.cardId}.`]),
    ...(wait.note === undefined ? [] : [`Your note when you started waiting: ${wait.note}`]),
    ...(lines === '' ? [] : ['What it shows last:', '```', lines.replaceAll('```', '`​``'), '```']),
    wait.cardId === undefined ? 'Check the result in the pane, then go on with the work.' : 'Check the result in the pane, board update the card\'s progress in one line, then go on with the work.',
  ].join('\n')
}

export const waitingText = wait => `Waiting for herdr pane ${wait.pane} to be ${states(wait.until)}. When it gets there you are woken here with what it shows, also after a restart. End your turn now; do not wait for it with herdr agent wait, --wait or a background job.`

export function createPaneWaits({ store, herdr, notes, now = Date.now, identity, roster, every = schedule, warn = console.warn, isClosing = () => false }: any) {
  const board = createBoard({ roster, now })
  const statusWarned = new Map<string, string>()
  const tool = defineTool({
    name: 'wait_pane',
    description: 'Wait for the agent in a herdr pane to finish, stop or need input, without holding your turn. Call it once you handed the work to the pane, then end your turn: when the pane gets to one of the states you name, you are woken in this conversation with what it shows. The wait is kept by DS Bot, so a restart or a new part of your chat does not lose it. stop: true ends your wait on that pane.',
    parameters: {
      pane: { type: 'string', required: true, description: 'The herdr pane id, like w1:p1T' },
      until: { type: 'array', items: { type: 'string', enum: WAIT_STATES }, description: `States to wake on; omit for the default (${WAIT_STATES.join(', ')}). done and idle both wake once the agent stops working; blocked: it needs input or approval` },
      note: { type: 'string', description: 'What to do once it is over, in one line; it comes back with the wake' },
      stop: { type: 'boolean', description: 'true ends your wait on this pane' },
      release: { type: 'boolean', description: 'true: you are done with this pane; DS Bot closes it once nothing runs in it' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      await roster.ready()
      const sessionId = exec?.agent?.id
      const owner = identity.ownerOfSession(sessionId)
      if (owner === undefined || roster.bot(owner.botId) === undefined) return 'Only Bots on the team can use wait_pane.'
      const pane = paneTarget(args.pane)
      if (pane === undefined) return 'pane is a herdr pane id, like w1:p1T.'
      if (store.readOnly()) return 'The board is read-only in this dsh, so a wait cannot be kept here.'
      if (args.release === true || args.stop === true) {
        const release = args.release === true
        let targetPane = pane
        if (!isPaneId(pane)) {
          const resolved = await herdr.status(pane)
          if (typeof resolved?.pane === 'string' && resolved.pane !== '') targetPane = resolved.pane
        }
        const stopped = await store.change((data) => {
          const wait = Object.values<any>(data.waits ?? {}).find(entry => entry.botId === owner.botId && (entry.pane === targetPane || entry.pane === pane))
          if (release) {
            const owned = data.owned?.[targetPane]
            if (owned?.botId !== owner.botId) return { error: `DS Bot did not see you create herdr pane ${targetPane}, so it does not close it.` }
            owned.released = true
          } else if (wait === undefined) return { error: `You do not wait on ${targetPane}.` }
          if (wait !== undefined) {
            statusWarned.delete(wait.id)
            dropWait(data, wait.id)
          }
          return {}
        })
        return stopped.error ?? (release ? `Released herdr pane ${targetPane}.` : `Stopped waiting on ${targetPane}.`)
      }
      const seen = await herdr.status(pane)
      if (seen.gone === true) return `herdr has no pane ${pane}.`
      if (seen.error !== undefined && seen.status === undefined && /not installed/.test(seen.error)) return seen.error
      const targetPane = typeof seen.pane === 'string' && seen.pane !== '' ? seen.pane : pane
      if (isClosing(targetPane)) return `herdr has no pane ${targetPane}.`
      const wanted = Array.isArray(args.until) && args.until.length > 0 ? [...new Set(args.until)] : WAIT_STATES
      const initialStatus = typeof seen.status === 'string' ? seen.status : undefined
      const initialArmed = initialStatus !== undefined && initialStatus !== NO_AGENT && !matchesUntil(wanted, initialStatus)
      const initialNoAgent = initialStatus === NO_AGENT
      const needsSeq = !initialArmed && initialStatus !== undefined && matchesUntil(wanted, initialStatus)
      const seq = typeof seen.seq === 'number'
        ? seen.seq
        : (needsSeq && typeof herdr.agentSeq === 'function' ? await herdr.agentSeq(targetPane) : undefined)
      const { cardId } = owner
      const at = now()
      const result = await store.change((data) => {
        const owned = data.owned?.[targetPane]
        const closedSame = owned?.closed !== undefined
          && (seen.terminal === undefined || owned.terminal === undefined || owned.terminal === seen.terminal)
        if (closedSame || isClosing(targetPane)) return { error: `herdr has no pane ${targetPane}.` }
        if (cardId !== undefined) {
          const card = data.cards?.[cardId]
          if (card === undefined || !isOpen(card) || (card.status === 'review' && card.completedBy !== undefined)) {
            return { error: 'This card is already finished.' }
          }
          if (card.assignee !== undefined && card.assignee !== owner.botId) {
            return { error: 'This card is no longer assigned to you.' }
          }
        }
        const added = addWait(data.waits ??= {}, {
          pane: targetPane, until: args.until, botId: owner.botId, roomId: owner.roomId, cardId, note: args.note,
          id: `w_${randomUUID().slice(0, 8)}`, at,
          ...(initialArmed ? { armed: true } : {}),
          ...(initialNoAgent ? { noAgentSince: at } : {}),
          ...(typeof seen.terminal === 'string' && seen.terminal !== '' ? { terminal: seen.terminal } : {}),
          ...(typeof seq === 'number' ? { seq } : {}),
        })
        if (added.error === undefined && cardId !== undefined) board.panes(data.cards, cardId, [targetPane])
        return added
      })
      if (result.error !== undefined) return result.error
      return [waitingText(result.wait), result.replaced ? 'It takes the place of your earlier wait on this pane.' : '', seen.status ? `It is ${seen.status} now.` : ''].filter(Boolean).join(' ')
    },
  })
  const dropWait = (data, id) => {
    delete data.waits?.[id]
    if (data.waits !== undefined && Object.keys(data.waits).length === 0) delete data.waits
  }
  let polling = false
  let disposed = false
  const changeWait = (id, change) => store.change(data => {
    const wait = data.waits?.[id]
    if (disposed || wait === undefined) return { error: 'The wait is no longer being polled.' }
    change(wait, data)
    return {}
  })
  const removeWait = id => {
    statusWarned.delete(id)
    return changeWait(id, (_wait, data) => dropWait(data, id))
  }
  const orphan = (wait) => {
    if (roster.bot(wait.botId) === undefined) return true
    if (wait.cardId === undefined) return false
    const card = store.read().cards?.[wait.cardId]
    if (!isOpen(card)) return true
    if (card.assignee !== undefined && card.assignee !== wait.botId) return true
    return card.status === 'review' && card.completedBy !== undefined
  }
  async function poll() {
    if (disposed || polling || store.readOnly()) return []
    polling = true
    const woken = []
    try {
      await roster.ready()
      for (const wait of Object.values<any>(store.read().waits ?? {})) {
        if (disposed) break
        let outcome: any
        if (orphan(wait)) {
          outcome = { kind: 'dropped' }
        } else {
          let seen = await herdr.status(wait.pane)
          if (disposed) break
          if (seen?.error !== undefined && seen.gone !== true && seen.status === undefined) {
            if (statusWarned.get(wait.id) !== seen.error) {
              statusWarned.set(wait.id, seen.error)
              warn('ds-bot-board: checking herdr pane %s for %s failed: %s', wait.pane, wait.botId, seen.error)
            }
          } else if (seen?.status !== undefined) {
            statusWarned.delete(wait.id)
            if (wait.armed !== true && typeof wait.seq === 'number' && matchesUntil(wait.until, seen.status) && typeof herdr.agentSeq === 'function') {
              const seq = await herdr.agentSeq(wait.pane)
              if (disposed) break
              if (typeof seq === 'number') seen = { ...seen, seq }
            }
          }
          outcome = check(wait, seen, now())
        }
        if (disposed) break
        if (outcome === undefined) continue
        if (outcome.kind === undefined) {
          await changeWait(wait.id, entry => mark(entry, outcome))
          continue
        }
        if (outcome.kind !== 'dropped') {
          const shown = outcome.kind === 'gone' ? undefined : await herdr.read(wait.pane)
          if (disposed) break
          if (store.read().waits?.[wait.id] === undefined) continue
          const sent = await Promise.resolve().then(() => notes.wake({ botId: wait.botId, pane: wait.pane, ...(wait.cardId ? { cardId: wait.cardId } : {}), ...(wait.roomId ? { roomId: wait.roomId } : {}), text: wakeText(wait, outcome, shown?.text) }))
            .catch(error => ({ error: error?.message ?? String(error) }))
          if (disposed) break
          if (sent?.error !== undefined) {
            const warned = wait.warned === true
            const expired = outcome.kind === 'expired'
            if (warned && !expired) continue
            const saved = expired
              ? await removeWait(wait.id)
              : await changeWait(wait.id, entry => { entry.warned = true })
            if (!warned && saved.error === undefined) warn('ds-bot-board: waking %s for %s failed: %s', wait.botId, wait.pane, sent.error)
            continue
          }
          woken.push(wait.id)
        }
        await removeWait(wait.id)
      }
    } finally {
      polling = false
    }
    return woken
  }
  const stop = every(WAIT_POLL_MS, poll, {
    readOnly: () => store.readOnly(),
    onError: error => warn('ds-bot-board: polling herdr waits failed: %s', error),
  })
  const dispose = () => { disposed = true; statusWarned.clear(); stop() }
  return Object.freeze({ tool, poll, dispose })
}
