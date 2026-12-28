import { isDeepStrictEqual } from "node:util"
import type { Project } from "./types.ts"

// A God answer clears reading and saves its run on the same document as
// Settings. Track only contiguous local writes confined to chat bookkeeping.
// Remote replacements and gaps (including a restart) break the chain.
const chat = new Map<string, { base: number; latest: number }>()
function settings({ god, memberGod, reading, turns, godTurns, godWait, godWaitSeq, ...rest }: Project) {
  return rest
}

// A standing review can span unrelated workspace activity. Retain only
// contiguous revisions with unchanged model, placement and access choices.
const routing = new Map<string, { base: number; latest: number }>()
function choices(p: Project) {
  return [p.models, p.partyOrder ?? "auto", p.allowed, p.fallback, p.routing, p.teach, p.rule, p.servers, p.peopleRev, p.archived]
}

export function unchangedPolicyChoices(id: string, revision: number, latest: number) {
  const chain = routing.get(id)
  return revision === latest || !!chain && chain.latest === latest && revision >= chain.base && revision <= latest
}

export function noteProjectWrite(old: Project | undefined, next: Project, previous: number, latest: number) {
  const route = routing.get(next.id)
  if (old && isDeepStrictEqual(choices(old), choices(next)))
    routing.set(next.id, { base: route?.latest === previous ? route.base : previous, latest })
  else routing.delete(next.id)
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
