/** Step 5: onto main, and told to the chat. */
import { isDeepStrictEqual } from "node:util"
import type { QuestDecision } from "../quest-decision.ts"
import { collectingRelease, lastAttempt, releaseAttempts, releaseGroup } from "./release-order.ts"
import { failBackoffMs } from "../waits.ts"
import { recordEtaReceipt } from "../eta-release.ts"
import { liveProof } from "../live-proof.ts"
import { bodyRef } from "../report-preview.ts"
import type { After } from "../after.ts"
import { acceptAfter, completeAfter, currentAfter, interruptedAfter } from "./after-result.ts"
import { closeQuestions } from "../ask.ts"
import { retainedWork } from "../worker-backup.ts"
import { finishRun, handChanged, saveHandTasks, stopProofs } from "./hand-tasks.ts"
import { cleanQuest, due } from "../cleanup.ts"
import { git } from "../git.ts"
import { needsIchorTypecheck, validIchorTypecheck } from "../ichor-typecheck.ts"
import { validAdminCoverage } from "../merged-checks.ts"
import { plannedBuild } from "../proof-build.ts"
import { projectReposDigest, taskRepo } from "../repos.ts"
import { recordPlan } from "../home.ts"
import { delivered, rested } from "../leaders.ts"
import * as liveTry from "../live-try.ts"
import { trying } from "../tryout.ts"
import { collectQuestProofs, endProof, prove, readAfterAttempt, timing as provingTiming } from "../proving.ts"
import { expectRelease, questsWait, shopFree, shopSpare, shopWait, takeReleaseShop, takeShop } from "../shop.ts"
import { all, confirmWrite, get, manualOnly, save } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import * as t3 from "../t3.ts"
import { halves, type Joined } from "../together.ts"
import { readTouched } from "../touched.ts"
import { trainsOf } from "../undo-train.ts"
import type { Project, Proof, Quest, Run } from "../types.ts"
import { reportRequesters } from "./requesters.ts"
import { reviewDecision, reviewProblem, scoutsOnly } from "../review-only.ts"
import { wakeEngine } from "../hear.ts"
import { TOGETHER_MOST, testing, landWaits, joinAll, proveAll, testFailed, suspectsOf, wakeShopWaiters } from "./together.ts"

const hasCompiledBuild = (ready: readonly Kept[]) => ready.some(q =>
  collectQuestProofs(tasksOf(q), q.proofs, q.scope).runWants.some(w => w.run && plannedBuild(w.run) === "dotnet"))
const releaseLimit = (ready: readonly Kept[]) => hasCompiledBuild(ready) ? Math.min(TOGETHER_MOST, 3) : TOGETHER_MOST
const hasIncompleteProof = (proofs: readonly Proof[] | undefined, j: Joined) =>
  !!proofs?.some(pr => pr.what.run && (pr.state === "bad" || pr.state === "runs" || pr.now?.late ||
    (pr.state === "ok" && pr.now && (pr.now.commit !== j.head || pr.now.tree !== j.tree))))
