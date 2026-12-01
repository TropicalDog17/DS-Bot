import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { test } from 'node:test'
import { install, REOPEN_SAVE_ATTEMPTS } from '../src/host/card-lifecycle.ts'

interface QuestionCard {
  answering?: { picked: string }
}

function fixture() {
  const questions: Record<string, QuestionCard> = {}
  const closedCards: Record<string, Record<string, string>> = {}
  const state = { questions, views: {}, closedCards }
  const events = []
  const pending = []
  const inbox = { nextTurn: [] }
  let flush = async () => {}
  const rt = {
    state, ctx: {
      effect() {},
      sessions: { flush: () => flush() },
    },
    chatOwners: new Map([['part', 'bot'], ['fresh', 'bot']]),
    groupOwners: new Map(), pastOwners: new Map(),
    dispatch: { resolveOwnThread: id => id },
    own: (rows, key) => Object.hasOwn(rows, key) ? rows[key] : undefined,
    async load() {}, readOnly() {}, warn() {},
    afterSaveEvent: (event, data) => pending.push({ event, ...data }),
    async save() { events.push(...pending.splice(0)) },
    ensureCapabilities: async () => {},
    resolveAgent: async id => ({ session: { id }, followup: message => inbox.nextTurn.push(message), inbox }),
    async *eventsBackwards() {},
  }
  install(rt)
  const core = rt as typeof rt & Record<string, any>
  const open = (id = 'q1') => core.openCard('question', 'part', { id, callId: id, question: 'Ship?', options: [{ label: 'Yes' }] })
  const answer = (origin = 'web') => core.answerCard({ kind: 'question', id: 'q1', sessionId: 'part', answer: { selected: ['Yes'] }, origin })
  return { core, open, answer, events, inbox, setFlush: (run: () => Promise<void>) => { flush = run } }
}

test('card open, move and every close outcome emit once on the successful write', async () => {
  const { core, open, events } = fixture()
  open()
  assert.deepEqual(events, [])
  await core.save()
  core.moveCards('part', 'fresh')
  await core.save()
  assert.deepEqual(events.map(e => [e.event, e.key, e.sessionId]), [['card.open', 'q:q1', 'part'], ['card.moved', 'q:q1', 'fresh']])
  await core.dismissCard({ kind: 'question', sessionId: 'fresh', id: 'q1', origin: 'web' })
  for (const outcome of ['replied', 'expired', 'removed']) {
    open(outcome)
    assert.equal(core.closeCardsForSession('part', outcome), true)
    assert.equal(core.closeCardsForSession('part', outcome), false)
    await core.save()
  }
  assert.deepEqual(events.filter(e => e.event === 'card.closed').map(e => e.outcome), ['dismissed', 'replied', 'expired', 'removed'])
  assert.equal(core.state.closedCards.part.q1, 'dismissed')
})

test('two surface answers race and only the first answer is delivered and closed', async () => {
  const { core, open, answer, events, inbox } = fixture()
  open()
  const first = answer()
  await assert.rejects(answer('phone'), { code: 'bot/stale' })
  await first
  assert.equal(core.openCards().length, 0)
  assert.equal(inbox.nextTurn.length, 1)
  assert.deepEqual(events.filter(e => e.event === 'card.closed').map(e => [e.outcome, e.picked]), [['answered', 'Yes']])
})

test('boot resumes an answering card and skips delivery when its message is already in the Inbox', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { core, open, answer, inbox, events, setFlush } = fixture()
  open()
  setFlush(async () => { throw new Error('interrupted') })
  assert.equal(await answer(), true)
  assert.equal(core.state.questions.part.answering?.picked, 'Yes')
  setFlush(async () => {})
  await core.recoverCardAnswers()
  assert.equal(inbox.nextTurn.length, 1)
  assert.equal(core.state.questions.part, undefined)
  assert.equal(events.filter(e => e.event === 'card.closed').length, 1)
})

