/** Step 5: onto main, and told to the chat. */
import type { QuestDecision } from "../quest-decision.ts"
import { recordEtaReceipt } from "../eta-release.ts"
import { bodyRef } from "../report-preview.ts"
import { checkKey } from "../merged-checks.ts"
import { finishAfter } from "../after.ts"
import { closeQuestions } from "../ask.ts"
import { handDeliveryHold, retainedWork } from "../worker-backup.ts"
import { cleanQuest, due } from "../cleanup.ts"
import { git } from "../git.ts"
import { needsIchorTypecheck, validIchorTypecheck } from "../ichor-typecheck.ts"
import { recordPlan } from "../home.ts"
import { delivered, rested } from "../leaders.ts"
import * as liveTry from "../live-try.ts"
import { trying } from "../tryout.ts"
import { collectQuestProofs, endProof, proofText, prove } from "../proving.ts"
import { began, questsWait, shopFree, shopSpare, shopWait, takeShop } from "../shop.ts"
import { all, get, manualOnly, save } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import * as t3 from "../t3.ts"
import { halves, type Joined } from "../together.ts"
import { readTouched } from "../touched.ts"
import { trainsOf } from "../undo-train.ts"
import type { Project, Proof, Quest, Run } from "../types.ts"
import { reportRequesters } from "./requesters.ts"
import { reviewDecision, reviewProblem, scoutsOnly } from "../review-only.ts"
import { TOGETHER_MOST, testing, landWaits, joinAll, proveAll, testFailed, suspectsOf } from "./together.ts"
import { RELEASE, type Kept, type KeptTask, message, clean, tasksOf, branchOf, fresh } from "./kept.ts"
import { builtFrom, reportOf, deliveryMessage, about, stuck, numbers } from "./say.ts"
import { writeQuest, move, stepEvent, closeWait, times } from "./record.ts"
import { halt, over } from "./threads.ts"
import { taskWaits, wait, gitWait } from "./waits.ts"
import { deliveryChecks, ichorSuite, reportFailure } from "./after-delivery.ts"
import { markMainMoved, clashed, riding } from "./turn.ts"
import { recoverRelease } from "./release-inclusion.ts"
import { goingState } from "./live.ts"
import { busy, fails, once } from "../quests.ts"

/** Marks a quest delivered, tells its chat and any God that asked for it. */
export function deliver(p: Project, q: Quest, verified?: "live" | "repository", decision?: QuestDecision): Kept | undefined {
  const now = fresh(q)
  if (!now || now.state === "delivered") return
  goingState.delete(now.id)
  const tasks = tasksOf(now)
  let report: Quest["report"]
  if (reviewDecision(now, tasks)) {
    const why = reviewProblem(now, tasks)
    if (!why && tasks.every(t => t.state === "done")) report = reportOf(tasks)
    if (!report?.text.trim()) {
      stuck(now, why ?? "A review needs a completed scout report.", "plans")
      return
    }
  }
  if (report) report.ref = bodyRef(report.text)
  const built = report?.short || now.built || builtFrom(tasks)
  const proofs = !p.live && now.proofs?.some(pr => pr.what.page && pr.state === "none" && !pr.why)
    ? now.proofs.map(pr => pr.what.page && pr.state === "none" && !pr.why ? { ...pr, why: "The workspace has no live address." } : pr)
    : undefined
  const done = writeQuest(now, { built, ...(report && { report }), ...(proofs && { proofs }), state: "delivered", before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, ended: Date.now(), why: undefined, closed: false, cleaned: false },
    ...(decision ? [{ what: "decision" as const, decision }] : []), { what: "delivered" })
  const kind = report ? "report" : verified
  if (kind && (report || (now.commit === q.commit && now.state === "going" && !!p.live === (kind === "live"))))
    void recordEtaReceipt(done, kind).catch(e => console.error("ETA receipt:", e))
  closeQuestions(done, "The quest is delivered.")
  const pic = (done.shots?.find(s => s.by === "judge" && s.pair !== "before") ?? done.shots?.find(s => s.by === "judge") ?? done.shots?.find(s => s.by === "builder"))?.id
  // Optional findings stay on the quest until the owner chooses to start a follow-up.
  about(done, "done", deliveryMessage(done, tasks, { live: p.live }), done.commit ?? "", times(done, "delivered"), pic ? [pic] : undefined)
  // Another God asked for it: its chat hears it too, without the picture.
  reportRequesters(done, "delivered", deliveryMessage(done, tasks, { from: p.name, live: p.live }))
  return done
}

