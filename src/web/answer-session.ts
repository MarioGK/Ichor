let current: { key: string; root: HTMLElement } | undefined
const listeners = new Set<() => void>()

export function activeAnswer() { return current }

export function beginAnswer(key: string, root: HTMLElement): void {
  if (current?.key === key && current.root === root) return
  current = { key, root }
  for (const listener of listeners) listener()
}

export function endAnswer(key: string): void {
  if (current?.key !== key) return
  current = undefined
  for (const listener of listeners) listener()
}

export function subscribeAnswer(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
