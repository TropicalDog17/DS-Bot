import test from 'node:test'
import assert from 'node:assert/strict'
import { createBoard, THREAD_MAX } from '../src/board/cards.ts'

function setup() {
  let clock = 1000
  const bots = {
    a: { id: 'a', name: 'Chief', main: true },
    b: { id: 'b', name: 'Writer', main: false },
  }
  const roster = {
    bot: id => bots[id],
    bots: () => Object.values(bots),
    group: () => undefined,
  }
  const board = createBoard({ roster, now: () => (clock += 100) })
  const cards = {}
  const opened = board.user.add(cards, { title: 'Ship auth', assignee: 'b', status: 'active' })
  return { board, cards, card: opened.card, now: () => clock }
}

test('board card thread reply frames delivery, tracks per-thread awaiting, and routes mirror back', () => {
  const { board, cards, card, now } = setup()
  board.user.note(cards, card.id, 'Root question A')
  board.user.note(cards, card.id, 'Root question B')
  const [rootA, rootB] = card.notes
  assert.match(rootA.id, /^n_[0-9a-f]{8}$/)
  assert.match(rootB.id, /^n_[0-9a-f]{8}$/)

  const repA = board.user.note(cards, card.id, 'Follow-up on A', { threadId: rootA.id })
  assert.equal(repA.error, undefined)
  assert.equal(repA.effects[0].payload.threadId, rootA.id)
  assert.match(repA.effects[0].payload.prefix, new RegExp(`in thread ${rootA.id} on "Root question A"`))
  board.user.sent(cards, card.id, { botId: 'b', cardId: card.id, since: now(), requestId: 'req-a', threadId: rootA.id })

  const repB = board.user.note(cards, card.id, 'Follow-up on B', { threadId: rootB.id })
  assert.equal(repB.error, undefined)
  board.user.sent(cards, card.id, { botId: 'b', cardId: card.id, since: now(), requestId: 'req-b', threadId: rootB.id })

  assert.ok(card.threadAwaiting[rootA.id])
  assert.ok(card.threadAwaiting[rootB.id])

  board.mirror(cards, { botId: 'b', cardId: card.id, text: 'Answer for A', since: now(), heard: ['req-a'] })
  assert.equal(card.threadAwaiting[rootA.id], undefined)
  assert.ok(card.threadAwaiting[rootB.id])
  assert.equal(card.notes.at(-1).threadId, rootA.id)
  assert.equal(card.notes.at(-1).text, 'Answer for A')
  assert.deepEqual(card.unreadThreads, [rootA.id])

  board.user.seen(cards, card.id, rootA.id)
  assert.equal(card.unreadThreads, undefined)

  board.mirror(cards, { botId: 'b', cardId: card.id, text: 'Answer for B', since: now(), heard: ['req-b'] })
  assert.equal(card.threadAwaiting, undefined)
  assert.equal(card.notes.at(-1).threadId, rootB.id)
  assert.equal(card.notes.at(-1).text, 'Answer for B')
})

test('board card thread rejects nested replies and supports legacy notes via rootIndex', () => {
  const { board, cards, card } = setup()
  card.notes.push({ at: 500, by: 'b', text: 'Legacy note without id' })
  const res = board.user.note(cards, card.id, 'Reply to legacy', { rootIndex: 0 })
  assert.equal(res.error, undefined)
  const mintedId = card.notes[0].id
  assert.match(mintedId, /^n_[0-9a-f]{8}$/)
  const reply = card.notes[1]
  assert.equal(reply.threadId, mintedId)

  const nested = board.user.note(cards, card.id, 'Nested reply', { threadId: reply.id })
  assert.equal(nested.error, 'Replies can only be added to a top-level note.')
})

test('THREAD_MAX eviction drops oldest root together with its replies so none are orphaned', () => {
  const { board, cards, card } = setup()
  board.user.note(cards, card.id, 'First root')
  const firstId = card.notes[0].id
  board.user.note(cards, card.id, 'Reply 1 to first', { threadId: firstId })
  board.user.note(cards, card.id, 'Reply 2 to first', { threadId: firstId })
  for (let i = 0; i < THREAD_MAX; i += 1) {
    board.user.note(cards, card.id, `Note ${i}`)
  }
  assert.ok(card.notes.length <= THREAD_MAX)
  assert.equal(card.notes.some(n => n.id === firstId), false)
  assert.equal(card.notes.some(n => n.threadId === firstId), false)
})
