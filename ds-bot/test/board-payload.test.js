import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { phoneState } from '../src/board/phone.ts'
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
const longNotes = (count, prefix = '') => Array.from({ length: count }, (_, at) =>
  note(at, { text: 'N' + at + ': 🐝' + prefix + 'ử🐝'.repeat(3_000) }))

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
  const { bytes, trimmed, complete, ...received } = reply.value
  assert.equal(complete, true)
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
  const notes = longNotes(200)
  const target = card(1, notes)
  const fixture = fixtureOf([target])
  assert.ok(Buffer.byteLength(JSON.stringify(fixture)) > LIMIT)
  const { board } = await pair(t, { fixture })
  for (const [endpoint, payload] of [['state', null], ['card', { id: target.id }]]) {
    const reply = await board(endpoint, payload)
    assert.equal(reply.ok, true, endpoint)
    checkBudget(reply.value, true)
    const received = endpoint === 'state' ? reply.value.cards[target.id].notes : reply.value.notes
    assert.deepEqual(received.map(note => note.at), notes.map(note => note.at))
    for (const [index, note] of received.entries()) {
      assert.ok(Buffer.byteLength(note.text) <= 4096)
      assert.ok(note.text.isWellFormed())
      assert.ok(notes[index].text.startsWith(note.text))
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

test('board phone write keeps success', async (t) => {
  const target = { ...card(1, [note(1), note(2)]), unread: true, brief: 'x'.repeat(LIMIT) }
  const other = { ...card(2, []), brief: 'y'.repeat(LIMIT) }
  const { board, file } = await pair(t, { fixture: fixtureOf([target, other]) })
  const saved = () => JSON.parse(readFileSync(file)).cards[target.id]
  const actions = [
    ['seen', {}, { status: 'todo', text: target.notes.at(-1).text }],
    ['note', { text: 'First phone note' }, { status: 'todo', text: 'First phone note' }],
    ['note', { text: 'Second phone note' }, { status: 'todo', text: 'Second phone note' }],
    ['move', { status: 'active' }, { status: 'active', text: 'Second phone note' }],
    ['cancel', {}, { status: 'cancelled', text: 'Second phone note' }],
  ]
  for (const [endpoint, payload, expected] of actions) {
    const reply = await board(endpoint, { id: target.id, ...payload })
    assert.equal(reply.ok, true, JSON.stringify(reply.error))
    checkBudget(reply.value, true)
    assert.deepEqual(Object.keys(reply.value.cards), [target.id])
    const returned = reply.value.cards[target.id]
    assert.equal(returned.status, expected.status)
    assert.deepEqual(returned.notes.map(note => note.text), [expected.text])
    assert.equal(saved().status, expected.status)
    assert.equal(Object.hasOwn(saved(), 'unread'), false)
  }
  assert.deepEqual(saved().notes.map(note => note.text), [...target.notes.map(note => note.text), 'First phone note', 'Second phone note'])
})

test('board phone budget truncates before dropping', async (t) => {
  const first = card(1, longNotes(200))
  const larger = longNotes(500, '\u0000'.repeat(800))
  const second = card(2, larger.filter((_, index) => index % 2 === 0).reverse())
  const third = card(3, larger.filter((_, index) => index % 2 !== 0).reverse())
  const { board } = await pair(t, { fixture: fixtureOf([first, second, third]) })

  const detail = await board('card', { id: first.id })
  assert.equal(detail.ok, true)
  checkBudget(detail.value, true)
  assert.equal(detail.value.complete, false)
  assert.deepEqual(detail.value.notes.map(note => note.at), first.notes.map(note => note.at))
  assert.ok(detail.value.notes.every(note => Buffer.byteLength(note.text) <= 4096 && note.text.isWellFormed()))

  const state = await board('state', null)
  assert.equal(state.ok, true)
  checkBudget(state.value, true)
  const retained = [second, third].flatMap(card => state.value.cards[card.id].notes)
  assert.ok(retained.length > 0 && retained.length < larger.length)
  assert.deepEqual(retained.map(note => note.at).sort((a, b) => a - b), larger.slice(-retained.length).map(note => note.at))
  assert.equal(state.value.cards[first.id].notes.some(note => note.at < larger.length - retained.length), false)
  for (const card of [second, third]) {
    assert.deepEqual(state.value.cards[card.id].notes.map(note => note.at), card.notes.filter(note => note.at >= larger.length - retained.length).map(note => note.at))
  }
})

test('board card detail edge ids', async (t) => {
  const target = card(1, [note(0, { trace: TRACE }), note(999)])
  const others = longNotes(500, '\u0000'.repeat(800))
  const cards = [target, card(2, others.map(note => ({ ...note, at: note.at + 1 })))]
  const { board } = await pair(t, { fixture: fixtureOf(cards) })
  for (const id of [['c_1'], 123, null, {}, '', '__proto__', 'toString', 'constructor', 'c_1 ']) {
    const reply = await board('card', { id })
    assert.equal(reply.ok, false, JSON.stringify(id))
    assert.equal(reply.error.code, 'board/refused', JSON.stringify(id))
  }
  const state = await board('state', null)
  assert.equal(state.ok, true)
  checkBudget(state.value, true)
  assert.deepEqual(state.value.cards[target.id].notes, [note(999)])

  const detail = await board('card', { id: target.id })
  assert.equal(detail.ok, true)
  checkBudget(detail.value, false)
  const { bytes, trimmed, complete, ...returned } = detail.value
  assert.equal(complete, true)
  assert.deepEqual(returned, { ...target, notes: [note(0), note(999)] })
})

test('board phone budget limit edges', async (t) => {
  for (const [limit, bytes] of [[999, 998], [1000, 999], [1001, 999]]) {
    const empty = { cards: {}, live: { text: '' } }
    const fixed = Buffer.byteLength(JSON.stringify({ ...empty, trimmed: false, bytes }))
    const atSize = text => ({ ...empty, live: { text } })
    const text = 'x'.repeat(bytes - fixed)
    const fitted = phoneState(atSize(text), { limit })
    assert.ok(fitted.bytes < limit)
    assert.equal(fitted.bytes, bytes)
    assert.equal(fitted.bytes, Buffer.byteLength(JSON.stringify(fitted)))
    assert.equal(phoneState(atSize(text + 'x'), { limit }), undefined)
  }
  for (const [limit, cap] of [[1500, 1024], [999, 256]]) {
    const current = card(1, [note(2, { text: '🐝'.repeat(2000) }), note(1)])
    const value = phoneState({ cards: { [current.id]: current } }, { limit })
    assert.ok(value.bytes < limit)
    assert.equal(value.bytes, Buffer.byteLength(JSON.stringify(value)))
    assert.deepEqual(value.cards[current.id].notes, [note(2, { text: '🐝'.repeat(cap / 4) })])
  }
  const fixture = fixtureOf(Array.from({ length: 5 }, (_, index) => card(index,
    Array.from({ length: 175 }, (_, at) => note(at, { text: 'x'.repeat(3955) })),
  )))
  const { board, file } = await pair(t, { fixture })
  const before = readFileSync(file)
  const [first, second] = await Promise.all([board('state', null), board('state', null)])
  assert.equal(first.ok, true)
  checkBudget(first.value, false)
  assert.ok(first.value.bytes >= 3_480_000)
  assert.deepEqual(first.value.cards, fixture.cards)
  assert.deepEqual(second, first)
  assert.deepEqual(readFileSync(file), before)
  t.diagnostic('Parallel state JSON bytes over the relay: ' + first.value.bytes)
})
