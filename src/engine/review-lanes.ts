/** Step 4, side by side: Angels that check a part of the review while the Angel of the quest checks the rest. Only free room is used. */
import { FLASH_CORRECTION, FLASH_REVIEW_MINUTES, FLASH_REVIEW_NOW } from "../angel-review.ts"
import { unheard } from "../ask.ts"
import { HOUR } from "../clock.ts"
import { candidate } from "../ichor-review-proof.ts"
import { needsIchorTypecheck } from "../ichor-typecheck.ts"
import { isFlash } from "../model-sets.ts"
import * as prompts from "../prompts.ts"
import { isMultiRepoQuest, questTouchedRepos } from "../repos.ts"
import { type Lane, lanesOf } from "../review-lanes.ts"
import { all, get, save } from "../store.ts"
import { limitHit } from "../models.ts"
import * as t3 from "../t3.ts"
import type { Project, Run } from "../types.ts"
import { applyFindings, readMissingAsked, readRawFindings } from "./findings.ts"
import { flashAnswered, flashFindings } from "./flash-verdict.ts"
import { type Kept, fresh, hash, message, tasksOf } from "./kept.ts"
import { withThread } from "./record.ts"
import { addLate, sendBack } from "./review-back.ts"
import { reviewed } from "./review-scope.ts"
import { covers, laneAnswer, REVIEWERS_MOST, type Share, shares, shareText } from "./review-split.ts"
import { halt, over, patientAnswer, runSince, tellRun } from "./threads.ts"

/** How many Angels share one review. One turns it off; a trial compares both. */
export const laneLimit = { most: REVIEWERS_MOST }

/** The same version, round and added work. For Ichor itself also the same proof. */
export function laneKey(p: Project, q: Kept): string | undefined {
  if (!q.commit) return
  if (needsIchorTypecheck(p)) return candidate(q)
  return JSON.stringify([q.id, q.round, q.commit, q.reviewTask, q.repos && Object.entries(q.repos).map(([id, r]) => [id, r.commit]).sort()])
}

/** What to divide. A short look, a look at a join and a second try at the same commit stay with one Angel. */
export function divide(p: Project, q: Kept): Share[] {
  const wishes = prompts.wishesOf(q), whole = [{ wishes: wishes.map(w => w.n) }]
  if (q.small || q.passed || q.voiceLaunch || q.lanesOff === q.commit || q.turn?.with?.length) return whole
  const multi = isMultiRepoQuest(p, tasksOf(q), q)
  const seen = new Set(multi ? [] : wishes.filter(w => q.reviewed?.seen.some(s => s.wish === hash(w.text))).map(w => w.n))
  const repos = multi ? questTouchedRepos(p, tasksOf(q), q).sort((a, b) => Number(!!b.primary) - Number(!!a.primary)).map(r => r.id) : []
  return shares(wishes, seen, repos, laneLimit.most)
}

/** Starts all shares but the first at once, and says which of them run. A share without room goes back to the Angel of the quest. */
export async function startLanes(p: Project, q: Kept, others: Share[], start: (s: Share, n: number, text: string) => Promise<Run | { wait: string }>): Promise<Share[]> {
  const key = laneKey(p, q), here = mine(p, fresh(q) ?? q)
  // Only the Angel of the quest was replaced. What the others saw of this version, or still look at, stays.
  if (here.length) {
    const now = fresh(q)!
    save("quest", { ...now, lanes: now.lanes!.map(l => l.state === "failed" ? { ...l, taken: true } : l) } as Kept)
    return here.filter(l => l.state !== "failed").map(l => ({ wishes: l.wishes, ...(l.repo && { repo: l.repo }) }))
  }
  stopLanes(q)
  if (!key || !others.length) return []
  const got = await Promise.all(others.map(async (s, i) => {
    try {
      const run = await start(s, i + 1, shareText(s))
      if ("wait" in run) return
      const now = fresh(q)
      if (!now || now.state !== "judging" || now.judge || get("project", p.id)?.archived || laneKey(p, now) !== key) { void t3.retireReview(run); return }
      const lane: Lane = { ...s, run, key, commit: q.commit!, round: q.round, reviewTask: q.reviewTask, state: "busy" }
      save("quest", { ...now, lanes: [...(now.lanes ?? []), lane], threads: withThread(now, run.thread) } as Kept)
      return s
    } catch (e) {
      console.warn(`Quest ${q.n}: a parallel check did not start:`, message(e))
      return
    }
  }))
  return got.filter(s => s !== undefined)
}

const live = (q: Kept) => lanesOf(q).some(l => !l.run.ended)