test('finishing an accepted answer leaves its replacement question open', async () => {
  const { core, open, answer, events, setFlush } = fixture()
  let start: () => void
  let persist: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const persisted = new Promise<void>(resolve => { persist = resolve })
  setFlush(() => { start(); return persisted })
  open()
  const first = answer()
  await started
  open('q2')
  await core.save()
  persist()
  await first
  assert.deepEqual(core.openCards().map(entry => entry.key), ['q:q2'])
  assert.deepEqual(events.filter(entry => entry.event === 'card.closed').map(entry => [entry.key, entry.outcome]), [['q:q1', 'removed']])
})

test('a flush that fails after the answer is queued still reports success and closes on retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { core, open, answer, events, inbox, setFlush } = fixture()
  open()
  await core.save()
  let flushes = 0
  setFlush(async () => {
    flushes += 1
    if (flushes === 1) throw new Error('flush failed')
  })
  assert.equal(await answer(), true)
  assert.equal(inbox.nextTurn.length, 1)
  assert.deepEqual(core.openCards().map(entry => entry.key), ['q:q1'])
  assert.equal(events.filter(entry => entry.event === 'card.closed').length, 0)
  t.mock.timers.tick(250)
  await flush()
  await flush()
  assert.deepEqual(core.openCards(), [])
  assert.deepEqual(events.filter(entry => entry.event === 'card.closed').map(entry => [entry.outcome, entry.picked]), [['answered', 'Yes']])
})

test('an answer still closes its card when the store takes a new copy of the state', async () => {
  const { core, open, answer, events, inbox } = fixture()
  open()
  await core.save()
  const save = core.save
  let copied = false
  core.save = async () => {
    if (!copied) {
      copied = true
      const adopted = JSON.parse(JSON.stringify(core.state))
      for (const key of Object.keys(core.state)) delete core.state[key]
      Object.assign(core.state, adopted)
    }
    return save()
  }
  assert.equal(await answer(), true)
  assert.equal(inbox.nextTurn.length, 1)
  assert.equal(core.state.questions.part, undefined)
  assert.deepEqual(events.filter(entry => entry.event === 'card.closed').map(entry => entry.outcome), ['answered'])
})

test('a card that cannot be saved after reopening stops retrying on a read-only host', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { core, open, answer } = fixture()
  open()
  await core.save()
  let saves = 0
  core.save = async () => {
    saves += 1
    if (saves > 1) throw new Error('cannot save')
  }
  core.resolveAgent = async () => { throw new Error('queue failed') }
  await assert.rejects(answer(), /queue failed/)
  assert.equal(saves, 2)
  core.readOnly = () => 'The Bot team is open in another dsh'
  t.mock.timers.tick(250)
  await flush()
  assert.equal(saves, 2)
  t.mock.timers.tick(30_000)
  await flush()
  assert.equal(saves, 2)
})

test('a card that cannot be saved after reopening stops retrying after a few attempts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { core, open, answer } = fixture()
  open()
  await core.save()
  let saves = 0
  core.save = async () => {
    saves += 1
    if (saves > 1) throw new Error('cannot save')
  }
  core.resolveAgent = async () => { throw new Error('queue failed') }
  await assert.rejects(answer(), /queue failed/)
  for (let round = 0; round < 10; round += 1) {
    t.mock.timers.tick(30_000)
    await flush()
  }
  assert.equal(saves, 2 + REOPEN_SAVE_ATTEMPTS)
})

test('a queued answer delivery retry finishes once a read-only host becomes writable again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { core, open, answer, events, inbox, setFlush } = fixture()
  open()
  await core.save()
  let flushes = 0
  setFlush(async () => {
    flushes += 1
    if (flushes === 1) throw new Error('flush failed')
  })
  assert.equal(await answer(), true)
  assert.equal(inbox.nextTurn.length, 1)
  core.readOnly = () => 'The Bot team is open in another dsh'
  t.mock.timers.tick(250)
  await flush()
  assert.equal(flushes, 1)
  assert.equal(events.filter(entry => entry.event === 'card.closed').length, 0)
  core.readOnly = () => undefined
  t.mock.timers.tick(500)
  await flush()
  await flush()
  assert.equal(inbox.nextTurn.length, 1)
  assert.deepEqual(core.openCards(), [])
  assert.deepEqual(events.filter(entry => entry.event === 'card.closed').map(entry => [entry.outcome, entry.picked]), [['answered', 'Yes']])
})
