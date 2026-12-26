/** A wish that is too big is cut into several quests, and what is left of one becomes the next. */
import { isOpenQuest } from "../absent.ts"
import { orderShifts, splitChatMessage, type ParsedSplit } from "../campaign.ts"
import { setField, speak } from "../leaders.ts"
import * as prompts from "../prompts.ts"
import { all, get, newId, save } from "../store.ts"
import type { Project, Quest, Run } from "../types.ts"
import { collect, leftGoal, leftTitle, leftWords, makesNone, takenBy, type Pick_ } from "../leftovers.ts"
import { type Kept, clean, list, texts, fresh, sameNums } from "./kept.ts"
import { writeQuest, move, closeWait } from "./record.ts"
import { oneLine, about } from "./say.ts"
import { settle } from "./threads.ts"
import { post } from "./orders.ts"
import type { Plan } from "./plan.ts"
import { nextQuest } from "./hour.ts"

/** The open quest that this one is the rest of. Without its code there is nothing to go on with, whatever anybody presses. */
export const restOf = (q: Quest): Kept | undefined => (all("quest") as Kept[]).find(o => o.project === q.project && o.rest?.quest === q.n && isOpenQuest(o))

export const campaignSiblings = (q: Quest) =>
  q.campaign ? all("quest").filter(o => o.project === q.project && o.id !== q.id && o.campaign?.id === q.campaign!.id) : []

/** Cuts a quest into 2–5 campaign parts synchronously (crash-safe: creates other parts first, updates original last). */
export function applySplit(p: Project, now: Kept, r: Run, a: Plan, split: ParsedSplit) {
  const projectQuests = all("quest").filter(o => o.project === p.id) as Kept[]
  const existingSiblings = projectQuests.filter(o => o.id !== now.id && o.part?.from === now.id)
  const existingCamp = now.campaign ?? existingSiblings.find(o => o.campaign)?.campaign
  const campId = existingCamp?.id ?? newId()
  const campName = existingCamp?.name ?? split.campaign
  const baseOrder = now.campaign?.order ?? 1

  if (now.campaign) {
    for (const s of orderShifts(projectQuests, campId, baseOrder, split.parts.length, now.id)) {
      const target = get("quest", s.id) as Kept | undefined
      if (target?.campaign) save("quest", { ...target, campaign: { ...target.campaign, order: s.order } } as Kept)
    }
  }

  const wholePart = { from: now.id, goal: now.goal, words: now.words?.length ?? 0 }
  const numByPos = new Map<number, number>([[1, now.n]])
  const createdIds = new Set<string>()
  const chatParts: { n: number; title: string; after: number[] }[] = [
    { n: now.n, title: split.parts[0]!.title, after: [] },
  ]

  for (let i = 1; i < split.parts.length; i++) {
    const entry = split.parts[i]!
    const order = baseOrder + i
    const translatedAfter = entry.after
      .map(depPos => numByPos.get(depPos))
      .filter((n): n is number => n !== undefined)
    const existingPart = all("quest").find(
      o => o.project === p.id && o.id !== now.id && o.part?.from === now.id && o.campaign?.order === order,
    )
    const made = existingPart ?? post(p, {
      title: entry.title,
      goal: entry.goal,
      words: now.words ? [...now.words] : undefined,
      media: now.media ? [...now.media] : undefined,
      by: now.by,
      notes: now.notes ? [...now.notes] : undefined,
      campaign: { id: campId, name: campName, order },
      after: translatedAfter.length ? translatedAfter : undefined,
      part: wholePart,
    })
    numByPos.set(entry.n, made.n)
    createdIds.add(made.id)
    chatParts.push({ n: made.n, title: entry.title, after: translatedAfter })
  }

  const allPartNums = [...numByPos.values()]
  for (const o of all("quest") as Kept[]) {
    if (o.project !== p.id || o.id === now.id || createdIds.has(o.id) || o.part?.from === now.id) continue
    if (!isOpenQuest(o) || !o.after?.includes(now.n)) continue
    const nextAfter = [...new Set([...o.after, ...allPartNums])].sort((a, b) => a - b)
    if (!sameNums(o.after, nextAfter)) save("quest", { ...o, after: nextAfter } as Kept)
  }

  const first = split.parts[0]!
  const next = move(now, {
    title: first.title,
    goal: first.goal,
    campaign: { id: campId, name: campName, order: baseOrder },
    part: wholePart,
    state: "planning",
    leader: undefined,
    plan: undefined,
    files: undefined,
    cutAsked: undefined,
    absentAsked: undefined,
    helped: texts(a.helped, 8, 60),
    tries: 0,
    why: undefined,
  }, ...closeWait(now), { what: "step", step: "branch" })
  if (!next) return

  if (next.hero) setField(next.hero, a.field)
  for (const m of list(a.tavern, 4)) {
    const text = clean(typeof m === "string" ? m : m?.text, 600)
    if (text && next.hero) speak(p.id, { quest: next.id, from: next.hero, kind: "leader", text })
  }
  void settle(r)
  const msg = splitChatMessage(campName, chatParts)
  about(next, "cut", msg, `${campId}:${allPartNums.join(",")}`, 0)
}