import { RELEASE, type Kept, type KeptTask, message, clean, tasksOf, branchOf, fresh } from "./kept.ts"
import { builtFrom, reportOf, deliveryMessage, about, stuck, numbers } from "./say.ts"
import { writeQuest, move, stepEvent, closeWait, times } from "./record.ts"
import { halt, over } from "./threads.ts"
import { wait, gitWait } from "./waits.ts"
import { deliveryChecks, ichorSuite } from "./after-delivery.ts"
import { markMainMoved, clashed, riding } from "./turn.ts"
import { combineRepoProofs, dropQuestBranchesAcrossRepos, isMultiRepoQuest, questTouchedRepos, repoStateOf, withRepoState } from "./quest-repos.ts"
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
  const ended = Date.now()
  const verifiedPush = now.commit === q.commit && now.state === "going" && !!p.live === (verified === "live")
  const proof = !report && verifiedPush && verified === "live" && p.live ? liveProof(now.commit, ended, p.live) : undefined
  const done = writeQuest(now, { built, ...(report && { report }), ...(proofs && { proofs }), state: "delivered", before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, ended, liveProof: proof, why: undefined, closed: false, cleaned: false },
    ...(decision ? [{ what: "decision" as const, decision }] : []), { what: "delivered" })
  const kind = report ? "report" : verified
  if (kind && (report || verifiedPush))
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
    on.push(writeQuest(now, { state: "going", releaseTurn: undefined, landing: undefined, commit: commit ?? now.commit, ...(base && { base, tip: q.tip ?? now.tip ?? now.commit }), ...(now.small && base && { onto: base }), before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, short: undefined, moved: undefined, alone: undefined, clash: undefined, turn: undefined, ride: undefined, noRide: undefined, pushed: Date.now(), why: undefined, train: trains.get(now.n) ?? now.train }, ...closeWait(now)))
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
async function landMultiRepoQuest(p: Project, q: Kept) {
  const tasks = tasksOf(q)
  const touched = questTouchedRepos(p, tasks, q)
  const tips = new Map(touched.map(r => [r.id, repoStateOf(q, r).commit]))
  const same = (x: Kept) => {
    const now = fresh(x), project = get("project", p.id)
    return !!project && !project.archived && projectReposDigest(project) === projectReposDigest(p) &&
      now?.state === "pushing" && now.reviewTask === x.reviewTask && !now.reviewOnly && now.commit === x.commit &&
      now.passed === q.passed && touched.every(r => repoStateOf(now, r).commit === tips.get(r.id))
  }
  stepEvent(q, "send")
  const plans: { repo: typeof touched[number]; joined: Joined; pushed: boolean }[] = []
  for (const r of touched) {
    const cur = fresh(q)
    if (!cur || !same(q)) return
    if (cur.repos?.[r.id]?.landing?.pushed) {
      plans.push({ repo: r, joined: { head: cur.repos[r.id]!.landing!.head, main: cur.repos[r.id]!.landing!.base, tree: "", subject: "", in: [], there: [q.n], later: [], clash: new Map(), files: new Map(), forks: new Map(), included: new Set(), older: false, newer: false, said: "" }, pushed: true })
      continue
    }
    const j = await joinAll(p, [cur], r)
    if (!same(q)) return
    if ("wait" in j) { wait(fresh(q), j); return }
    if (j.there.includes(q.n)) {
      const st = repoStateOf(cur, r)
      const head = st.landing?.head ?? st.commit ?? j.head
      const base = st.landing?.base ?? j.main
      const tip = st.landing?.tip ?? st.commit ?? head
      const nextRepos = withRepoState(cur.repos, r, { commit: head, base, tip, landing: { tip, head, base, pushed: true } })
      tips.set(r.id, head)
      save("quest", { ...cur, repos: nextRepos } as Kept)
      plans.push({ repo: r, joined: j, pushed: true })
      continue
    }
    if (j.clash.has(q.n)) { clashed(p, cur, j, r.id); return }
    if (!j.in.includes(q.n)) return
    plans.push({ repo: r, joined: j, pushed: false })
  }
  const unpushed = plans.filter(x => !x.pushed)
  // Verify every unpushed repository BEFORE pushing any of them.
  const primaryCoverage = (cur: Kept, joined: Joined) => validAdminCoverage(cur.proofs, joined,
    collectQuestProofs(tasks.filter(t => taskRepo(p, t).primary), cur.proofs, cur.scope).runWants)
  const covered = (cur: Kept, { repo, joined }: typeof unpushed[number]) => {
    const proofs = cur.proofs?.filter(pr => pr.repo ? pr.repo === repo.id : repo.primary)
    return !hasIncompleteProof(proofs, joined) &&
      (!repo.primary || !needsIchorTypecheck(p) || primaryCoverage(cur, joined))
  }
  const collected: { repo: typeof touched[number]; proofs: Proof[] }[] = []
  let nextRepos = { ...(fresh(q)?.repos ?? {}) }
  for (const item of unpushed) {
    const cur = fresh(q)
    if (!cur || !same(q)) return
    const st = repoStateOf(cur, item.repo)
    const ichor = item.repo.primary && needsIchorTypecheck(p)
    const alreadyChecked = st.tested?.tree === item.joined.tree && st.tested.commit === item.joined.head &&
      st.tested.base === item.joined.main && covered(cur, item)
    if (!alreadyChecked) {
      const repoTasks = tasks.filter(t => (t.repo ?? touched[0]!.id) === item.repo.id || (item.repo.primary && !t.repo))
      const planned = collectQuestProofs(repoTasks, cur.proofs, cur.scope).runWants.length > 0
      if (ichor || item.joined.starts || planned) {
        const shop = takeReleaseShop(p, `Going live: Q${q.n} (${item.repo.name})`)
        if (!shop) { wait(fresh(q), shopWait(p)); return }
        landWaits.delete(p.id)
        const release = !ichor && !shop.server.rented ? { current: shop } : undefined
        try {
          move(cur, { why: undefined }, ...closeWait(cur), { what: "step", step: "test", server: shop.server.id })
          const proofs = await proveAll(p, shop.server, [cur], item.joined, same, true, item.repo, release)
          if (!same(q)) return
          if ("wait" in proofs) { wait(fresh(q), proofs); return }
          const got = proofs.get(q.id) ?? []
          if (got.some(pr => pr.state === "bad")) {
            await testFailed(p, fresh(q)!, got, true, item.joined.newer, () => same(q), item.repo)
            return
          }
          collected.push({ repo: item.repo, proofs: got })
        } finally { (release?.current ?? shop).leave(); wakeShopWaiters() }
      }
      nextRepos = withRepoState(nextRepos, item.repo, {
        tested: { commit: item.joined.head, base: item.joined.main, tree: item.joined.tree, ...(item.joined.ref && { ref: item.joined.ref }), with: [q.n] },
      })
    }
    const tip = repoStateOf(cur, item.repo).commit ?? item.joined.head
    nextRepos = withRepoState(nextRepos, item.repo, {
      landing: { tip, head: item.joined.head, base: item.joined.main, pushed: false },
    })
  }
  const beforePush = fresh(q)
  if (!beforePush || !same(q)) return
  // Retain evidence from unchanged repositories when only part of the release needed a new check.
  if (collected.length) for (const repo of touched) {
    if (collected.some(item => item.repo.id === repo.id)) continue
    const proofs = beforePush.proofs?.filter(pr => pr.repo ? pr.repo === repo.id : repo.primary)
    if (proofs?.length) collected.push({ repo, proofs })
  }
  save("quest", { ...beforePush, repos: nextRepos, ...(collected.length ? { proofs: combineRepoProofs(collected) } : {}) } as Kept)
  const checked = fresh(q)
  if (!checked || !same(q) || !unpushed.every(item => covered(checked, item))) return
  // Push each unpushed repository in deterministic order, recording durable pushed state after each.
  for (const item of unpushed) {
    const cur = fresh(q)
    if (!cur || !same(q)) return
    if (!covered(cur, item)) return
    const r = await git(p, `base=$(git rev-parse "origin/$MAIN")
if [ "$base" != "$BASE" ]; then echo @moved; exit 0; fi
git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT"
git push -q origin "$COMMIT:refs/heads/$MAIN" && { echo "@pushed"; exit 0; }
git fetch -q origin
if [ "$(git rev-parse "origin/$MAIN")" != "$base" ]; then echo @moved; exit 0; fi
echo @refused; exit 9`, { COMMIT: item.joined.head, BASE: item.joined.main }, false, item.repo)
    const after = fresh(q)
    if (!after || !same(q)) return
    if (r.ok && /^@pushed$/m.test(r.out)) {
      const tip = repoStateOf(after, item.repo).commit ?? item.joined.head
      const updated = withRepoState(after.repos, item.repo, {
        commit: item.joined.head, base: item.joined.main, tip,
        landing: { tip, head: item.joined.head, base: item.joined.main, pushed: true },
      })
      tips.set(item.repo.id, item.joined.head)
      save("quest", { ...after, repos: updated } as Kept)
      markMainMoved(p, after, undefined, item.repo.id)
      continue
    }
    if (/^@moved$/m.test(r.out)) return
    if (!r.ready || r.lost || r.ok || !/^@refused$/m.test(r.out)) { wait(after, gitWait(r.err)); return }
    stuck(after, `It could not be pushed to ${item.repo.name}: ${r.err}`, "send")
    return
  }
  const done = fresh(q)
  if (!done || !same(q)) return
  const primary = touched[0]!
  const pst = repoStateOf(done, primary)
  landed(p, [done], pst.commit ?? done.commit, pst.base)
}