/** It is on the main branch, whatever was pressed meanwhile. `base`: main right before, so that what each quest changed can still be shown later. */
export function landed(p: Project, group: Kept[], commit?: string, base?: string, joined?: Joined) {
  const proj = get("project", p.id) ?? p
  const on: Kept[] = []
  // Read before the loop, which clears who led and who rode, one by one.
  const trains = trainsOf(group.map(q => fresh(q) ?? q))
  for (const q of group) {
    const now = fresh(q)
    if (!now || now.state === "delivered" || now.state === "going") continue
    goingState.delete(now.id)
    on.push(writeQuest(now, { state: "going", landing: undefined, commit: commit ?? now.commit, ...(base && { base, tip: q.tip ?? now.tip ?? now.commit }), ...(now.small && base && { onto: base }), before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, short: undefined, moved: undefined, alone: undefined, clash: undefined, turn: undefined, ride: undefined, noRide: undefined, pushed: Date.now(), why: undefined, train: trains.get(now.n) ?? now.train }, ...closeWait(now)))
  }
  for (const q of on) markMainMoved(proj, q)
  const last = commit ?? on.at(-1)?.commit
  const current = get("project", p.id) ?? proj
  const after = !manualOnly && last && on.length && deliveryChecks(current, last, on.flatMap(q => q.proofs ?? []), joined)
  if (after) save("project", { ...current, after })
  if (!proj.live) for (const q of on) deliver(proj, q, commit ? "repository" : undefined)
}

/**
 * Brings every quest that the Angel passed to the main branch, several at once. Exactly the version that goes live was compiled and
 * tested before: the one the Angel saw when nothing else reached main since, else the new one that they make together with main.
 */
