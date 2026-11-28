const BOARD_BYTES = 3_500_000
const NOTE_TEXT_BYTES = 4096

type Note = { text?: string; trace?: unknown }
type Card = { notes?: Note[] }

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

function withByteCount(size: number) {
  let bytes = size + 1
  while (bytes !== size + String(bytes).length) bytes = size + String(bytes).length
  return bytes
}

function dropOldNotes(histories: Note[][], size: number, limit: number, keepNewest: number) {
  const oldest = histories.flatMap(notes => notes.slice(0, notes.length - keepNewest)
    .map((_, index) => ({ notes, index, depth: notes.length - index })))
    .sort((a, b) => b.depth - a.depth)
  const dropped = new Map<Note[], number>()
  for (const { notes, index } of oldest) {
    if (withByteCount(size) < limit) break
    size -= jsonBytes(notes[index]) + Number(index + 1 < notes.length)
    dropped.set(notes, index + 1)
  }
  for (const [notes, count] of dropped) notes.splice(0, count)
  return size
}

function trimText(text: string) {
  let bytes = 0
  let end = 0
  for (const point of text) {
    bytes += Buffer.byteLength(point)
    if (bytes > NOTE_TEXT_BYTES) break
    end += point.length
  }
  return text.slice(0, end)
}

function fit<T extends object>(copy: T, cards: Card[], limit: number) {
  const histories = cards.flatMap(card => Array.isArray(card.notes) ? [card.notes] : [])
  for (const notes of histories) {
    for (const note of notes) {
      if (note !== null && typeof note === 'object') delete note.trace
    }
  }

  const value = { ...copy, trimmed: false, bytes: 0 }
  let size = jsonBytes(value) - 1
  if (withByteCount(size) >= limit) {
    value.trimmed = true
    dropOldNotes(histories, jsonBytes(value) - 1, limit, 1)
    for (const notes of histories) {
      for (const note of notes) {
        if (typeof note?.text === 'string' && Buffer.byteLength(note.text) > NOTE_TEXT_BYTES) note.text = trimText(note.text)
      }
    }
    size = jsonBytes(value) - 1
    if (withByteCount(size) >= limit) size = dropOldNotes(histories, size, limit, 0)
  }
  value.bytes = withByteCount(size)
  return value.bytes < limit ? value : undefined
}

export function phoneState<T extends { cards?: Record<string, Card> }>(value: T, { limit = BOARD_BYTES } = {}) {
  const copy = structuredClone(value)
  return fit(copy, Object.values(copy.cards ?? {}), limit)
}

export function phoneCard<T extends Card>(value: T, { limit = BOARD_BYTES } = {}) {
  const copy = structuredClone(value)
  return fit(copy, [copy], limit)
}
