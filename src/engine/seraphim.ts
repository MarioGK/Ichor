/** Step 4, side by side: the queue of checks that Seraphim work off while the Angel of the quest leads. Only free room is used. */
import { FLASH_BRANCH, FLASH_CORRECTION, FLASH_REVIEW_MINUTES, FLASH_REVIEW_NOW } from "../angel-review.ts"
import { unheard } from "../ask.ts"
import { HOUR } from "../clock.ts"
import { git } from "../git.ts"
import { candidate } from "../ichor-review-proof.ts"
import { needsIchorTypecheck } from "../ichor-typecheck.ts"
import { isFlash } from "../model-sets.ts"
import { limitHit } from "../models.ts"
import * as prompts from "../prompts.ts"
import { isMultiRepoQuest, questTouchedRepos } from "../repos.ts"
import { areaOf, readNumstat } from "../review-risk.ts"
import { type Check, type CheckAnswer, endReview, type Review, reviewCommits, reviewOf } from "../seraphim.ts"
import { all, get, save } from "../store.ts"
import * as t3 from "../t3.ts"
import type { Project, Quest, Run } from "../types.ts"
import { applyFindings, readMissingAsked, readRawFindings } from "./findings.ts"
import { flashAnswered, flashFindings } from "./flash-verdict.ts"
import { type Kept, branchOf, clean, fresh, message, tasksOf } from "./kept.ts"
import { FETCH_COMMIT } from "./part-join.ts"
import { repoStateOf } from "./quest-repos.ts"
import { withThread } from "./record.ts"
import { addLate, sendBack } from "./review-back.ts"
import { reviewBase, reviewPrompt, reviewProofs } from "./review-prompt.ts"
import { reviewed, reviewScope, verifiedObservations, type Reviewed } from "./review-scope.ts"
import { answersCheck, CHECKS_MOST, leadText, nextText, plan, readCheck, seraphText, verdictText } from "./seraph-plan.ts"
import { agent, groupReview, halt, over, patientAnswer, runSince, tellRun } from "./threads.ts"

/** So often a start with an unknown end is looked for again. */
const LAUNCHES = 3
/** After this the Angel does not wait for it any more. */
const UNKNOWN_MS = 10 * 60_000
/** How many checks a review may have, and how long a refused start waits. A trial compares both ends. */
export const seraphLimit = { most: CHECKS_MOST, againMs: 5_000 }

/** The same version, round and added work. For Ichor itself also the same proof. */
export function reviewKey(p: Project, q: Kept): string | undefined {
  if (!q.commit) return
  if (needsIchorTypecheck(p)) return candidate(q)
  return JSON.stringify([q.id, q.round, q.commit, q.reviewTask, reviewCommits(q)])
}

/** The review of exactly this version, with at least one check beside the Angel. */
export function liveReview(p: Project, q: Kept): Review | undefined {
  const r = reviewOf(q)
  return r && !r.over && r.checks.length && r.key === reviewKey(p, q) ? r : undefined
}

/** Only what this review of this version found may still change the quest: while it is judged, or while its own repair runs. */
export function reviewCounts(p: Project, q: Kept, r: Review): boolean {
  if (p.archived || r.over || r.reviewTask !== q.reviewTask) return false
  if (q.state === "judging") return r.key === reviewKey(p, q)
  return q.state === "working" && q.round === r.round + 1 && q.reviewed?.commit === r.commit
    && JSON.stringify(reviewCommits(q)) === JSON.stringify(r.commits)
}

// --- The plan ---