export async function land(p: Project) {
  const ready = (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "pushing" && !q.reviewOnly && !!q.commit).sort((a, b) => a.n - b.n)
  if (!ready.length) return void landWaits.delete(p.id)
  const easy = ready.filter(q => !q.alone)
  const smallReady = easy.filter(q => q.small)
  const group = (smallReady.length ? smallReady : easy.length ? easy : ready.slice(0, 1)).slice(0, TOGETHER_MOST)
  const ichor = needsIchorTypecheck(p)
  // A different passenger or a replacement tip invalidates the candidate, even when the count is unchanged.
  const train = (q: Kept) => JSON.stringify(riding(q).map(o => [o.id, o.commit, o.passed, o.tip]))
  const trains = new Map(group.map(q => [q.id, train(q)]))
  const same = (q: Kept) => {
    const now = fresh(q), project = get("project", p.id)
    return !!project && !project.archived && project.branch === p.branch && project.url === p.url && project.live === p.live &&
      now?.state === "pushing" && now.reviewTask === q.reviewTask && !now.reviewOnly && now.commit === q.commit && now.tip === q.tip && now.passed === q.passed && now.base === q.base &&
      (!ichor || train(now) === trains.get(q.id))
  }
  async function reconcile(members: Kept[], joined?: Joined, released?: number[]) {
    const ranges = new Map<string, { commit: string; base?: string; members: { q: Kept; tip: string }[] }>()
    for (const q of members) {
      if (!same(q)) continue
      const current = fresh(q)!
      // The join already verified this saved range against the freshly fetched branch.
      const attempt = released?.includes(q.n) ? q.landing : undefined
      const range = attempt && attempt.tip === (current.tip ?? current.passed ?? current.commit)
        ? { commit: attempt.head, base: attempt.base, tip: attempt.tip }
        : await recoverRelease(p, current)
      if (!range || !same(current)) continue
      const key = range.commit + "/" + range.base
      const member = { q: current, tip: range.tip }
      const batch = ranges.get(key)
      if (batch) batch.members.push(member)
      else ranges.set(key, { ...range, members: [member] })
    }
    for (const { commit, base, members } of ranges.values()) {
      const on = members.flatMap(({ q, tip }) => same(q) ? [{ ...q, tip }, ...riding(q)] : [])
      if (on.length) landed(p, on, commit, base, joined?.head === commit ? joined : undefined)
    }
  }
  // What the Angel has passed and Git joins cleanly lands at once and waits for nobody, not even for one that has the turn: that one is
  // joined once more, which costs less than finished quests that stand still (25 December 2026: five of them, one for 27 minutes).
  for (const q of group) stepEvent(q, "send")
  const j = await joinAll(p, group)
  if ("wait" in j) { for (const q of group) if (same(q)) wait(fresh(q), j); return }
  // Ichor was started again right after the push.
  const there = group.filter(q => j.there.includes(q.n))
  if (there.length) await reconcile(there, undefined, j.released)
  for (const q of group) if (j.clash.has(q.n) && same(q)) clashed(p, q, j)
  const inside = group.filter(q => j.in.includes(q.n))
  if (!inside.length || !inside.every(same)) return
  const checked = (q: Kept) => q.tested?.tree === j.tree && q.tested.commit === j.head && q.tested.base === j.main &&
    (!ichor || validIchorTypecheck(q.proofs, j.head, j.tree))
  if (!inside.every(checked) && !(await testLanding(p, inside, j, same))) return
  // Somebody stopped or paused one of them meanwhile: the others go without it, the next time.
  if (!inside.every(same) || (ichor && !inside.every(q => checked(fresh(q)!)))) return
  for (const q of inside) {
    const cur = fresh(q)
    if (cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
  }
  const cars = inside.flatMap(riding)
  // One that rode with them was stopped or got new words: turnTick() takes it out first.
  if (cars.length !== inside.reduce((n, q) => n + ((fresh(q) ?? q).turn?.with?.length ?? 0), 0)) return
  // Even when a previous tree passed, this join can have a different commit.
  // Save the exact attempted range before a push can restart the engine.
  for (const q of inside) save("quest", { ...fresh(q)!, landing: { tip: q.commit!, head: j.head, base: j.main }, tested: {
    commit: j.head, base: j.main, tree: j.tree, ref: j.ref, with: inside.map(o => o.n),
  } } as Kept)
  const r = await git(p, `base=$(git rev-parse "origin/$MAIN")
if [ "$base" != "$BASE" ]; then echo @moved; exit 0; fi
git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT"
git push -q origin "$COMMIT:refs/heads/$MAIN" && { echo "@pushed"; exit 0; }
git fetch -q origin
if [ "$(git rev-parse "origin/$MAIN")" != "$base" ]; then echo @moved; exit 0; fi
echo @refused; exit 9`, { COMMIT: j.head, BASE: j.main })
  if (r.ok && /^@pushed$/m.test(r.out)) {
    const on = inside.filter(same)
    if (on.length) landed(p, [...on, ...on.flatMap(riding)], j.head, j.main, j)
    return
  }
  // A lost acknowledgement or a competing push can leave only part of the
  // group on the branch. Rejoin the remaining members if the branch moved.
  await reconcile(inside, j)
  if (/^@moved$/m.test(r.out)) return
  for (const q of inside) if (same(q)) {
    if (!r.ready || r.lost || r.ok || !/^@refused$/m.test(r.out)) wait(fresh(q), gitWait(r.err))
    else stuck(fresh(q)!, `It could not be pushed: ${r.err}`, "send")
  }
}

/** The last test, on exactly the version that goes live. True when it passed. */
export async function testLanding(p: Project, group: Kept[], j: Joined, same: (q: Kept) => boolean): Promise<boolean> {
  const nums = group.map(q => q.n)
  const merged = j.newer || group.some(q => q.joinedMain)
  const extra = merged && (j.checks?.length || p.after?.run)
  const planned = group.some(q => collectQuestProofs(tasksOf(q), q.proofs, q.scope).runWants.length)
  const ichor = needsIchorTypecheck(p)
  if (ichor || j.starts || extra || planned) {
    // That it starts takes seconds, so it waits for no workshop.
    const shop = !ichor && j.starts && !(merged && (extra || planned)) ? { server: undefined, leave: () => {} } : takeShop(p, `Going live: ${numbers(nums)}`)
    if (!shop) {
      landWaits.set(p.id, Date.now())
      for (const q of group) if (same(q)) wait(fresh(q), shopWait(p))
      return false
    }
    landWaits.delete(p.id)
    try {
      for (const q of group) if (same(q)) {
        const now = fresh(q)!, others = nums.filter(n => n !== q.n)
        move(now, { why: undefined }, ...closeWait(now), { what: "step", step: "test", ...(shop.server && { server: shop.server.id }), ...(others.length && { why: `Together with ${numbers(others)}.` }) })
      }
      const proofs = await proveAll(p, shop.server, group, j, same, true)
      if ("wait" in proofs) { for (const q of group) if (same(q)) wait(fresh(q), proofs); return false }
      if (group.some(q => proofs.get(q.id)!.some(pr => pr.state === "bad"))) {
        if (group.length === 1) { if (same(group[0]!)) await testFailed(p, fresh(group[0]!)!, proofs.get(group[0]!.id)!, true, j.newer, () => same(group[0]!)); return false }
        // The others go live first. Each of these is tried by itself after that.
        const [likely] = halves(group, await suspectsOf(proofs, group, j.files))
        for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, proofs: q.proofs, ...(likely.includes(q) && { alone: true }) } as Kept)
        return false
      }
      for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, proofs: proofs.get(q.id) } as Kept)
    } finally { shop.leave() }
  }
  for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, tested: { commit: j.head, base: j.main, tree: j.tree, ...(j.ref && { ref: j.ref }), with: nums } } as Kept)
  return true
}