export async function land(p: Project, scheduled = false): Promise<boolean> {
  const ready = (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "pushing" && !q.reviewOnly && !!q.commit)
  if (!ready.length) { landWaits.delete(p.id); return true }
  const multi = (q: Kept) => isMultiRepoQuest(p, tasksOf(q), q)
  const group = releaseGroup(ready, multi, releaseLimit(ready))
  if (!group.length) { landWaits.delete(p.id); return true }
  const turns = releaseAttempts(ready, group)
  for (const [i, q] of group.entries()) move(q, { releaseTurn: turns[i] })
  const current = (q: Kept, i: number) => {
    const cur = fresh(q)
    return cur && cur.state === "pushing" && cur.commit === q.commit && cur.releaseTurn?.at === turns[i]!.at ? cur : undefined
  }
  try {
    if (multi(group[0]!)) await landMultiRepoQuest(p, group[0]!)
    else await landGroup(p, group)
    for (const [i, q] of group.entries()) {
      const cur = current(q, i)
      if (cur?.releaseTurn?.errors) move(cur, { releaseTurn: { ...cur.releaseTurn, errors: undefined } })
    }
    return true
  } catch (e) {
    if (!scheduled) throw e
    landWaits.delete(p.id)
    // A broken secondary repository cannot consume another batch's retries.
    const why = message(e)
    for (const [i, q] of group.entries()) {
      const cur = current(q, i)
      if (!cur) continue
      const turn = turns[i]!, errors = (turn.errors ?? 0) + 1
      console.error("release.failed", { project: p.id, n: q.n, errors, stage: "join-or-check" })
      if (errors >= 6) stuck(cur, why, "error")
      else wait(move(cur, { releaseTurn: { ...turn, errors, until: Date.now() + failBackoffMs(errors) } }), why)
    }
    return false
  }
}

