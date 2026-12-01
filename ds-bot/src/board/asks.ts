import { isOpen, USER } from './card-fields.ts'

export function openAsks(card, includeAnswering = false) {
  if (!isOpen(card) || card.completedBy !== undefined) return []
  const lanes = new Map()
  for (const note of card.notes ?? []) {
    const thread = note.threadId
    if (Array.isArray(note.options) && note.options.length > 0 && typeof note.id === 'string') lanes.set(thread, note)
    else if (note.by === USER || note.by === undefined) {
      const ask = lanes.get(thread)
      const answering = includeAnswering && ask !== undefined && Object.hasOwn(card.answeringAsks ?? {}, ask.id)
      if (!answering && ask !== undefined && (note.answerTo === ask.id || ask.options.includes(note.text))) lanes.delete(thread)
    }
  }
  return [...lanes.values()].map(note => ({
    id: note.id, cardId: card.id, botId: card.assignee, roomId: card.roomId,
    threadId: note.threadId, text: note.text, title: card.title, options: note.options,
  }))
}
