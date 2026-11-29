import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pair, TITLE } from './board-phone-fixture.js'

test('board state reads a persisted card over the phone link', async (t) => {
  const { board, card, stored } = await pair(t)
  const reply = await board('state', {})
  assert.equal(reply.ok, true)
  assert.equal(reply.value.cards[card.id].title, TITLE)
  const saved = stored()
  const notes = saved.notes.map(({ trace, ...note }) => note)
  assert.deepEqual(reply.value.cards[card.id], { ...saved, notes })
})

test('board write saves a note and moves the card to another column', async (t) => {
  const { board, card, stored } = await pair(t)
  const id = card.id
  const text = 'Ready for the next check.'
  assert.equal(stored().status, 'todo')
  assert.equal((await board('note', { id, text })).ok, true)
  assert.equal(stored().notes.at(-1).text, text)
  assert.equal((await board('move', { id, status: 'active' })).ok, true)
  assert.equal(stored().status, 'active')
})

test('board allowlist refuses restricted and unknown actions at the host', async (t) => {
  const { board, card } = await pair(t)
  for (const endpoint of ['file', 'pane', 'add', 'reassign', 'trace', 'unknown', 'toString']) {
    const reply = await board(endpoint, { id: card.id, title: 'New card', assignee: 'm1', trace: 'all' })
    assert.equal(reply.ok, false, endpoint)
    assert.equal(reply.error.code, 'board/refused', endpoint)
    assert.deepEqual(reply.error.details, {}, endpoint)
  }
})

test('board off returns an error with no board plugin mounted', async (t) => {
  const { board } = await pair(t, { mountBoard: false })
  const reply = await board('state', {})
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'board/off')
})
