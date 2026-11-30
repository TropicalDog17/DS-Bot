// A chat key that names one topic of a forum chat: `<chat key>#<thread id>`.
const TOPIC_KEY = /^(.+)#(\d+)$/

export const topicKey = (base: string, thread: number) => `${base}#${thread}`

export function splitTopicKey(key: string): { base: string; thread?: number } {
  const match = TOPIC_KEY.exec(String(key))
  return match === null ? { base: String(key) } : { base: match[1], thread: Number(match[2]) }
}