/** Ends what still checks. Nothing of it counts any more, so its wishes are looked at anew. */
export function stopLanes(q: Kept) {
  const now = fresh(q)
  if (!now?.lanes) return
  const busy = now.lanes.filter(l => !l.run.ended)
  save("quest", { ...now, lanes: now.lanes.map(l => l.run.ended ? { ...l, taken: true } : { ...l, state: "failed", taken: true, why: "The version changed.", run: over(l.run) }) } as Kept)
  for (const l of busy) void t3.retireReview(l.run)
}

const mine = (p: Project, q: Kept) => { const key = laneKey(p, q); return lanesOf(q).filter(l => !l.taken && l.key === key) }

/** What the Angel of the quest has to wait for, may count on, and what nobody saw. */
export function laneResults(p: Project, q: Kept) {
  const lanes = mine(p, q)
  return {
    busy: lanes.some(l => l.state === "busy"),
    /** The threads of these answers. One that ends later is not among them and still has to be heard. */
    used: new Set(lanes.filter(l => l.state === "done").map(l => l.run.thread)),
    answers: lanes.flatMap(l => l.state === "done" && l.answer ? [l.answer] : []),
    lost: lanes.some(l => l.state === "failed"),
  }
}

const findingsOf = (l: Lane) => {
  const a = l.answer!
  return (isFlash(l.run.model) ? flashFindings(a) : [...readRawFindings(a), ...readMissingAsked(a.asked)]) ?? []
}

/** One of them saw a blocker that no repair has yet. No new Angel is needed for that. */
export const blockerWaits = (p: Project, q: Kept) => mine(p, q).some(l => l.state === "done" && findingsOf(l).some(f => f.weight === "must"))

/** The repairs are done, but a blocker that came in last has no task yet. */
export const lateBlocker = (p: Project, q: Kept) => lanesOf(q).some(l => l.state === "done" && !l.taken && laneCounts(p, q, l) && findingsOf(l).some(f => f.weight === "must"))

/** Only what this review of this version found may still change the quest: while it is judged, or while its own repair runs. */
export function laneCounts(p: Project, q: Kept, l: Lane): boolean {
  if (p.archived || l.reviewTask !== q.reviewTask) return false
  if (q.state === "judging") return l.key === laneKey(p, q)
  return q.state === "working" && q.round === l.round + 1 && q.reviewed?.commit === l.commit
}

const change = (id: string, thread: string, to: Partial<Lane>) => {
  const q = get("quest", id) as Kept | undefined
  if (!q?.lanes?.some(l => l.run.thread === thread && !l.taken)) return
  return save("quest", { ...q, lanes: q.lanes.map(l => l.run.thread === thread ? { ...l, ...to } : l) } as Kept) as Kept
}

/** Every quest with parallel checks, whatever step it is in: a stopped or changed quest ends them here. */
export function laneTick(once: (key: string, f: () => unknown) => void) {
  for (const q of all("quest") as Kept[]) {
    if (!q.lanes?.some(l => !l.run.ended || (!l.taken && l.state === "done"))) continue
    once(`lanes ${q.id}`, () => stepLanes(q.id))
  }
}

export async function stepLanes(id: string) {
  const q = get("quest", id) as Kept | undefined, p = q && get("project", q.project)
  if (!q?.lanes) return
  if (q.state === "paused" && !p?.archived) return
  if (!p || q.lanes.some(l => !l.taken && !laneCounts(p, q, l))) {
    if (live(q) || q.lanes.some(l => !l.taken)) stopLanes(q)
    return
  }
  await Promise.all(q.lanes.filter(l => l.state === "busy" && !l.run.ended).map(l => look(p, q, l)))
  await use(p, id)
}

async function look(p: Project, q: Kept, l: Lane) {
  const r = l.run, flash = isFlash(r.model)
  const current = () => { const now = fresh(q); return !!now && laneCounts(get("project", p.id) ?? p, now, l) && !!now.lanes?.some(x => x.run.thread === r.thread && x.run.started === r.started && x.state === "busy") }
  const keep = (next: Run) => current() && !!change(q.id, r.thread, { run: next })
  const seen = await patientAnswer(r, {
    flashReview: flash, requireFresh: true, correctionGuard: current,
    followUp: flash ? FLASH_CORRECTION : undefined,
    answer: text => { const a = t3.answer<Record<string, unknown>>(text); return !!a && (flash ? flashAnswered(a, false) : typeof a.passed === "boolean") },
    keep,
  })
  if (!current()) return
  if (seen.state === "busy") {
    const most = flash ? FLASH_REVIEW_MINUTES * 60_000 : HOUR.angel
    const spent = Date.now() - runSince(r)
    if (spent <= most) return
    if (!l.told) {
      change(q.id, r.thread, { told: true })
      await tellRun(r, () => flash ? FLASH_REVIEW_NOW : prompts.LOOK_NOW, next => { keep(next) }, { guardAsk: "judge", guard: current })
        .catch(e => console.warn(`Quest ${q.n}: a parallel check was not asked for its answer:`, message(e)))
    } else if (spent > 2 * most || r.seenCount !== undefined) {
      change(q.id, r.thread, { state: "failed", why: "It took too long.", run: over(r) })
      void halt(r)
    }
    return
  }
  const raw = seen.state === "done" && !limitHit(seen) ? t3.answer<Record<string, unknown>>(seen.text) : undefined
  const answer = raw && laneAnswer(raw), run = over(r, seen.link)
  const found = answer && findingsOf({ ...l, answer })
  const must = found?.some(f => f.weight === "must")
  // A pass that leaves a wish out is no pass, and a refusal must say what failed.
  const good = !!answer && (must || (answer.passed && covers(l, answer)))
  change(q.id, r.thread, good ? { state: "done", answer, run } : { state: "failed", why: "It gave no usable answer.", run })
  if (seen.state !== "done") void t3.retireReview(r)
}

