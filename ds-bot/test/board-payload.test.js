import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { pair } from './board-phone-fixture.js'

const LIMIT = 3_500_000
const TRACE = { ms: 100, steps: [{ kind: 'tool', tool: 'test', output: 'x'.repeat(17_500), state: 'done' }] }
const note = (at, fields = {}) => ({ by: 'm1', at, text: `Reply ${at} tiếng Việt`, ...fields })
const card = (index, notes) => ({
  id: `c_${index}`, title: `Card ${index}`, assignee: 'user', openedBy: 'user',
  status: 'todo', progress: '', links: [], notes, createdAt: 1, updatedAt: 1,
})
const fixtureOf = cards => ({
  version: 1, cards: Object.fromEntries(cards.map(card => [card.id, card])), settings: { trace: 'all' },
})

function checkBudget(value, trimmed) {
  const json = JSON.stringify(value)
  assert.ok(json.length < LIMIT)
  assert.ok(value.bytes < LIMIT)
  assert.equal(value.bytes, Buffer.byteLength(json))
  assert.equal(value.trimmed, trimmed)
}

test('board phone state', async (t) => {
  const cards = Array.from({ length: 89 }, (_, index) => card(index,
    Array.from({ length: index < 56 ? 7 : 6 }, (_, at) => note(at, { trace: TRACE })),
  ))
  assert.equal(cards.flatMap(card => card.notes).length, 590)
  const fixture = fixtureOf(cards)
  const { board, local } = await pair(t, { fixture })
  const raw = await local('board', { endpoint: 'state', payload: null })
  assert.equal(raw.ok, true)
  const rawBytes = Buffer.byteLength(JSON.stringify(raw.value))
  assert.ok(rawBytes > 10_000_000)

  const reply = await board('state', null)
  assert.equal(reply.ok, true)
  checkBudget(reply.value, false)
  const { cards: received, bytes, trimmed, ...state } = reply.value
  const { cards: original, ...rawState } = raw.value
  assert.deepEqual(state, rawState)
  assert.deepEqual(received, Object.fromEntries(Object.entries(original).map(([id, card]) => [
    id, { ...card, notes: card.notes.map(({ trace, ...note }) => note) },
  ])))
  t.diagnostic(`Board state JSON bytes: ${rawBytes} local, ${bytes} over the relay`)

  const { revision, liveKey } = state
  const unchanged = await board('state', { since: revision, liveKey })
  assert.equal(unchanged.ok, true)
  checkBudget(unchanged.value, false)
  assert.deepEqual(unchanged.value, { unchanged: true, revision, liveKey, trimmed: false, bytes: unchanged.value.bytes })
})

test('board card detail', async (t) => {
  const target = card(2, [note(2, { trace: TRACE, options: ['Yes', 'No'] })])
  const { board } = await pair(t, { fixture: fixtureOf([card(1, [note(1)]), target]) })
  const reply = await board('card', { id: target.id })
  assert.equal(reply.ok, true)
  checkBudget(reply.value, false)
  const { bytes, trimmed, ...received } = reply.value
  assert.deepEqual(received, { ...target, notes: [note(2, { options: ['Yes', 'No'] })] })
  for (const id of ['missing', 'toString']) {
    const missing = await board('card', { id })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'board/refused')
    assert.equal(missing.error.message, 'No such card.')
  }
})

test('board payload allowlist', async (t) => {
  const target = { ...card(0, []), unread: true }
  const { id } = target
  const cards = [target, ...Array.from({ length: 30 }, (_, index) => card(index + 1,
    Array.from({ length: 10 }, (_, at) => note(at, { trace: TRACE })),
  ))]
  const fixture = fixtureOf(cards)
  assert.ok(Buffer.byteLength(JSON.stringify(fixture)) > 4_194_304)
  const { board, file } = await pair(t, { fixture })
  const text = 'Keep this note.'
  const allowed = { state: {}, card: { id }, seen: { id }, note: { id, text }, move: { id, status: 'active' }, cancel: { id } }
  for (const [endpoint, payload] of Object.entries(allowed)) {
    const reply = await board(endpoint, payload)
    assert.equal(reply.ok, true, endpoint)
    checkBudget(reply.value, false)
  }
  const saved = JSON.parse(readFileSync(file)).cards[id]
  assert.equal(Object.hasOwn(saved, 'unread'), false)
  assert.equal(saved.notes.at(-1).text, text)
  assert.equal(saved.status, 'cancelled')
  const denied = ['file', 'pane', 'add', 'reassign', 'trace', 'open', 'update', 'complete', 'unknown', 'toString']
  for (const endpoint of denied) {
    const reply = await board(endpoint, { id })
    assert.equal(reply.ok, false, endpoint)
    assert.equal(reply.error.code, 'board/refused', endpoint)
  }
})

test('board phone budget', async (t) => {
  const notes = Array.from({ length: 200 }, (_, at) => note(at, { text: `N${at}: 🐝${'ử🐝'.repeat(3_000)}` }))
  const target = card(1, notes)
  const fixture = fixtureOf([target])
  assert.ok(Buffer.byteLength(JSON.stringify(fixture)) > LIMIT)
  const { board } = await pair(t, { fixture })
  for (const [endpoint, payload] of [['state', null], ['card', { id: target.id }]]) {
    const reply = await board(endpoint, payload)
    assert.equal(reply.ok, true, endpoint)
    checkBudget(reply.value, true)
    const received = endpoint === 'state' ? reply.value.cards[target.id].notes : reply.value.notes
    assert.ok(received.length > 0 && received.length < notes.length)
    const originals = notes.slice(-received.length)
    assert.deepEqual(received.map(note => note.at), originals.map(note => note.at))
    for (const [index, note] of received.entries()) {
      assert.ok(Buffer.byteLength(note.text) <= 4096)
      assert.ok(note.text.isWellFormed())
      assert.ok(originals[index].text.startsWith(note.text))
    }
    assert.deepEqual(await board(endpoint, payload), reply)
    t.diagnostic(`Budget fixture ${endpoint} JSON bytes over the relay: ${reply.value.bytes}`)
  }
})

test('board local state keeps trace', async (t) => {
  const target = card(1, [note(1, { trace: TRACE })])
  const { board, file, local, webBoard } = await pair(t, { fixture: fixtureOf([target]) })
  const before = readFileSync(file)
  for (const [endpoint, payload] of [['state', null], ['card', { id: target.id }]]) {
    const reply = await board(endpoint, payload)
    assert.equal(reply.ok, true)
    const received = endpoint === 'state' ? reply.value.cards[target.id] : reply.value
    assert.equal(Object.hasOwn(received.notes[0], 'trace'), false)
  }
  const localState = await local('board', { endpoint: 'state', payload: null })
  assert.equal(localState.ok, true)
  assert.deepEqual(localState.value.cards[target.id], target)
  assert.equal(Object.hasOwn(localState.value, 'bytes'), false)
  const webState = await webBoard('state', null)
  assert.equal(webState.ok, true)
  assert.deepEqual(webState.value, localState.value)
  assert.deepEqual(readFileSync(file), before)
})