/** One quest out of what these left over. */
export function makeLeft(p: Project, from: Pick_<Kept>[]) {
  const made = post(p, { title: leftTitle(from), goal: leftGoal(from), words: leftWords(from), by: from[0]!.q.by, hero: from[0]!.q.hero })
  for (const { q, found } of from) { const now = (fresh(q) ?? q) as Kept; save("quest", { ...now, ...takenBy(now, found, made.n) } as Kept) }
}

/** Every few hours what the Angels left over becomes one quest. */
export function leftTick(p: Project) {
  const from = collect((all("quest") as Kept[]).filter(q => q.project === p.id))
  if (from.length) makeLeft(p, from)
}

export type Cut = { rest: string; moved: number[]; wait: string }

export function readCut(q: Kept, a: Plan): Cut | undefined {
  const rest = clean(a.rest, 8_001), wait = clean(a.restWait, 1_001)
  if (rest.length > 8_000 || !/^\S[\s\S]*True when done:\s*\S/i.test(rest) ||
      typeof a.restWait !== "string" || wait.length > 1_000 || !Array.isArray(a.movedFindings)) return
  const open = new Set(q.findings?.filter(f => f.open && f.weight === "must").map(f => f.n))
  const moved: number[] = []
  for (const n of a.movedFindings) {
    if (!open.delete(n)) return
    moved.push(n)
  }
  return { rest, moved, wait }
}

export function applyCut(p: Project, q: Kept, cut: Cut, done: string[]) {
  const pageOnly = makesNone(q)
  const previous = q.rest
  const what = previous?.quest || previous?.pageOnly ? previous.what : []
  const added = !what.some(w => oneLine(w) === oneLine(cut.rest))
  const rest: prompts.Rest = {
    what: added ? [...what, cut.rest] : what,
    omitted: previous?.quest || previous?.pageOnly ? previous.omitted : previous?.what,
    movedFindings: [...new Set([...(previous?.movedFindings ?? []), ...cut.moved])],
  }
  if (pageOnly) {
    rest.pageOnly = true
    if (added) leaveOver(q, [cut.rest + (cut.wait ? `\nResume when: ${cut.wait}` : "")])
  } else {
    const child = previous?.quest === undefined
      ? nextQuest(p, q, [cut.rest], done)
      : all("quest").find(o => o.project === p.id && o.n === previous.quest && isOpenQuest(o))
    if (!child) return false
    rest.quest = child.n
    const goal = previous?.quest && added ? `Additional work:\n${cut.rest}\n\n${child.goal}` : child.goal
    const reason = `Resume when: ${cut.wait}`
    const prior = child.state === "paused" ? child.why : undefined
    const why = !prior ? reason : prior.includes(reason) ? prior : `${prior}\n${reason}`
    save("quest", { ...child, goal, after: [...new Set([...(child.after ?? []), q.n])],
      ...(cut.wait && { state: "paused" as const, before: "posted" as const, why }) })
  }
  const now = fresh(q) ?? q
  const remaining = now.left?.findings.filter(n => !cut.moved.includes(n))
  writeQuest(now, {
    rest,
    findings: now.findings?.map(f => cut.moved.includes(f.n) ? { ...f, open: false } : f),
    left: remaining?.length ? { ...now.left, findings: remaining } : undefined,
  })
  return true
}

// --- The hour ---

/** What a quest made of leftovers leaves over itself stands on its page, and becomes a quest only when the owner wants it. */
export function leaveOver(q: Kept, left: string[]) {
  const now = fresh(q) ?? q, n = Math.max(0, ...(now.findings ?? []).map(f => f.n))
  save("quest", { ...now, findings: [...(now.findings ?? []), ...left.map((text, i) => ({ n: n + 1 + i, text: clean(text, 10_000), weight: "later" as const, rounds: [now.round], open: true }))] } as Kept)
}