/** What changed since the base, and since the last review when that is still part of the branch. */
async function measure(p: Project, q: Kept) {
  const multi = isMultiRepoQuest(p, tasksOf(q), q)
  const repos = multi ? questTouchedRepos(p, tasksOf(q), q) : [undefined]
  const results = await Promise.allSettled(repos.map(async r => {
    const COMMIT = r ? repoStateOf(q, r).commit : q.commit
    if (!COMMIT) return
    const PRIOR = !multi && q.reviewed && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(q.reviewed.commit) ? q.reviewed.commit : ""
    const g = await git(p, `${FETCH_COMMIT}
base=$(git merge-base "origin/$MAIN" "$COMMIT") || exit 3
printf '@full\\0'
git diff --numstat -z --no-renames "$base" "$COMMIT" || exit 4
if [ -n "$PRIOR" ]; then
  if [ "$PRIOR" = "$COMMIT" ]; then
    printf '@same\\0'
  elif git merge-base --is-ancestor "$PRIOR" "$COMMIT" 2>/dev/null; then
    printf '@since\\0'
    git diff --numstat -z --no-renames "$PRIOR" "$COMMIT" || exit 5
  fi
fi
printf '@end'`, { COMMIT, PRIOR }, false, r)
    const marker = "@full\0", start = g.out.indexOf(marker), end = g.out.endsWith("\0@end") ? g.out.length - 4 : -1
    if (!g.ready || !g.ok || start < 0 || end < 0) return
    const body = g.out.slice(start + marker.length, end)
    const sinceMatch = /(?:^|\0)@since\0/.exec(body), sameMatch = /(?:^|\0)@same\0/.exec(body)
    const cut = sinceMatch ?? sameMatch
    const fullText = cut ? body.slice(0, cut.index + (cut[0].startsWith("\0") ? 1 : 0)) : body
    const sinceText = sinceMatch ? body.slice(sinceMatch.index + sinceMatch[0].length) : undefined
    return { full: readNumstat(fullText, r?.id), since: sinceText === undefined ? undefined : readNumstat(sinceText, r?.id), same: !!sameMatch }
  }))
  const got = results.map(result => result.status === "fulfilled" ? result.value : undefined)
  const missing = got.flatMap((g, i) => g ? [] : [repos[i]?.id ?? "the primary repository"])
  return { full: got.flatMap(g => g?.full ?? []), since: !multi ? got[0]?.since : undefined, same: !multi && !!got[0]?.same, measured: !multi ? !!got[0] : got.some(Boolean), missing }
}

/** Makes the plan of this review once and keeps it, also when the Angel is replaced. A short look and a look at a join have none. */
export async function openReview(p: Project, q: Kept): Promise<{ lead?: string }> {
  const key = reviewKey(p, q), had = liveReview(p, q)
  if (had) return { lead: leadText(had, had.notes ?? []) }
  stopReview(q)
  if (!key || q.small || q.passed || q.voiceLaunch || q.turn?.with?.length || seraphLimit.most < 1) return {}
  refused.delete(q.id)
  const { full, since, same, measured, missing } = await measure(p, q)
  const now = fresh(q)
  if (!now || now.state !== "judging" || now.judge || reviewKey(p, now) !== key) return {}
  const multi = isMultiRepoQuest(p, tasksOf(now), now), wishes = prompts.wishesOf(now)
  const applicable = !multi && !!now.reviewed && (same || since !== undefined)
  const last = applicable ? now.reviewed : undefined
  const delta = multi ? undefined : same ? [] : since
  const known = new Set<number>(last ? verifiedObservations(now, wishes).keys() : [])
  const done = new Set(last?.areas), fresh_ = new Set((delta ?? []).map(f => f.path))
  const made = plan({
    wishes, known, changed: delta ?? full, most: seraphLimit.most,
    // An area that no check finished last time is still open, also where the repair did not touch it.
    also: last ? full.filter(f => !fresh_.has(f.path) && !done.has(areaOf(f.path) ?? "")) : [],
    repos: multi ? questTouchedRepos(p, tasksOf(now), now).sort((a, b) => Number(!!b.primary) - Number(!!a.primary)).map(r => r.id) : [],
  })
  const before = reviewOf(now)
  const notes = [...made.notes]
  if (missing.length) {
    const note = `files that Ichor could not measure in ${missing.join(", ")}`
    notes.push(note)
    console.warn(`Quest ${q.n}: ${note}`)
  }
  save("quest", { ...now, ...(!multi && measured && now.reviewed && !last && { reviewed: undefined }), review: {
    key, commit: now.commit!, round: now.round, ...(now.reviewTask !== undefined && { reviewTask: now.reviewTask }), mine: made.mine,
    commits: reviewCommits(now), notes, reuse: !!last,
    // Never a number that an older review used: its thread would be found again with its old answer.
    first: Math.max(((now.starts ?? 0) + 1) * 100, (before?.first ?? 0) + 100),
    started: Date.now(), files: made.files, lines: made.lines, checks: made.checks,
  } } as Kept)
  return { lead: leadText(made, notes) }
}

// --- What is kept ---