export const WHOLE = "The whole check of what is live"
/** Bounds on waiting for a workshop. A running retry has its own command limit. */
export const afterTiming = { waitMs: 10 * 60_000, retryWaitMs: 10 * 60_000 }
/** The whole check of what is live. Failures are reported privately. */
export function afterTick(project: Project, run = prove) {
  if (manualOnly) return
  const p = get("project", project.id)
  if (!p || p.archived) return
  const a = p.after
  if (a?.state !== "waits" || busy.has(`after ${p.id}`)) return
  if ((fails.get(`after ${p.id}`)?.until ?? 0) > Date.now()) return
  const suite = needsIchorTypecheck(p) && ichorSuite(a.run)
  const retry = a.interrupted
  // A deploy can restart the engine while a longer retry is still running. Allow that run to rejoin.
  const retryMinutes = Math.min(30, a.run.minutes ?? 30)
  if (retry && Date.now() > (retry.started ? retry.started + retryMinutes * 60_000 : retry.at) + afterTiming.retryWaitMs) {
    const reason = retry.started ? "The retry did not return a result." : "No owned workshop opened for the retry."
    reportFailure(p, `$ ${a.run.run}\n${retry.server}: ${retry.code === null ? "timed out" : "exit " + retry.code}. ${reason}`, true)
    save("project", { ...p, after: finishAfter(a, "bad") })
    return
  }
  const quests = all("quest") as Kept[]
  const landing = landWaits.size > 0 || quests.some(q => q.state === "pushing")
  const quiet = !landing && !testing.size && !quests.some(q => q.state === "judging" && !q.judge && !(q.clash && q.passed))
  const same = () => {
    const now = get("project", p.id)
    return now && !now.archived && now.after?.state === "waits" && now.after.commit === a.commit
      && checkKey(now.after.run) === checkKey(a.run) ? now : undefined
  }
  const tell = (on?: { server: string; since: number }) => {
    const now = same()
    if (!now || (!on && !now.after!.on)) return
    const after = { ...now.after!, on }
    if (on && after.interrupted && !after.interrupted.started) after.interrupted = { ...after.interrupted, started: on.since }
    save("project", { ...now, after })
  }
  // A quest that waits goes first, on a rented machine too: on 25 December this check held one of two while 13 quests waited.
  // A rented machine that is awake with cores left is paid anyway, so there it takes nothing from anybody.
  if (questsWait() || (landing && (suite || !shopSpare(p)))) return tell()
  let gone = false, over_ = false
  // It may be about to start its next command, so it is ended until it is really over.
  const end = () => { gone = true; if (!over_ && shop) void endProof(shop.server, p, a.commit).then(() => setTimeout(end, 2_000)) }
  // Angels reserve workshops before this tick. An Angel on one worker leaves another free
  // for Ichor's full suite, which yields immediately if a quest needs the slot.
  const own = () => suite || quiet ? takeShop(p, WHOLE, "own", undefined, end) : undefined
  // A failed rental reservation signals demand to the fleet. The Ichor suite only uses existing spare capacity.
  const rented = () => !suite || shopSpare(p) ? takeShop(p, WHOLE, "rented", undefined, end) : undefined
  const shop = retry ? own() : suite ? own() ?? rented()
    : rented() ?? (Date.now() - a.at > afterTiming.waitMs ? own() : undefined)
  if (!shop) return tell()
  tell({ server: shop.server.id, since: Date.now() })
  once(`after ${p.id}`, async () => {
    try {
      if (gone || !same()) return
      const want = suite && !shop.server.rented && a.run.minutes === undefined ? { ...a.run, minutes: retry ? retryMinutes : 15 } : a.run
      const res = await run(p, { commit: a.commit, wants: [want], on: shop.server, stay: true, noRetry: true })
      if (gone || !same()) return
      let interrupted: { server: string; code: number | null } | undefined
      let text: string | undefined
      let state: "ok" | "bad" = "bad"
      if ("wait" in res) {
        if (!suite || !res.executionTimeout) throw new Error(res.wait)
        interrupted = { server: shop.server.id, code: null }
        text = `$ ${want.run}\n${res.wait}`
      } else {
        const pr = res.proofs[0]
        if (!pr || (pr.state !== "ok" && pr.state !== "bad")) throw new Error(pr?.why || "The check did not finish.")
        state = pr.state
        const now = pr.now
        if (state === "bad") {
          if (suite && now && !now.error && (now.late || now.code === null || now.code === 130 || now.code === 137 || now.code === 143)) {
            interrupted = { server: now.server, code: now.code }
          }
          if (!interrupted || retry) text = await proofText(pr, 6_000)
        }
      }
      if (interrupted && !retry) {
        const cur = same()!
        save("project", { ...cur, after: { ...cur.after!, on: undefined, interrupted: { at: Date.now(), ...interrupted } } })
        return
      }
      const cur = same()
      if (gone || !cur) return
      if (text !== undefined) reportFailure(cur, text, !!interrupted)
      const latest = same()
      if (latest) save("project", { ...latest, after: finishAfter(latest.after!, state) })
    } finally { over_ = true; shop.leave(); tell() }
  }, why => console.error("The whole check after going live:", why))
}

