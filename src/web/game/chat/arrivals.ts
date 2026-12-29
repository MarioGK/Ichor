const listeners = new Set<(chat: string) => void>()

export function localChatSend(chat: string) {
  for (const listener of listeners) listener(chat)
}

export function onLocalChatSend(chat: string, resume: () => void) {
  const listener = (sent: string) => { if (sent === chat) resume() }
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
