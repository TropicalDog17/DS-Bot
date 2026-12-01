import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/card-lifecycle.ts'

function fixture() {
  const state = { questions: {}, views: {}, closedCards: {} }
  const events = []
  const pending = []
  const inbox = { nextTurn: [] }
  let failFlush = false
  const rt = {
    state, ctx: {
      effect() {},
      sessions: { async flush() { if (failFlush) throw new Error('interrupted') } },
    },
    chatOwners: new Map([['part', 'bot'], ['fresh', 'bot']]),
    groupOwners: new Map(), pastOwners: new Map(),
    dispatch: { resolveOwnThread: id => id },
    own: (rows, key) => Object.hasOwn(rows, key) ? rows[key] : undefined,
    async load() {}, readOnly() {}, warn() {},
    afterSaveEvent: (event, data) => pending.push({ event, ...data }),
    async save() { events.push(...pending.splice(0)) },
    ensureCapabilities: async () => {},
    resolveAgent: async () => ({ followup: message => inbox.nextTurn.push(message), inbox }),
    async *eventsBackwards() {},
  }
  install(rt)
  const core = rt as typeof rt & Record<string, any>
  const open = (id = 'q1') => core.openCard('question', 'part', { id, callId: id, question: 'Ship?', options: [{ label: 'Yes' }] })
  const answer = (origin = 'web') => core.answerCard({ kind: 'question', id: 'q1', sessionId: 'part', answer: { selected: ['Yes'] }, origin })
  return { core, open, answer, events, inbox, interrupted: value => { failFlush = value } }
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

test('boot resumes an answering card and skips delivery when its message is already in the Inbox', async () => {
  const { core, open, answer, inbox, events, interrupted } = fixture()
  open()
  interrupted(true)
  await assert.rejects(answer(), /interrupted/)
  assert.equal(core.state.questions.part.answering.picked, 'Yes')
  interrupted(false)
  await core.recoverCardAnswers()
  assert.equal(inbox.nextTurn.length, 1)
  assert.equal(core.state.questions.part, undefined)
  assert.equal(events.filter(e => e.event === 'card.closed').length, 1)
})
