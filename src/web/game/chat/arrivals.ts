import type { Message } from "../../../types.ts"

// One tracker per mounted chat. Keep identities across disappearance and replay
// (including an optimistic send that briefly moves into the outbox).
export function chatArrivals() {
  const known = new Set<string>()
  const streams = new Set<string>()
  let before: number | undefined
  return (
    messages: readonly Pick<Message, "id" | "at">[],
    historyBefore: number,
    keys: readonly string[],
    streamFor: (id: string) => string | undefined,
  ) => {
    let arrived = false
    for (const key of keys) {
      if (before !== undefined && !streams.has(key)) arrived = true
      streams.add(key)
    }
    for (const m of messages) {
      if (known.has(m.id)) continue
      known.add(m.id)
      const stream = streamFor(m.id)
      if (stream && streams.has(stream)) continue
      // Older pages precede the previous contiguous history boundary, even
      // when a jump has already loaded isolated messages further back.
      if (before !== undefined && m.at >= before) arrived = true
    }
    before = messages.length ? historyBefore : 0
    return arrived
  }
}