async function landGroup(p: Project, group: Kept[]) {
  const ichor = needsIchorTypecheck(p)
  // A different passenger or a replacement tip invalidates the candidate, even when the count is unchanged.
  const train = (q: Kept) => JSON.stringify(riding(q).map(o => [o.id, o.commit, o.passed, o.tip]))
  const trains = new Map(group.map(q => [q.id, train(q)]))
  const same = (q: Kept) => {
    const now = fresh(q), project = get("project", p.id)
    return !!project && !project.archived && project.branch === p.branch && project.url === p.url && project.live === p.live &&
      now?.state === "pushing" && (!now.wait?.owner || (!!q.wait?.owner && now.wait.n === q.wait.n && now.wait.key === q.wait.key)) &&
      now.reviewTask === q.reviewTask && !now.reviewOnly && now.commit === q.commit && now.tip === q.tip && now.passed === q.passed && now.base === q.base &&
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
  // A clean tip can conflict only with another member of this batch. Give
  // it its own turn even if the competing release is interrupted again.
  for (const q of group) if (j.later.includes(q.n) && same(q)) move(q, { alone: true })
  const inside = group.filter(q => j.in.includes(q.n))
  if (!inside.length || !inside.every(same)) return
  const checked = (q: Kept) => q.tested?.tree === j.tree && q.tested.commit === j.head && q.tested.base === j.main &&
    !hasIncompleteProof(q.proofs, j) &&
    (!ichor || (validIchorTypecheck(q.proofs, j.head, j.tree) && validAdminCoverage(q.proofs, j,
      collectQuestProofs(tasksOf(q), q.proofs, q.scope).runWants)))
  if (!inside.every(checked) && !(await testLanding(p, inside, j, same))) return
  // Somebody stopped or paused one of them meanwhile: the others go without it, the next time.
  if (!inside.every(same) || !inside.every(q => checked(fresh(q)!))) return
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
    const shop = !ichor && j.starts && !(merged && (extra || planned)) ? { server: undefined, leave: () => {} } : takeReleaseShop(p, `Going live: ${numbers(nums)}`)
    if (!shop) {
      // The Git probe alone must not spend the first workshop turn or
      // freeze a singleton while compatible approvals arrive. Preserve
      // any previously attempted cohort and its exact build handoff.
      for (const q of group) if (same(q)) {
        const cur = fresh(q)!
        if (!lastAttempt(q) && !("releaseBuilds" in cur && cur.releaseBuilds) && lastAttempt(cur)) move(cur, { releaseTurn: undefined })
        wait(fresh(q), shopWait(p))
      }
      return false
    }
    landWaits.delete(p.id)
    // A concurrent Ichor compiler and a rented workshop keep their own
    // reservations. Only an owned release can hand its slot to a peer.
    const release = shop.server && !shop.server.rented && !ichor
      ? { current: { server: shop.server, leave: shop.leave } } : undefined
    try {
      for (const q of group) if (same(q)) {
        const now = fresh(q)!, others = nums.filter(n => n !== q.n)
        move(now, { why: undefined }, ...closeWait(now), { what: "step", step: "test", ...(shop.server && { server: shop.server.id }), ...(others.length && { why: `Together with ${numbers(others)}.` }) })
      }
      const proofs = await proveAll(p, shop.server, group, j, same, true, undefined, release)
      if ("wait" in proofs) { for (const q of group) if (same(q)) wait(fresh(q), proofs); return false }
      if (group.some(q => proofs.get(q.id)!.some(pr => pr.state === "bad"))) {
        if (group.length === 1) { if (same(group[0]!)) await testFailed(p, fresh(group[0]!)!, proofs.get(group[0]!.id)!, true, j.newer, () => same(group[0]!)); return false }
        // The others go live first. Each of these is tried by itself after that.
        const [likely] = halves(group, await suspectsOf(proofs, group, j.files))
        for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, proofs: q.proofs, ...(likely.includes(q) && { alone: true }) } as Kept)
        return false
      }
      for (const q of group) if (same(q)) {
        const current = fresh(q)!, completed = proofs.get(q.id)!
        if (!isDeepStrictEqual(current.proofs, completed)) save("quest", { ...current, proofs: completed } as Kept)
      }
    } finally { (release?.current ?? shop).leave(); wakeShopWaiters() }
  }
  for (const q of group) if (same(q)) {
    const current = fresh(q)!, tested = { commit: j.head, base: j.main, tree: j.tree, ...(j.ref && { ref: j.ref }), with: nums }
    if (("releaseBuilds" in current && current.releaseBuilds) || !isDeepStrictEqual(current.tested, tested)) save("quest", { ...current, tested, releaseBuilds: undefined } as Kept)
  }
  return true
}