const put = (id: string, key: string, change: (r: Review, q: Kept) => Partial<Kept> | undefined) => {
  const q = get("quest", id) as Kept | undefined, r = q && reviewOf(q)
  if (!q || !r || r.over || r.key !== key) return
  const next = change(r, q)
  return next && save("quest", { ...q, ...next } as Kept) as Kept
}
const putCheck = (id: string, key: string, check: string, to: Partial<Check> | ((c: Check) => Partial<Check> | undefined), more: Partial<Kept> = {}) =>
  put(id, key, r => {
    const c = r.checks.find(x => x.id === check), next = c && (typeof to === "function" ? to(c) : to)
    return next && { ...more, review: { ...r, checks: r.checks.map(x => x.id === check ? { ...x, ...next } : x) } }
  })

/** Ends what still checks. Nothing of it counts any more. */
export function stopReview(q: Quest) {
  const now = fresh(q), r = now && reviewOf(now)
  if (!now || !r || r.over) return
  const { review, busy } = endReview(r)
  save("quest", { ...now, review } as Kept)
  for (const run of busy) void t3.retireReview(run)
}

export const checkFindings = (a: CheckAnswer, model: string) =>
  (isFlash(model) ? flashFindings(a) : [...readRawFindings(a), ...readMissingAsked(a.asked)]) ?? []
const musts = (c: Check) => c.state === "done" && c.answer && c.run ? checkFindings(c.answer, c.run.model).filter(f => f.weight === "must") : []
const blocked = (r: Review) => r.checks.some(c => !c.taken && musts(c).length > 0)
/** One of them saw a blocker that no repair has yet. No new Angel is needed for that. */
export const blockerWaits = (p: Project, q: Kept) => { const r = liveReview(p, q); return !!r && blocked(r) }
/** The repairs are done, but a blocker that came in last has no task yet. */
export const lateBlocker = (p: Project, q: Kept) => { const r = reviewOf(q); return !!r && reviewCounts(p, q, r) && blocked(r) }

function references(raw: unknown): string[] {
  if (raw == null) return []
  return Array.isArray(raw) && raw.every(id => typeof id === "string") ? raw : [""]
}

/** What was seen in this review, for the Angel that looks at the next version. */
export function seenIn(q: Kept, r: Review): Reviewed | undefined {
  const wishes = prompts.wishesOf(q)
  const good = r.checks.filter(c => c.kind !== "lead" && !c.repo && c.state === "done" && c.answer?.passed === true &&
    !c.answer.unsure.length && answersCheck(c, c.answer) && !musts(c).length)
  type Row = { of?: unknown; there?: unknown; saw?: unknown; proof?: unknown; proofs?: unknown }
  const lead = (r.part?.passed === true && !r.part.unsure.length ? r.part.asked : []) as Row[]
  // Only the wishes assigned to a check (or to the lead part) can be answered by it. A check's extra rows are not evidence.
  const rows: Row[] = [
    ...lead.filter(x => typeof x?.of === "number" && r.mine.includes(x.of as number)),
    ...good.flatMap(c => (c.answer!.asked as Row[]).filter(x => typeof x?.of === "number" && c.wishes.includes(x.of as number))),
  ]
  const asked = rows.filter(x => x?.there === true && typeof x.of === "number").map(x => ({
    of: x.of as number, what: "", there: true, saw: clean(x.saw, 1_000),
    proofs: references(x.proof ?? x.proofs),
  }))
  const now = reviewed({ ...q, commit: r.commit, round: r.round }, wishes, asked)
  if (!now) return
  const prior = q.reviewed && (q.reviewed.commit === r.commit || r.reuse !== false) ? q.reviewed : undefined
  const same = prior?.commit === r.commit
  const old = same ? prior : undefined
  // On a newer commit, carry an earlier wish observation only while its cited proof still verifies for this version.
  const carried = prior && !same ? [...verifiedObservations({ ...q, reviewed: prior }, wishes).values()].filter(x => x.proofs.length > 0) : []
  const seen: Reviewed["seen"] = []
  const addSeen = (x: Reviewed["seen"][number]) => { if (!seen.some(y => y.wish === x.wish)) seen.push(x) }
  for (const x of now.seen) addSeen(x)
  for (const x of old?.seen ?? []) addSeen(x)
  for (const x of carried) addSeen(x)
  return { ...now, seen, areas: [...new Set([...(prior?.areas ?? []), ...good.flatMap(c => c.areas)])] }
}

// --- The queue ---

const starting = new Set<string>(), refused = new Map<string, number>()
const slot = (id: string, c: Pick<Check, "id">) => `${id} ${c.id}`

