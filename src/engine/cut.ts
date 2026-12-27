/** A wish that is too big is cut into several quests, and what is left of one becomes the next. */
import type { QuestDecision } from "../quest-decision.ts"
import { questName } from "../member-privacy.ts"
import { isOpenQuest } from "../absent.ts"
import { deferred, extend, replayedMove, uniqueItems, type Deferred } from "../deferred.ts"
import { canCut, isRestTitle, orderShifts, splitChatMessage, type ParsedSplit } from "../campaign.ts"
import { setField, speak } from "../leaders.ts"
import { unchangedScope } from "../proof-scope.ts"
import { all, get, newId, save } from "../store.ts"
import type { Project, Quest, Run } from "../types.ts"
import { leftGoal, leftTitle, leftWords, makesNone, takenBy, type Pick_ } from "../leftovers.ts"
import { type Kept, clean, list, texts, fresh, sameNums, tasksOf, unchanged } from "./kept.ts"
import { writeQuest, move, closeWait } from "./record.ts"
import { about } from "./say.ts"
import { settle } from "./threads.ts"
import { post } from "./orders.ts"
import type { Plan } from "./plan.ts"
import { canAutoCut, nextQuest } from "./hour.ts"

/** The open quest that this one is the rest of. Without its code there is nothing to go on with, whatever anybody presses. */
export const restOf = (q: Quest): Kept | undefined => (all("quest") as Kept[]).find(o => o.project === q.project && o.rest?.quest === q.n && isOpenQuest(o))

/** True when this quest is a "Rest of quest" follow-up, even after its parent is delivered or stopped. */
export const isRestChild = (q: Pick<Quest, "project" | "n" | "title">): boolean =>
  isRestTitle(q.title) || (all("quest") as Kept[]).some(o => o.project === q.project && o.rest?.quest === q.n)

export const campaignSiblings = (q: Quest) =>
  q.campaign ? all("quest").filter(o => o.project === q.project && o.id !== q.id && o.campaign?.id === q.campaign!.id) : []

/** Cuts a quest into 2–5 campaign parts synchronously (crash-safe: creates other parts first, updates original last). */
export function applySplit(p: Project, now: Kept, r: Run, a: Plan, split: ParsedSplit): boolean {
  // The plan belongs to this exact stored revision and Leader turn.
  if (now.project !== p.id || fresh(now) !== now || get("project", p.id)?.archived) return false
  if (now.state !== "planning" || !now.leader || now.leader.ended || !unchanged(now.leader, r)) return false
  const doneCount = tasksOf(now).filter(t => t.state === "done").length
  if (now.reviewOnly || !canCut({ ...now, isRest: isRestChild(now) }, doneCount)) return false
  const projectQuests = all("quest").filter(o => o.project === p.id) as Kept[]
  const existingSiblings = projectQuests.filter(o => o.id !== now.id && o.part?.from === now.id)
  const existingCamp = now.campaign ?? existingSiblings.find(o => o.campaign)?.campaign
  const campId = existingCamp?.id ?? newId()
  const campName = existingCamp?.name ?? split.campaign
  const baseOrder = now.campaign?.order ?? 1

  // Check the whole list before moving even the first sibling.
  const shifts: Quest[] = []
  if (now.campaign) {
    for (const s of orderShifts(projectQuests, campId, baseOrder, split.parts.length, now.id)) {
      const target = get("quest", s.id)
      if (!target || target.project !== p.id || target.campaign?.id !== campId) return false
      shifts.push({ ...target, campaign: { ...target.campaign, order: s.order } })
    }
  }
  for (const target of shifts) save("quest", target)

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
  if (!next) return false

  if (next.hero) setField(next.hero, a.field)
  for (const m of list(a.tavern, 4)) {
    const text = clean(typeof m === "string" ? m : m?.text, 600)
    if (text && next.hero) speak(p.id, { quest: next.id, from: next.hero, kind: "leader", text })
  }
  void settle(r)
  const msg = splitChatMessage(campName, chatParts)
  about(next, "cut", msg, `${campId}:${allPartNums.join(",")}`, 0)
  return true
}

/** One quest out of what these left over. */
export function makeLeft(p: Project, from: Pick_<Kept>[], creator?: string, decision?: QuestDecision) {
  if (decision && from.some(({ q }) => fresh(q) !== q || q.project !== p.id || q.laterQuest !== undefined)) return
  const made = post(p, { title: leftTitle(from), goal: leftGoal(from, questName), words: leftWords(from), by: from[0]!.q.by, hero: from[0]!.q.hero }, creator)
  for (const [i, { q, found }] of from.entries()) {
    const now = fresh(q) ?? q
    writeQuest(now, takenBy(now, found, made.n), ...(decision && i === 0 ? [{ what: "decision" as const, decision }] : []))
  }
}

export function readCut(q: Kept, a: Plan): Deferred | undefined {
  const rest = clean(a.rest, 8_001), wait = clean(a.restWait, 1_001)
  if (rest.length > 8_000 || !/^\S[\s\S]*True when done:\s*\S/i.test(rest) ||
      typeof a.restWait !== "string" || wait.length > 1_000 || !Array.isArray(a.movedFindings)) return
  if (replayedMove(q, rest, wait, a.movedFindings)) return { items: [rest], moved: [], wait }
  const open = new Set(q.findings?.filter(f => f.open && f.weight === "must").map(f => f.n))
  const moved: number[] = []
  for (const n of a.movedFindings) {
    if (!open.delete(n)) return
    moved.push(n)
  }
  return { items: [rest], moved, wait }
}

export function applyCut(p: Project, q: Kept, cut: Deferred, done: string[]) {
  const now = fresh(q)
  if (!now || now.project !== p.id) return
  const link = now.rest?.quest
  const page = makesNone(now) || now.rest?.pageOnly
  if (!page && link === undefined && !canAutoCut(now)) return
  const linked = link === undefined ? undefined
    : all("quest").find(o => o.project === p.id && o.id !== now.id && o.n === link)
  const existing = !page && linked && isOpenQuest(linked) ? linked : undefined
  const child = !page && link === undefined ? nextQuest(p, now, uniqueItems(cut.items), done) : existing
  const { parent, notice, added, newWait } = deferred(now, cut, child, linked)
  if (!notice && !cut.moved.length && (!child || child.after?.includes(now.n))) return child
  if (child) save("quest", extend(child, now.n, existing ? added : undefined, newWait))
  // What is required stays as it was. An accepted smaller plan puts its own scope over this.
  const kept = { ...parent, scope: now.scope ?? unchangedScope() }
  if (notice) writeQuest(now, kept, { what: "step", step: "cut", why: notice })
  else writeQuest(now, kept)
  return child
}
