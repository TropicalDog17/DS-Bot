const LIMIT = 1000

export function threadLinks(saved) {
  const key = (chatKey, messageId) => JSON.stringify([chatKey, String(messageId)])
  return {
    remember(chatKey, messageId, roomId, rootSeq, isRoot = false) {
      if (!Number.isInteger(messageId)) return
      const id = key(chatKey, messageId)
      delete saved[id]
      saved[id] = { chatKey, messageId, roomId, rootSeq, isRoot }
      const keys = Object.keys(saved)
      for (const old of keys.slice(0, Math.max(0, keys.length - LIMIT))) delete saved[old]
    },
    address(chatKey, messageId) {
      return Object.hasOwn(saved, key(chatKey, messageId)) ? saved[key(chatKey, messageId)] : undefined
    },
    root(chatKey, roomId, rootSeq) {
      return (Object.values(saved) as any[]).find(entry => entry.isRoot && entry.chatKey === chatKey && entry.roomId === roomId && entry.rootSeq === rootSeq)?.messageId
    },
  }
}