/** A Seraph for a check that waits. It takes no place that the next Angel or builder of anybody would need. */
async function begin(p: Project, q: Kept, r: Review, c: Check) {
  const key = r.key, ichor = needsIchorTypecheck(p)
  const current = () => {
    const now = fresh(q), live = now && liveReview(get("project", p.id) ?? p, now)
    return now?.state === "judging" && live?.key === key && !live.verdict && live.checks.find(x => x.id === c.id)?.state === "waiting" ? now : undefined
  }
  const run = await agent(p, "judge", q.id, {
    title: t3.titles.judge({ ...q, title: `Seraph ${c.id.slice(1)}, ${c.what}: ${q.title}` }),
    reviewGuard: ichor ? () => !!current() : undefined, spare: true, seraph: true,
    base: reviewBase(p, q), media: q.media, noteText: (q.words ?? []).join("\n"), forceWords: true,
    review: async model => {
      const flash = isFlash(model), proofs = await reviewProofs(p, q, flash)
      // Kept before it is sent: after a crash the same branch finds the thread again.
      putCheck(q.id, key, c.id, x => ({ launch: (x.launch ?? 0) + 1 }))
      const scope = [seraphText(c, r.commit, r.commits), reviewScope(q, prompts.wishesOf(q), isMultiRepoQuest(p, tasksOf(q), q))].filter(Boolean).join("\n")
      return { branch: `${branchOf(q)}${flash ? FLASH_BRANCH : "-judge-"}${r.first + Number(c.id.slice(1)) * 10 + c.tries}`, message: files => reviewPrompt(p, q, { model, files, proofs, scope, seraph: true }) }
    },
  })
  // No room says nothing about an earlier start.
  if ("wait" in run) { putCheck(q.id, key, c.id, { launch: c.launch }); refused.set(q.id, Date.now()); return }
  if (!current() || !putCheck(q.id, key, c.id, { state: "busy", run, launch: undefined }, { threads: withThread(fresh(q), run.thread) })) void t3.retireReview(run)
}

/** The heaviest check that waits goes on in the thread of a Seraph that has just finished: it knows the change already. */
async function goOn(p: Project, id: string, key: string, run: Run) {
  const q = get("quest", id) as Kept | undefined, r = q && reviewOf(q)
  if (!q || !r || r.key !== key || r.verdict || !reviewCounts(p, q, r)) return
  const c = r.checks.find(x => x.state === "waiting" && !x.launch && !starting.has(slot(id, x)))
  if (!c) return
  const name = slot(id, c)
  const current = () => { const now = fresh(q), live = now && reviewOf(now); return !!now && !!live && live.key === key && !live.verdict && reviewCounts(p, now, live) && live.checks.find(x => x.id === c.id)?.state === "waiting" }
  starting.add(name)
  try {
    await tellRun({ ...run, ended: undefined, asked: undefined }, () => nextText(c, r.commit, r.commits), next => {
      if (!current() || !putCheck(id, key, c.id, { state: "busy", run: next })) void halt(next)
    }, { guard: current })
  } catch (e) {
    console.warn(`Quest ${q.n}: a Seraph did not take the next check:`, message(e))
  } finally { starting.delete(name) }
}

function dispatch(p: Project, q: Kept, r: Review) {
  if (q.state !== "judging" || r.verdict) return
  const pause = Date.now() - (refused.get(q.id) ?? 0) < seraphLimit.againMs
  for (const c of r.checks) {
    const name = slot(q.id, c)
    if (c.state !== "waiting" || starting.has(name) || (pause && !c.launch)) continue
    if ((c.launch ?? 0) >= LAUNCHES) { putCheck(q.id, r.key, c.id, { state: "lost", why: "It is not known whether its Seraph began.", launch: undefined }); continue }
    starting.add(name)
    begin(p, q, r, c).catch(e => {
      refused.set(q.id, Date.now())
      console.warn(`Quest ${q.n}: Seraph ${c.id} did not start:`, message(e))
    }).finally(() => starting.delete(name))
  }
}

/** Every quest with a review, whatever step it is in: a stopped or changed quest ends its checks here. */
export function seraphTick(once: (key: string, f: () => unknown) => void) {
  for (const q of all("quest") as Kept[]) {
    const r = reviewOf(q)
    if (r && !r.over && r.checks.length) once(`seraphim ${q.id}`, () => stepReview(q.id))
  }
}