export function landTick(p: Project) {
  const some = (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "pushing")
  if (!some.length) return void landWaits.delete(p.id)
  // One version after the other: each is looked at before the next one comes. What is ready meanwhile goes together after it.
  // Each release starts Ichor again, and that costs every test that runs: 13 releases in 40 minutes kept some of them from ever ending. So while
  // tests run, what is ready goes together. What is urgent or small does not wait.
  const next = began.from + RELEASE.everyMs
  if (testing.size && Date.now() < next && trying.own(p) && !some.some(q => q.small || /^urgent\b/i.test(q.title))) {
    const at = new Date(next).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    for (const q of some) wait(q, { wait: `Finished. It goes live at ${at}, together with what else is ready then.`, cause: "quest" })
    return
  }
  const ahead = p.live ? (all("quest") as Kept[]).find(q => q.project === p.id && q.state === "going" && Date.now() - (q.pushed ?? 0) < liveTry.tryTiming.checkMs) : undefined
  if (ahead) { for (const q of some) wait(q, { wait: `Quest ${ahead.n} goes live first. Then it is this one's turn.`, cause: "quest" }); return }
  for (const q of some) if (!q.commit) move(q, { state: "judging", judge: undefined })
  if (landWaits.has(p.id) && !shopFree(p)) return
  once(`land ${p.id}`, () => land(p), (why, n) => {
    landWaits.delete(p.id)
    for (const q of some) if (fresh(q)?.state === "pushing") { if (n < 6) wait(fresh(q), why); else stuck(fresh(q)!, why, "error") }
  })
}