export const WHOLE = "The whole check of what is live"
/** Bounds on waiting for a workshop. A running retry has its own command limit. */
export const afterTiming = { waitMs: 10 * 60_000, retryWaitMs: 10 * 60_000 }
/** The whole check of what is live. Failures are reported privately. */
export function afterTick(project: Project, run = prove, read = readAfterAttempt, cancel = endProof) {
  if (manualOnly) return
  const p = get("project", project.id)
  if (!p || p.archived) return
  const a = p.after, key = `after ${p.id}`
  if (a?.state !== "waits" || busy.has(key) || (fails.get(key)?.until ?? 0) > Date.now()) return
  const suite = needsIchorTypecheck(p) && ichorSuite(a.run)
  const retry = a.interrupted
  const failed = (why: string) => console.error("The whole check after going live:", why)

  // Reading an existing receipt takes no workshop and must precede even the expiry check.
  const reconcile = async (head: After, wait?: { wait: string; executionTimeout?: boolean }) => {
    const attempt = head.attempt!
    const server = get("server", attempt.server)
    if (!currentAfter(p.id, head)) return
    const what = { ...head.run, minutes: head.run.minutes ?? attempt.limitSec / 60 }
    const receipt = server ? await read(server, p, head.commit, what, attempt).catch(() => undefined) : undefined
    if (!currentAfter(p.id, head)) return
    if (receipt?.state === "done" && await acceptAfter(p, head, suite, receipt.proof)) return
    const cur = currentAfter(p.id, head)
    if (!cur) return
    const expired = Date.now() >= attempt.started + attempt.limitSec * 1000 + afterTiming.retryWaitMs
    const label = `$ ${head.run.run}\n${attempt.server}: `
    if (receipt?.state === "absent") {
      // An execution transport failure is different from prepRepo returning a wait.
      const execution = wait?.executionTimeout || wait?.wait === "Waiting for the worker's post-release result."
      if (cur.after.yielding && !suite && !attempt.retry) {
        // Ordinary background checks resume after yielding their workshop.
        save("project", { ...cur, after: { ...cur.after, attempt: undefined, yielding: undefined, on: undefined } })
        return
      }
      if (cur.after.yielding || execution) {
        return interruptedAfter(p, head, suite, null, label + (execution && wait ? wait.wait : "Interrupted for a waiting quest."))
      }
      if (wait && !attempt.retry && !expired) {
        // Preparation did not reach the worker command. Preserve normal scheduler backoff.
        save("project", { ...cur, after: { ...cur.after, attempt: undefined, on: undefined } })
        throw new Error(wait.wait)
      }
      if (expired && !attempt.retry && suite) return interruptedAfter(p, head, suite, null, label + "No worker result.")
    }
    if (expired) {
      return completeAfter(p, head, "bad", label + (attempt.retry ? "The retry" : "The check") + " did not return a result.", true)
    }
    if (receipt?.state === "running" && server && (cur.after.yielding || questsWait() || landWaits.size)) {
      if (!cur.after.yielding) save("project", { ...cur, after: { ...cur.after, yielding: true } })
      await cancel(server, p, head.commit, attempt.id)
    }
  }
  if (a.attempt) return once(key, () => reconcile(a), failed)
  // An old started retry has no attempt identity. Never mint another retry for it.
  if (retry) {
    const deadline = retry.started === undefined ? retry.at : retry.started + Math.min(30, a.run.minutes ?? 30) * 60_000
    if (Date.now() > deadline + afterTiming.retryWaitMs) {
      const reason = retry.started !== undefined ? "The retry did not return a result." : "No owned workshop opened for the retry."
      return once(key, () => completeAfter(p, a, "bad", `$ ${a.run.run}\n${retry.server}: ${retry.code === null ? "timed out" : "exit " + retry.code}. ${reason}`, true), failed)
    }
    if (retry.started !== undefined) return
  }
  const quests = all("quest") as Kept[]
  const landing = landWaits.size > 0 || quests.some(q => q.state === "pushing")
  const quiet = !landing && !testing.size && !quests.some(q => q.state === "judging" && !q.judge && !(q.clash && q.passed))
  if (questsWait() || (landing && (suite || !shopSpare(p)))) return
  let submitted = false
  const end = () => {
    const cur = currentAfter(p.id, head)
    if (!cur) return
    save("project", { ...cur, after: { ...cur.after, yielding: true } })
    if (submitted && shop) void cancel(shop.server, p, head.commit, attempt.id).catch(() => undefined)
  }
  const own = () => suite || quiet ? takeShop(p, WHOLE, "own", undefined, end) : undefined
  const rented = () => !suite || shopSpare(p) ? takeShop(p, WHOLE, "rented", undefined, end) : undefined
  const shop = retry ? own() : suite ? own() ?? rented()
    : rented() ?? (Date.now() - a.at > afterTiming.waitMs ? own() : undefined)
  if (!shop) return
  const want = suite && !shop.server.rented && a.run.minutes === undefined ? { ...a.run, minutes: retry ? 30 : 15 } : a.run
  const minutes = want.minutes && Number.isFinite(want.minutes) && want.minutes > 0 ? Math.min(30, want.minutes) : 5
  const started = Date.now()
  const limitSec = provingTiming.seconds !== undefined ? Math.max(1, Math.round(provingTiming.seconds)) : Math.max(1, Math.round(minutes * 60))
  const attempt = { id: crypto.randomUUID(), server: shop.server.id, started, retry: !!retry, limitSec }
  const head: After = { ...a, attempt, on: { server: attempt.server, since: started },
    interrupted: retry && { ...retry, started } }
  save("project", { ...p, after: head })
  once(key, async () => {
    try {
      await confirmWrite("project", p.id)
      const cur = currentAfter(p.id, head)
      if (!cur) return
      if (cur.after.yielding) {
        save("project", { ...cur, after: { ...cur.after, attempt: undefined, yielding: undefined, on: undefined, interrupted: retry } })
        return
      }
      submitted = true
      // A transport promise may outlive its worker. Only the receipt can settle it after the deadline.
      const remaining = started + attempt.limitSec * 1000 + afterTiming.retryWaitMs - Date.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const res = await Promise.race([
        run(p, { commit: head.commit, wants: [want], on: shop.server, stay: true, noRetry: true, afterAttempt: attempt }),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(0, remaining)) }),
      ]).finally(() => clearTimeout(timer))
      if (!currentAfter(p.id, head)) return
      if (!res) return await reconcile(head)
      if ("wait" in res) return await reconcile(head, res)
      if (!res.proofs[0] || !await acceptAfter(p, head, suite, res.proofs[0])) await reconcile(head)
    } finally {
      shop.leave()
      const cur = currentAfter(p.id, head)
      if (cur?.after.on) save("project", { ...cur, after: { ...cur.after, on: undefined } })
      wakeShopWaiters()
    }
  }, failed)
}

