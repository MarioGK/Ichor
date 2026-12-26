/**
 * Small things that the Angels found and that stop nobody. They stay on the page of the quest where they were found, and every few hours Ichor
 * makes one quest out of all that is new, not one for each quest: on 26 December 2026 13 of 24 new quests were such leftovers or leftovers of
 * leftovers, and each had a Leader, builders, a test and an Angel. What such a quest leaves over itself waits for the owner. Pure, no store.
 */
import type { Quest } from "./types.ts"

/** So long after the last one the next one is made. */
export const LEFT = { everyMs: 3 * 60 * 60_000, most: 12 }

const OURS = /^(?:Rest of quest \d+: )*Small things left from quests? /, REPAIR = /^(?:Rest of quest \d+: )*Repair what the whole check found/
type Named = Pick<Quest, "title">
/** Made by Ichor out of leftovers: it comes last in every line, behind each wish of a person. */
export const isLeftover = (q: Named) => OURS.test(q.title)
/** What these leave over becomes no quest by itself. */
export const makesNone = (q: Named) => isLeftover(q) || REPAIR.test(q.title)

/** Begins what only shows once people use it, or on real days. It stands on the page of the quest, and no other quest can do anything about it. */
export const AFTER_LIVE = "After live:"
const open = (q: Pick<Quest, "findings">) => (q.findings ?? []).filter(f => f.weight === "later" && f.open && !f.text.startsWith(AFTER_LIVE))

type Source = Pick<Quest, "n" | "title" | "state" | "at" | "ended" | "findings" | "laterQuest">
/** The quests of one workspace whose leftovers become the next quest now, or none. */
export function collect<T extends Source>(quests: readonly T[], now = Date.now()): T[] {
  const made = quests.filter(isLeftover)
  if (made.some(q => q.state !== "delivered" && q.state !== "stopped") || made.some(q => now - q.at < LEFT.everyMs)) return []
  const out: T[] = []
  let n = 0
  for (const q of quests.filter(q => q.state === "delivered" && q.laterQuest === undefined && !makesNone(q) && open(q).length && now - (q.ended ?? 0) < 7 * 86_400_000).sort((a, b) => a.n - b.n)) {
    if (out.length && n + open(q).length > LEFT.most) break
    out.push(q); n += open(q).length
  }
  return out
}

const names = (list: readonly { n: number }[]) => `quest${list.length > 1 ? "s" : ""} ${new Intl.ListFormat("en").format(list.map(q => `${q.n}`))}`
export const leftTitle = (from: readonly { n: number }[]) => `Small things left from ${names(from)}`
export const leftGoal = (from: readonly Pick<Quest, "n" | "title" | "findings">[]) =>
  from.map(q => `Small things left from quest ${q.n} ("${q.title}"):\n${open(q).map(f => `- ${f.text}`).join("\n")}`).join("\n\n")
export const leftWords = (from: readonly Pick<Quest, "findings">[]) => from.flatMap(q => open(q).map(f => f.text))