/**
 * The work of a quest is on the main branch already, put there by hand and not by its agents: they stop, and the quest goes on
 * from there as if Ichor had pushed it. So nothing is built twice, and what waited for it starts.
 */
export async function byHand(quest: Quest, commit: string, gets = ""): Promise<void> {
  const open = () => { const q = fresh(quest); return q && !["delivered", "stopped", "going", "pushing"].includes(q.state) ? q : undefined }
  const p = get("project", quest.project)
  if (!p || p.archived || !open()) throw new Error("This quest is over or goes live already.")
  if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new Error("That is no commit.")
  const g = await git(p, `git fetch -q origin; c=$(git rev-parse -q --verify "$COMMIT^{commit}") && git merge-base --is-ancestor "$c" "origin/$MAIN" && echo "@on $c"`, { COMMIT: commit })
  const full = /^@on ([0-9a-f]{40,64})$/m.exec(g.out)?.[1], q = open()
  if (!g.ready) throw new Error(gitWait(g.err).wait)
  if (!full) throw new Error(`This commit is not on ${p.branch}.`)
  if (!q) throw new Error("This quest is over or goes live already.")
  if (reviewDecision(q, tasksOf(q))) throw new Error(scoutsOnly)
  clearQuestHelp(q.id)
  closeQuestions(q, "Finished by hand.")
  goingState.delete(q.id)
  const qNow = fresh(q) ?? q
  const done = (r: Run | undefined) => { if (r && !r.ended) void halt(r); return r && (r.ended ? r : over(r)) }
  for (const t of tasksOf(qNow)) if (t.state !== "done") {
    taskWaits.delete(t.id)
    const retainedRental = handDeliveryHold(qNow, t)
    save("task", { ...t, ...(retainedRental && { retainedRental }), state: "done", why: undefined, commit: full, summary: "Finished by hand, together with the rest.", run: done(t.run), check: done(t.check) })
  }
  // What was still being tried is tried no more. It is not said to run for ever.
  const quiet = (list: Proof[] | undefined) => list?.map(pr => pr.state === "runs" || pr.state === "waits" ? { ...pr, state: "none" as const, why: "Not tried by Ichor: it was put live by hand." } : pr)
  for (const t of tasksOf(q)) if (t.proofs?.some(pr => pr.state === "runs" || pr.state === "waits")) save("task", { ...t, proofs: quiet(t.proofs) })
  writeQuest(qNow, {
    ...(qNow.proofs && { proofs: quiet(qNow.proofs) }),
    state: "going", commit: full, pushed: Date.now(), leader: done(qNow.leader), judge: done(qNow.judge), short: undefined, moved: undefined, left: undefined,
    before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, help: undefined, advice: undefined, ended: undefined, why: undefined, closed: false, cleaned: false, cleanup: undefined, train: undefined,
    ...(clean(gets, 600) && { built: clean(gets, 600) }),
  }, ...closeWait(qNow), { what: "pushing" })
}