const activeLandIds = new Map<string, Set<string>>()
const landRerun = new Set<string>()

export function landTick(p: Project) {
  const some = (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "pushing")
  if (!some.length) return void landWaits.delete(p.id)
  if (testing.size && !landWaits.has(p.id) && trying.own(p) && collectingRelease(some, RELEASE.everyMs)
      && [...testing].some(id => get("quest", id)?.project === p.id)) {
    for (const q of some) wait(q, { wait: "Grouping finished work for the next release check.", cause: "quest" })
    return
  }
  const ahead = p.live ? (all("quest") as Kept[]).find(q => q.project === p.id && q.state === "going" && Date.now() - (q.pushed ?? 0) < liveTry.tryTiming.checkMs) : undefined
  if (ahead) { landWaits.delete(p.id); for (const q of some) wait(q, { wait: `Quest ${ahead.n} goes live first. Then it is this one's turn.`, cause: "quest" }); return }
  for (const q of some) if (!q.commit) move(q, { state: "judging", judge: undefined })
  const ready = some.filter(q => q.commit && !q.reviewOnly)
  if (!ready.length) return void landWaits.delete(p.id)
  if (!releaseGroup(ready, q => isMultiRepoQuest(p, tasksOf(q), q), releaseLimit(ready)).length) return void landWaits.delete(p.id)
  const key = `land ${p.id}`
  if (busy.has(key)) {
    const seen = activeLandIds.get(p.id)
    if (seen && ready.some(q => !seen.has(q.id))) landRerun.add(p.id)
    return
  }
  if (landWaits.has(p.id) && !shopFree(p)) return
  const finish = expectRelease(p.id)
  once(key, async () => {
    activeLandIds.set(p.id, new Set(ready.map(q => q.id)))
    let ok = false
    try {
      ok = await land(p, true)
    } finally {
      const held = landWaits.has(p.id)
      finish()
      const released = held && !landWaits.has(p.id)
      activeLandIds.delete(p.id)
      const rerun = landRerun.delete(p.id)
      if (ok && rerun && !landWaits.has(p.id)) {
        const proj = get("project", p.id)
        const stillAhead = proj?.live && (all("quest") as Kept[]).some(q => q.project === p.id && q.state === "going" && Date.now() - (q.pushed ?? 0) < liveTry.tryTiming.checkMs)
        if (proj && !proj.archived && !stillAhead && (all("quest") as Kept[]).some(q => q.project === p.id && q.state === "pushing")) {
          wakeEngine()
        }
      } else if (ok && released) {
        wakeShopWaiters()
      }
    }
  }, () => { landWaits.delete(p.id) })
  if (!busy.has(key)) finish()
}