export async function stepReview(id: string) {
  const q = get("quest", id) as Kept | undefined, p = q && get("project", q.project), r = q && reviewOf(q)
  if (!q || !r || r.over) return
  if (q.state === "paused" && p && !p.archived) return
  if (!p || !reviewCounts(p, q, r)) return stopReview(q)
  dispatch(p, q, r)
  await Promise.all(r.checks.filter(c => c.state === "busy" && c.run && !c.run.ended).map(c => look(p, q, r, c)))
  await use(p, id)
}

async function look(p: Project, q: Kept, r: Review, c: Check) {
  const run = c.run!, flash = isFlash(run.model)
  groupReview(q, run)
  const current = () => {
    const now = fresh(q), live = now && reviewOf(now), x = live?.checks.find(y => y.id === c.id)
    return !!now && !!live && live.key === r.key && reviewCounts(get("project", p.id) ?? p, now, live) && x?.state === "busy" && x.run?.thread === run.thread && x.run.started === run.started
  }
  const set = (to: Partial<Check>) => putCheck(q.id, r.key, c.id, to)
  const lead = c.kind === "lead"
  const seen = await patientAnswer(run, {
    flashReview: flash, requireFresh: true, correctionGuard: current,
    followUp: flash ? `${FLASH_CORRECTION}${lead ? "" : ` Keep "tried" and "unsure".`}` : undefined,
    // An answer that says what is unsure is complete. The Angel settles it.
    answer: text => {
      const a = t3.answer<Record<string, unknown>>(text), got = a && readCheck(a)
      if (!a || !got) return false
      return !lead && (answersCheck(c, got) || got.unsure.length > 0) || (flash ? flashAnswered(a, false) && (lead || got.passed === false) : !got.passed || lead)
    },
    keep: next => current() && !!set({ run: next }),
  })
  if (!current()) return
  if (seen.state === "busy") {
    const most = flash ? FLASH_REVIEW_MINUTES * 60_000 : HOUR.angel, spent = Date.now() - runSince(run)
    if (!c.told && spent > most) {
      set({ told: true })
      await tellRun(run, () => flash ? FLASH_REVIEW_NOW : prompts.LOOK_NOW, next => { if (current()) set({ run: next }) }, { guardAsk: "judge", guard: current })
        .catch(e => console.warn(`Quest ${q.n}: Seraph ${c.id} was not asked for its answer:`, message(e)))
    } else if (c.told && spent > (run.seenCount === undefined ? most : 0) + HOUR.look) {
      set({ state: "lost", why: "It took too long.", run: over(run) })
      void halt(run)
    }
    return
  }
  const raw = seen.state === "done" && !limitHit(seen) ? t3.answer<Record<string, unknown>>(seen.text) : undefined
  const answer = raw && readCheck(raw), ended = over(run, seen.link)
  const must = !!answer && checkFindings(answer, run.model).some(f => f.weight === "must")
  const complete = !!answer && answersCheck(c, answer)
  if (answer && (must || complete || answer.unsure.length || lead)) {
    // A wish that was left out is open, never there.
    const unsure = must || complete || lead || answer.unsure.length ? answer.unsure : [`Check ${c.id} is not complete.`]
    if (set({ state: "done", answer: { ...answer, unsure }, run: ended })) await goOn(p, q.id, r.key, ended)
    return
  }
  // Another one tries it once. What nobody can answer goes to the Angel.
  const why = seen.lost || seen.gone ? "The Seraph is gone." : "It gave no usable answer."
  if (c.tries < 1 && !lead) set({ state: "waiting", tries: c.tries + 1, run: undefined, told: undefined, why, past: [...(c.past ?? []), ended] })
  else set({ state: "lost", why, run: ended })
  if (seen.state !== "done") void t3.retireReview(run)
}

// --- What they found ---

