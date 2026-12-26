/**
 * Small things that the Angels found and that stop nobody. They stay on the page of the quest where they were found. Every few hours, when there
 * is room, Ichor makes ONE quest out of at most five of them. On 26 December 2026 they had become 104 quests in nine hours: each lot was cut
 * into a row, and five of them wanted the same lighter first page. What such a quest leaves over itself waits for the owner. Pure, no store.
 */
import { meanings } from "./near.ts"
import type { Finding, Quest } from "./types.ts"

export const LEFT = { /** So long after the last one the next one is made. */ everyMs: 3 * 60 * 60_000, /** Leftovers in one quest, a task each at most. */ most: 5, /** With more quests open than this none is made. */ open: 10 }

const OURS = /^(?:Rest of quest \d+: )*Small things left from quests? /, REPAIR = /^(?:Rest of quest \d+: )*(?:Repair what the whole check found|The whole check of the repository fails)/
type Named = Pick<Quest, "title"> & Partial<Pick<Quest, "part">>
const from = (q: Named, what: RegExp) => what.test(q.title) || what.test(q.part?.goal ?? "")
/** Made by Ichor out of leftovers, or cut from such a quest: it comes last in every line, behind each wish of a person. */
export const isLeftover = (q: Named) => from(q, OURS)
/** What these leave over becomes no quest by itself. */
export const makesNone = (q: Named) => isLeftover(q) || from(q, REPAIR)

/** Begins what only shows once people use it, or on real days. It stands on the page of the quest, and no other quest can do anything about it. */
export const AFTER_LIVE = "After live:"
const open = (q: Pick<Quest, "findings">) => (q.findings ?? []).filter(f => f.weight === "later" && f.open && f.quest === undefined && !f.text.startsWith(AFTER_LIVE))

/** Only measuring, wording or tidying of tests: it stays on the list, and becomes a quest only when the owner wants it. */
export const tidying = (text: string) => {
  const files = text.match(/\b(?:src|deploy|docs)\/[\w./-]+|\bREADME\b/g) ?? []
  if (files.length && files.every(f => /^(?:deploy|docs)\/|^README/.test(f))) return true
  if (files.some(f => f.startsWith("src/"))) return false
  return /\b(?:wording|reword|rephrase|typo|flaky|intermittent\w*|(?:phone|browser|keyboard) audit|keyboard reported|measure again|not measured)\b/i.test(text)
}
/** The same matter in other words. Numbers say nothing: the same page was weighed five times with five results. */
export const alike = (a: string, b: string) => {
  const x = meanings(a), y = meanings(b), small = x.size < y.size ? x : y, large = small === x ? y : x
  return small.size >= 4 && [...small].filter(w => large.has(w)).length / small.size >= (small.size < 8 ? 0.6 : 0.45)
}
/** What a quest is about, matter by matter: a long goal as one text shares words with everything. */
const matters = (q: Pick<Quest, "title" | "goal">) => [q.title, ...q.goal.split(/\n+/).filter(l => l.length > 40).slice(0, 30)]

type Source = Pick<Quest, "n" | "title" | "goal" | "state" | "at" | "ended" | "findings" | "laterQuest" | "part"> & { began?: number }
export type Pick_<T> = { q: T; found: Finding[] }
const over = (q: Pick<Quest, "state">) => q.state === "delivered" || q.state === "stopped"
/** What of the quests of one workspace becomes the next quest now, or nothing. */
export function collect<T extends Source>(quests: readonly T[], now = Date.now()): Pick_<T>[] {
  const running = quests.filter(q => !over(q))
  if (running.length > LEFT.open || running.some(q => !isLeftover(q) && ["posted", "planning", "working"].includes(q.state) && q.began === undefined)) return []
  const made = quests.filter(isLeftover)
  if (made.some(q => !over(q)) || made.some(q => now - q.at < LEFT.everyMs)) return []
  const out: Pick_<T>[] = [], taken: string[] = []
  for (const q of quests.filter(q => q.state === "delivered" && q.laterQuest === undefined && !makesNone(q) && now - (q.ended ?? 0) < 7 * 86_400_000).sort((a, b) => a.n - b.n)) {
    // What is open wants it already, or something after it has done it.
    const others = quests.filter(o => o !== q && o.state !== "stopped" && (!over(o) || (o.ended ?? 0) > (q.ended ?? 0))).flatMap(matters)
    for (const f of open(q)) {
      if (taken.length >= LEFT.most) return out
      if (tidying(f.text) || taken.some(t => alike(t, f.text)) || others.some(t => alike(t, f.text))) continue
      taken.push(f.text)
      const there = out.find(x => x.q === q)
      if (there) there.found.push(f); else out.push({ q, found: [f] })
    }
  }
  return out
}
/** All that one quest left over, for the button on its page. */
export const allOf = <T extends Pick<Quest, "findings">>(q: T): Pick_<T>[] => { const found = open(q); return found.length ? [{ q, found }] : [] }

const names = (list: readonly number[]) => `quest${list.length > 1 ? "s" : ""} ${new Intl.ListFormat("en").format(list.map(String))}`
export const leftTitle = (list: readonly Pick_<{ n: number }>[]) => `Small things left from ${names(list.map(x => x.q.n))}`
/** The historical stopped fallback used the folded first 80 characters before post trimmed the title. */
export const stopped = /\n\nQuest (\d+)(?: \("[\s\S]{0,120}"\))? wanted this and was stopped\.$/
export function fallbackMessage(q: Quest) {
  const base = q.wish ?? q.goal
  const end = stopped.exec(base)
  if (!end && !q.notes?.length && !base.startsWith("To-do [")) return
  const message = end ? base.slice(0, end.index) : base
  if (q.title === message.replace(/\s+/g, " ").slice(0, 80).trim()) return message
}
const sourceName = (q: Quest) => fallbackMessage(q) === undefined ? `quest ${q.n} ("${q.title}")` : `quest ${q.n}`
export const leftGoal = (list: readonly Pick_<Quest>[], name = sourceName) =>
  `${list.map(x => `Small things left from ${name(x.q)}:\n${x.found.map(f => `- ${f.text}`).join("\n")}`).join("\n\n")}\n\nThis is one quest with at most five tasks. Do not cut it into several quests.`
export const leftWords = (list: readonly Pick_<unknown>[]) => list.flatMap(x => x.found.map(f => f.text))
/** The findings of a quest after these became quest `n`, and whether any is left for another time. */
export const takenBy = (q: Pick<Quest, "findings">, found: readonly Finding[], n: number) => {
  const findings = q.findings?.map(f => found.some(x => x.n === f.n) ? { ...f, quest: n } : f)
  return { findings, ...(!open({ findings }).length && { laterQuest: n }) }
}