/**
 * The work of a quest is on the main branch already, put there by hand and not by its agents: they stop, and the quest goes on
 * from there as if Ichor had pushed it. So nothing is built twice, and what waited for it starts.
 */
export async function byHand(quest: Quest, commit: string, gets = ""): Promise<void> {
  const open = () => { const q = fresh(quest); return q && !["delivered", "stopped", "going", "pushing"].includes(q.state) ? q : undefined }
  const p = get("project", quest.project)
  const initial = open()
  if (!p || p.archived || !initial) throw new Error("This quest is over or goes live already.")
  const repositories = projectReposDigest(p)
  const current = (allowJudging = false) => {
    const q = open(), project = get("project", p.id)
    if (!q || !project || project.archived || q.project !== project.id || projectReposDigest(project) !== repositories ||
        q.n !== initial.n || (q.state !== initial.state && !(allowJudging && initial.state === "working" && q.state === "judging")) ||
        (q.wait?.owner && q.wait.n !== initial.wait?.n)) throw handChanged()
    if (reviewDecision(q, tasksOf(q))) throw new Error(scoutsOnly)
    return q
  }
  if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new Error("That is no commit.")
  const g = await git(p, `git fetch -q origin; c=$(git rev-parse -q --verify "$COMMIT^{commit}") && git merge-base --is-ancestor "$c" "origin/$MAIN" && echo "@on $c"`, { COMMIT: commit })
  const full = /^@on ([0-9a-f]{40,64})$/m.exec(g.out)?.[1]
  if (!g.ready) throw new Error(gitWait(g.err).wait)
  if (!full) throw new Error(`This commit is not on ${p.branch}.`)
  const check = await saveHandTasks(full, current)
  const q = current(true)
  check(q)
  clearQuestHelp(q.id)
  closeQuestions(q, "Finished by hand.")
  const now = current(true)
  check(now)
  goingState.delete(q.id)
  writeQuest(now, {
    ...(now.proofs && { proofs: stopProofs(now.proofs) }),
    state: "going", commit: full, pushed: Date.now(), leader: finishRun(now.leader), judge: finishRun(now.judge), short: undefined, moved: undefined, left: undefined,
    before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, help: undefined, advice: undefined, ended: undefined, why: undefined, closed: false, cleaned: false, cleanup: undefined, train: undefined,
    ...(clean(gets, 600) && { built: clean(gets, 600) }),
  }, ...closeWait(now), { what: "pushing" })
  await confirmWrite("quest", q.id)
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
    // Distinct thread IDs and branch fallbacks can map to the very same Git ref.
    const reserved = new Set([...held.threads, ...held.branches, ...[...held.snapshots].map(sha => "writer-" + sha)]
      .map(thread => t3.parkedRef({ thread })))
    const parked = threadIds.map(thread => t3.parkedRef({ thread })).filter(ref => !reserved.has(ref)).join(" ")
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
      await dropQuestBranchesAcrossRepos(proj, now, env, drop, true)
    } else if (now.state === "stopped") {
      await dropQuestBranchesAcrossRepos(proj, now, env, drop, false)
    }
  } : undefined
  await cleanQuest(cur, { after: dropBranches })
}