const seenAt = (l: Lane, wishes: ReturnType<typeof prompts.wishesOf>) => (q: Kept): Partial<Kept> => {
  const rows = (l.answer?.asked as { of?: number; there?: boolean; saw?: string; proof?: unknown }[] ?? [])
    .filter(r => r?.there === true && typeof r.of === "number" && !l.repo)
    .map(r => ({ of: r.of!, what: "", there: true, saw: String(r.saw ?? ""), proofs: Array.isArray(r.proof) ? r.proof.filter((x): x is string => typeof x === "string" && !!q.proofs?.some(pr => pr.id === x)) : [] }))
  const more = reviewed({ ...q, commit: l.commit, round: l.round }, wishes, rows)
  if (!more || q.reviewed?.commit !== l.commit) return more ? { reviewed: more } : {}
  return { reviewed: { ...q.reviewed, seen: [...q.reviewed.seen, ...more.seen.filter(s => !q.reviewed!.seen.some(o => o.wish === s.wish))] } }
}

/** A blocker starts its repair at once. The others go on looking at the version that they have. */
async function use(p: Project, id: string) {
  for (;;) {
    const q = get("quest", id) as Kept | undefined
    const l = q?.lanes?.find(x => x.state === "done" && !x.taken && laneCounts(p, q, x))
    if (!q || !l) return
    const raw = findingsOf(l), wishes = prompts.wishesOf(q)
    const take = (now: Kept): Partial<Kept> => ({ lanes: now.lanes?.map(x => x.run.thread === l.run.thread ? { ...x, taken: true } : x), ...seenAt(l, wishes)(now) })
    const current = (state: Kept["state"]) => () => {
      const now = get("quest", id) as Kept | undefined, project = get("project", p.id)
      return now?.state === state && project && laneCounts(project, now, l) && now.lanes?.some(x => x.run.thread === l.run.thread && !x.taken) ? now : undefined
    }
    if (q.state === "working") { if (!await addLate(p, q, raw, l.round, take, current("working"))) return; continue }
    // A pass waits for the Angel of the quest. So does everything while it talks with the owner.
    const ready = lanesOf(q).find(x => x.state === "done" && !x.taken && findingsOf(x).some(f => f.weight === "must"))
    if (!ready || q.questions?.some(x => x.state === "open") || (q.judge && (q.judge.ended || unheard(q, q.judge).length))) return
    if (!await early(p, q, ready)) return
  }
}

/** The Angel of the quest is still looking: it goes on as one of the others, and the repair begins. */
async function early(p: Project, q: Kept, l: Lane) {
  const wishes = prompts.wishesOf(q), lead = q.judge
  // The lead has not answered yet, so no earlier blocker is closed by this.
  const applied = applyFindings(q.findings, findingsOf(l), q.round, new Set(), false)
  if (!applied.musts.length) return false
  const others = new Set(lanesOf(q).filter(x => !x.taken && !x.repo).flatMap(x => x.wishes))
  const multi = lanesOf(q).some(x => x.repo)
  const note = (now: Kept): Partial<Kept> => ({
    ...seenAt(l, wishes)(now),
    lanes: [
      ...lanesOf(now).map(x => x.run.thread === l.run.thread ? { ...x, taken: true } : x),
      ...(lead ? [{ wishes: wishes.map(w => w.n).filter(n => multi || !others.has(n)), ...(multi && { repo: "the rest" }), run: lead, key: l.key, commit: l.commit, round: l.round, reviewTask: l.reviewTask, state: "busy" as const }] : []),
    ],
  })
  return sendBack(p, q, applied, l.run, q.asked, note, () => {
    const now = fresh(q), project = get("project", p.id)
    return now?.state === "judging" && project && !project.archived && now.judge?.thread === lead?.thread && now.judge?.started === lead?.started && !now.judge?.ended &&
      laneCounts(project, now, l) && now.lanes?.some(x => x.run.thread === l.run.thread && !x.taken) && !(now.judge && unheard(now, now.judge).length) ? now : undefined
  })
}
