export type ChatKind = 'own' | 'card' | 'group'
export type SendIntent = 'auto' | 'steer' | 'queue'
export type Surface = 'web' | 'phone' | 'im'

export function sendMode(chat: ChatKind, busy: boolean, intent: SendIntent): 'steer' | 'queue' {
  return busy && (chat === 'group' || intent !== 'queue') ? 'steer' : 'queue'
}