/** Reads the real changes once for a quest waiting in `push?`. Never moves state, sends live, writes `why`, or marks stuck. */
export async function readQuestNotice(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const commit = q.commit
  if (!commit || q.notice?.commit === commit) return
  const touched = questTouchedRepos(p, tasksOf(q), q)
  if (!isMultiRepoQuest(p, tasksOf(q), q)) {
    const res = await readTouched(p, commit)
    if (!res.ok) throw new Error(res.err)
    const now = fresh(q)
    if (get("project", p.id)?.archived) return
    if (!now || now.state !== "push?" || now.commit !== commit) return
    save("quest", { ...now, notice: res.notice } as Kept)
    return
  }
  const rank = { no: 0, unsure: 1, yes: 2 } as const
  const tbRank = { yes: 0, partly: 1, unsure: 2, no: 3 } as const
  let merged: Quest["notice"]
  for (const r of touched) {
    const rc = repoStateOf(q, r).commit
    if (!rc) continue
    const res = await readTouched(p, rc, r.id)
    if (!res.ok) throw new Error(res.err)
    if (!merged) {
      merged = { ...res.notice, commit }
      continue
    }
    const areas = { ...merged.areas }
    for (const k of ["payments", "taxes", "signin", "data"] as const) {
      const a = areas[k], b = res.notice.areas[k]
      if (rank[b.state] > rank[a.state]) areas[k] = { ...b, files: b.files?.map(f => `${r.id}:${f}`) }
    }
    const takeBack = tbRank[res.notice.takeBack.state] > tbRank[merged.takeBack.state] ? res.notice.takeBack : merged.takeBack
    merged = {
      commit,
      at: Math.max(merged.at, res.notice.at),
      areas,
      takeBack,
      ...(merged.incomplete || res.notice.incomplete ? { incomplete: [merged.incomplete, res.notice.incomplete].filter(Boolean).join("; ") } : {}),
    }
  }
  const now = fresh(q)
  if (get("project", p.id)?.archived || !merged) return
  if (!now || now.state !== "push?" || now.commit !== commit) return
  save("quest", { ...now, notice: merged } as Kept)
}