/** A blocker starts its repair at once. The others go on looking at the version that they have. */
async function use(p: Project, id: string) {
  for (;;) {
    const q = get("quest", id) as Kept | undefined, r = q && reviewOf(q)
    if (!q || !r || !reviewCounts(p, q, r)) return
    const done = r.checks.filter(c => c.state === "done" && !c.taken)
    const c = q.state === "working" ? done[0] : done.find(x => musts(x).length)
    if (!c) return
    const take = (now: Kept): Partial<Kept> => {
      const live = reviewOf(now)!
      return { review: { ...live, checks: live.checks.map(x => x.id === c.id ? { ...x, taken: true } : x) }, reviewed: seenIn(now, live) ?? now.reviewed }
    }
    const current = (state: Kept["state"]) => () => {
      const now = get("quest", id) as Kept | undefined, project = get("project", p.id), live = now && reviewOf(now)
      return now?.state === state && project && live?.key === r.key && reviewCounts(project, now, live) && live.checks.some(x => x.id === c.id && x.state === "done" && !x.taken) ? now : undefined
    }
    if (q.state === "working") {
      if (!await addLate(p, q, checkFindings(c.answer!, c.run!.model), r.round, take, current("working"))) return
      continue
    }
    // While the Angel talks with the owner, or has words to hear, nothing is taken from it.
    const lead = q.judge
    if (q.questions?.some(x => x.state === "open") || (lead && (lead.ended || unheard(q, lead).length))) return
    // The Angel has not given its verdict, so no earlier blocker is closed by this.
    const applied = applyFindings(q.findings, checkFindings(c.answer!, c.run!.model), q.round, new Set(), false)
    if (!applied.musts.length) return
    const answered = lead && r.part?.thread === lead.thread && r.part.started === lead.started
    const note = (now: Kept): Partial<Kept> => {
      const next = take(now), live = next.review!
      // It goes on with its own part as one of the others.
      if (lead && !answered) live.checks = [...live.checks, { id: "A", kind: "lead", what: "the whole", wishes: r.mine, areas: [], files: [], weight: 0, tries: 0, state: "busy", run: lead }]
      return next
    }
    if (!await sendBack(p, q, applied, over(c.run!), q.asked, note, () => {
      const now = current("judging")()
      return now && now.judge?.thread === lead?.thread && now.judge?.started === lead?.started && !now.judge?.ended && !(now.judge && unheard(now, now.judge).length) ? now : undefined
    })) return
    if (lead && answered) void halt(lead)
  }
}

// --- The one verdict ---

/** The Angel is done with its own part. Keeps what it saw, so that a restart does not ask again. */
export function partDone(p: Project, q: Kept, run: Run, a: Record<string, unknown>): boolean {
  const r = liveReview(p, q), answer = readCheck(a)
  return !!r && !!answer && !!put(q.id, r.key, now => ({ review: { ...now, part: { ...answer, thread: run.thread, started: run.started } } }))
}

/** `wait` while checks run, `ask` once the Angel can be given all evidence, nothing when it has to be read. */
export function leadStep(p: Project, q: Kept): "wait" | "ask" | undefined {
  const r = liveReview(p, q), run = q.judge
  if (!r || !run || r.part?.thread !== run.thread || r.part?.started !== run.started || unheard(q, run).length) return
  if (blocked(r) || r.checks.some(c => c.state === "busy" || starting.has(slot(q.id, c)))) return "wait"
  // Somebody may still take what waits. When there was no room for anybody, the Angel does it itself.
  if (r.checks.some(c => c.state === "waiting" && (c.launch ? Date.now() - r.started < UNKNOWN_MS : !refused.has(q.id)))) return "wait"
  return "ask"
}

export async function askVerdict(p: Project, q: Kept, guard: () => boolean) {
  const r = liveReview(p, q), run = q.judge
  if (!r || !run) return
  const checks = r.checks.map(c => c.state === "waiting" ? { ...c, state: "lost" as const, why: c.why ?? "No Seraph was free." } : c)
  const forget = () => put(q.id, r.key, now => ({ review: { ...now, part: undefined } }))
  try {
    const told = await tellRun(run, () => verdictText({ ...r, checks }, prompts.wishesOf(q)), next => {
      const ok = put(q.id, r.key, (now, cur) => cur.judge?.thread !== run.thread ? undefined : {
        judge: next, slow: { ...cur.slow, told: undefined }, review: { ...now, checks, verdict: { thread: run.thread, at: Date.now() } },
      })
      if (!ok) void halt(next)
    }, { guardAsk: "judge", guard })
    // Its thread says something else now. It is read again.
    if (!told) forget()
  } catch (e) {
    console.warn(`Quest ${q.n}: the Angel did not get the evidence:`, message(e))
    forget()
  }
}

/** Set when the Angel has been given all evidence: only then its answer can be the verdict. */
export function verdictOf(p: Project, q: Kept, run: Run): Review | undefined {
  const r = liveReview(p, q)
  return r?.verdict?.thread === run.thread ? r : undefined
}