/** After a quest ended: the Leader is free, threads and safe worktrees are cleared away, and then the branches are handled. */
export async function finish(q: Kept) {
  const p = get("project", q.project)
  if (p?.archived) return
  let cur = fresh(q)
  if (!cur || (cur.state !== "delivered" && cur.state !== "stopped") || !due(cur)) return
  const state = cur.state, ended = cur.ended
  if (!cur.closed) {
    if (cur.state === "delivered") delivered(cur, { ...cur.learned, helped: cur.helped })
    rested(cur)
    cur = fresh(cur)
    if (!cur || cur.state !== state || cur.ended !== ended) return
    let planFile = cur.planFile
    if (cur.state === "delivered" && p && !planFile) {
      try { planFile = recordPlan(p, cur, tasksOf(cur)) } catch (e) { console.error("Could not queue quest plan:", message(e)) }
    }
    cur = save("quest", { ...cur, closed: true, cleanup: undefined, ...(planFile && { planFile }) } as Kept) as Kept
  }
  const tasks = tasksOf(cur) as KeptTask[]
  const runs = [cur.leader, cur.judge, ...tasks.flatMap(t => [t.run, t.check])].filter((r): r is Run => !!r)
  if (cur.state === "stopped" && !cur.cleanup) {
    await Promise.all(runs.filter(r => !r.ended).map(halt))
    cur = fresh(cur)
    if (!cur || cur.state !== "stopped" || cur.ended !== ended) return
    for (const t of tasksOf(cur)) if (t.state === "running") save("task", { ...t, state: "waiting", run: t.run && over(t.run), check: t.check && over(t.check) })
    cur = save("quest", { ...cur, leader: cur.leader && over(cur.leader), judge: cur.judge && over(cur.judge) } as Kept) as Kept
  }
  cur = fresh(cur)
  if (!cur || cur.state !== state || cur.ended !== ended) return
  const dropBranches = p ? async (retained: string[]) => {
    const now = fresh(cur)
    const proj = get("project", cur.project)
    if (!now || !proj || proj.archived || now.state !== state || now.ended !== ended) return
    const curTasks = tasksOf(now) as KeptTask[]
    const curRuns = [now.leader, now.judge, ...curTasks.flatMap(t => [t.run, t.check])].filter((r): r is Run => !!r)
    const threadIds = [...new Set([
      ...curRuns.map(r => r.thread),
      ...curTasks.flatMap(t => t.parked ? [t.parked.thread] : []),
      ...(now.threads ?? []),
    ])]
    const held = retainedWork(now)
    for (const branch of retained) held.branches.add(branch)
    const parked = threadIds.filter(thread => !held.threads.has(thread)).map(thread => t3.parkedRef({ thread })).join(" ")
    const drop = `if [ -n "$KEEP" ]; then
  refs=$(while read -r ref; do
    if grep -Fxq -- "$ref" <<< "$KEEP"; then continue; else [ "$?" = 1 ] || exit 1; fi
    echo "$ref"
  done <<< "$refs") || exit 1
fi
[ -z "$refs" ] || git push -q origin --delete $refs
${t3.DROP_PARKED}`
    const env = { B: branchOf(now), PARKED: parked, KEEP: [...held.branches].join("\n") }
    if (now.state === "delivered") {
      const r = await git(proj, `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B" "refs/remotes/origin/$B-*"); ${drop}`, env)
      if (!r.ok) throw new Error(`The branches of quest ${now.n} are still there: ${r.err}`)
    } else if (now.state === "stopped") {
      const r = await git(proj, `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B-*-parked"); ${drop}`, env)
      if (!r.ok) throw new Error(`Parked refs of quest ${now.n} are still there: ${r.err}`)
    }
  } : undefined
  await cleanQuest(cur, { after: dropBranches })
}

/** Reads the real changes once for a quest waiting in `push?`. Never moves state, sends live, writes `why`, or marks stuck. */
export async function readQuestNotice(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const commit = q.commit
  if (!commit || q.notice?.commit === commit) return
  const res = await readTouched(p, commit)
  if (!res.ok) throw new Error(res.err)
  const now = fresh(q)
  if (get("project", p.id)?.archived) return
  if (!now || now.state !== "push?" || now.commit !== commit) return
  save("quest", { ...now, notice: res.notice } as Kept)
}
