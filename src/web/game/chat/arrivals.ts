// Only the composer in this tab knows that a send was deliberate. Neither a
// server echo nor an outbox replay (even from this reader) signals navigation.
const listeners = new Set<(chat: string) => void>()

export function localChatSend(chat: string) {
  for (const listener of listeners) listener(chat)
}

export function onLocalChatSend(chat: string, resume: () => void) {
  const listener = (sent: string) => { if (sent === chat) resume() }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
