const BOARD_BYTES = 3_500_000
const NOTE_TEXT_BYTES = 4096

type Note = { at?: number; by?: string; text?: string; trace?: unknown }
type Card = { id?: string; title?: string; status?: string; assignee?: string; notes?: Note[] }
type Snapshot = { cards?: Record<string, Card>; readOnly?: boolean; trace?: string }
type NoteEntry = { notes: Note[]; index: number; note: Note }

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

function withByteCount(size: number) {
  let bytes = size + 1
  while (bytes !== size + String(bytes).length) bytes = size + String(bytes).length
  return bytes
}

const noteTime = (note: Note) => note?.at ?? 0

function dropOldNotes(oldest: NoteEntry[], size: number, limit: number) {
  const dropped = new Map<Note[], Set<number>>()
  for (const { notes, index, note } of oldest) {
    if (dropped.size > 0 && withByteCount(size) < limit) break
    if (!dropped.has(notes)) dropped.set(notes, new Set())
    const indexes = dropped.get(notes)
    size -= jsonBytes(note) + Number(notes.length - indexes.size > 1)
    indexes.add(index)
  }
  for (const [notes, indexes] of dropped) {
    let kept = 0
    for (const [index, note] of notes.entries()) {
      if (!indexes.has(index)) notes[kept++] = note
    }
    notes.length = kept
  }
}

function trimText(text: string, limit: number) {
  let bytes = 0
  let end = 0
  for (const point of text) {
    bytes += Buffer.byteLength(point)
    if (bytes > limit) break
    end += point.length
  }
  return text.slice(0, end)
}

function trimNotes(notes: Note[], limit: number) {
  let trimmed = false
  for (const note of notes) {
    if (typeof note?.text !== 'string' || Buffer.byteLength(note.text) <= limit) continue
    note.text = trimText(note.text, limit)
    trimmed = true
  }
  return trimmed
}

function fit<T extends object>(copy: T, cards: Card[], limit: number, { detail = false, keep }: { detail?: boolean; keep?: Note[] } = {}) {
  const histories = cards.flatMap(card => Array.isArray(card.notes) ? [card.notes] : [])
  for (const notes of histories) {
    for (const note of notes) {
      if (note !== null && typeof note === 'object') delete note.trace
    }
  }

  const value = { ...copy, ...(detail ? { complete: true } : {}), trimmed: false, bytes: 0 }
  let size = jsonBytes(value) - 1
  if (withByteCount(size) >= limit) {
    const allNotes = histories.flat()
    if (allNotes.length === 0) return undefined
    const markTrimmed = () => {
      value.trimmed = true
      if (detail) value.complete = false
      size = jsonBytes(value) - 1
    }
    if (trimNotes(allNotes, NOTE_TEXT_BYTES)) markTrimmed()
    if (withByteCount(size) >= limit) {
      const oldest = histories.flatMap(notes => notes.map((note, index) => ({ notes, index, note })))
        .sort((a, b) => noteTime(a.note) - noteTime(b.note))
      const keepIndex = keep === undefined ? -1 : oldest.findLastIndex(entry => entry.notes === keep)
      const [latest] = oldest.splice(keepIndex, 1)
      if (oldest.length > 0) {
        markTrimmed()
        dropOldNotes(oldest, size, limit)
        size = jsonBytes(value) - 1
      }
      for (const cap of [1024, 256]) {
        if (withByteCount(size) < limit) break
        if (trimNotes([latest.note], cap)) markTrimmed()
      }
      if (withByteCount(size) >= limit) {
        if (keepIndex !== -1) return undefined
        latest.notes.length = 0
        markTrimmed()
      }
    }
  }
  value.bytes = withByteCount(size)
  return value.bytes < limit ? value : undefined
}

export function phoneState<T extends Snapshot>(value: T, { limit = BOARD_BYTES, keepCardId }: { limit?: number; keepCardId?: string } = {}) {
  const copy = structuredClone(value)
  const cards = copy.cards ?? {}
  const keep = keepCardId !== undefined && Object.hasOwn(cards, keepCardId) ? cards[keepCardId].notes : undefined
  return fit(copy, Object.values(cards), limit, { keep })
}

export function phoneCard<T extends Card>(value: T, { limit = BOARD_BYTES } = {}) {
  const copy = structuredClone(value)
  return fit(copy, [copy], limit, { detail: true })
}

function writeSnapshot<T extends object>(state: T) {
  const value = { ...state, trimmed: true, bytes: 0 }
  value.bytes = withByteCount(jsonBytes(value) - 1)
  return value
}

export function phoneWrite(value: Snapshot, id: string) {
  const full = phoneState(value, { keepCardId: id })
  if (full !== undefined) return full

  const { cards = {}, ...state } = value
  const card = Object.hasOwn(cards, id) ? cards[id] : undefined
  const latest = card?.notes?.reduce<Note | undefined>((latest, note) =>
    latest === undefined || noteTime(note) >= noteTime(latest) ? note : latest, undefined)
  const notes = latest == null ? [] : [structuredClone(latest)]
  for (const note of notes) delete note.trace
  trimNotes(notes, NOTE_TEXT_BYTES)
  const focused = writeSnapshot({
    ...state, bots: [], live: {}, revision: '',
    cards: card === undefined ? {} : { [id]: { ...card, notes } },
  })
  if (focused.bytes < BOARD_BYTES) return focused

  const receipt = { cards: {}, bots: [], live: {}, readOnly: value.readOnly, trace: value.trace, revision: '', liveKey: '' }
  if (card === undefined) return writeSnapshot(receipt)
  const briefNotes = notes.map(({ at, by, text }) => ({ at, by, text }))
  trimNotes(briefNotes, 256)
  const { title = '', status, assignee } = card
  const summary = { id, title: trimText(title, 256), status, assignee, notes: briefNotes }
  const compact = writeSnapshot({ ...receipt, cards: { [id]: summary } })
  return compact.bytes < BOARD_BYTES ? compact : writeSnapshot(receipt)
}
