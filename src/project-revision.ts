import { isDeepStrictEqual } from "node:util"
import type { Project } from "./types.ts"

// A God answer clears reading and saves its run on the same document as
// Settings. Track only contiguous local writes confined to chat bookkeeping.
// Remote replacements and gaps (including a restart) break the chain.
const chat = new Map<string, { base: number; latest: number }>()
function settings({ god, memberGod, reading, turns, godTurns, godWait, godWaitSeq, ...rest }: Project) {
  return rest
}

export function noteProjectWrite(old: Project | undefined, next: Project, previous: number, latest: number) {
  const prior = chat.get(next.id)
  if (!old || !isDeepStrictEqual(settings(old), settings(next))) {
    chat.delete(next.id)
    return
  }
  chat.set(next.id, { base: prior?.latest === previous ? prior.base : previous, latest })
}

export function onlyChatSince(id: string, revision: number, latest: number) {
  const chain = chat.get(id)
  return !!chain && chain.latest === latest && revision >= chain.base && revision <= latest
}
