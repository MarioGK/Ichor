/** Step 6: is it live, does the page open, and back when it is broken. */
import { wakeEngine } from "../hear.ts"
import { git } from "../git.ts"
import { currentTarget, releaseVersion, versionKey } from "./release-version.ts"
import { hide } from "../secret.ts"
import { clearQuestHelp } from "../stuck.ts"
import { lateMates, recoverIncluded, timedOut } from "./reconcile-live.ts"
import { probe } from "../going.ts"
import * as liveTry from "../live-try.ts"
import { apart as partAgain, bringBack, takeBack } from "../takeback.ts"
import { trying } from "../tryout.ts"
import { all, get, manualOnly, save } from "../store.ts"
import { rememberRange } from "../undo.ts"
import type { Project, Proof, Quest } from "../types.ts"
import { tellChat } from "../waits.ts"
import { type Kept, message, branchOf, fresh } from "./kept.ts"
import { type Event, writeQuest, move, closeWait } from "./record.ts"
import { stuck, numbers } from "./say.ts"
import { addRepairTask } from "./orders.ts"
import { markMainMoved } from "./turn.ts"
import { deliver } from "./land.ts"

/** Timings for watching a live deployment; replaceable in trials. */
export const liveTiming = { pollMs: 10_000, waitMs: 30 * 60_000 }
/** Timings for retrying pre-"Go live" diff reading on Git failures; replaceable in tests. */
export const noticeTiming = { baseMs: 2_000, maxMs: 60_000, tries: 4 }

export const goingState = new Map<string, { at: number; seen?: string; checked?: number; answered?: boolean }>()
export const LOOKING = "It is live. Ichor opens the page and looks whether all is well."
export const hostOf = (url: string) => { try { return new URL(url).host } catch { return url } }

/** All that reached the main branch as this one version and wait until it is live. */
export const mates = (p: Project, commit?: string) => (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "going" && !!commit && q.commit === commit).sort((a, b) => a.n - b.n)
export const liveTries = new Map<string, Promise<void>>()
const requestedBack = (p: Project, commit: string) => all("quest").find(q =>
  q.backWanted && q.state === "going" && q.project === p.id && q.commit === commit)

function tracking(p: Project, q: Quest) {
  const project = currentTarget(p), now = fresh(q)
  if (!project || !now || project.backCheck?.quests.includes(now.n)) return
  if (now.pushed === undefined && !now.events?.some(e => e.what === "pushing" || e.step === "send")) return
  return now.project === p.id && now.state === "going" && now.commit === q.commit &&
    now.pushed === q.pushed && !now.broke && !now.backWanted && !now.undo && !now.resuming &&
    !now.questions?.some(x => x.state === "open") ? now : undefined
}

/** It is live: the page is opened once for all that went live with this version, and what is seen decides how it goes on. */
export function afterLive(p: Project, q: Kept, historical = false, verify = git): Promise<void> {
  const commit = q.commit ?? "", key = versionKey(p, commit)
  let run = liveTries.get(key)
  if (!run) {
    liveTries.set(key, run = (async () => {
      const group = mates(p, commit).filter(o => tracking(p, o))
      for (const o of group) move(o, { why: LOOKING })
      // Whatever keeps it from looking is no fault of the quest.
      const r = await liveTry.tryLive(p, p.tried).catch(e => { console.error("The live page could not be tried:", message(e)); return undefined })
      const now = currentTarget(p)
      if (!now?.live || requestedBack(now, commit)) return
      const all_ = group.flatMap(o => tracking(now, o) ?? [])
      const active = all_.length > 0 && !historical && !all_.some(o => o.recoveredRelease === commit)
      if (r?.hard.length) {
        // A later release may own the current page. Never roll it back or
        // replace its baseline on behalf of an old timeout.
        if (active && !manualOnly && trying.own(now)) return await giveBack(now, all_, r.hard)
        for (const o of all_) stuck(o, liveTry.askBack(r.hard), "live", { broke: { saw: r.hard, at: Date.now() } })
        return
      }
      // A later version can confirm an entire timed-out release. Never roll back
      // historical work or overwrite the current baseline for a late check alone.
      if (r?.tried.checks.some(c => c.what === "page" && c.ok)) {
        for (const late of lateMates(now, commit)) {
          clearQuestHelp(late.id)
          const resumed = move(late, { state: "going", recoveredRelease: commit, help: undefined, godNote: undefined, why: LOOKING }, { what: "resumed" })
          if (resumed) all_.push(resumed)
        }
      }
      if (active && r && now.tried === p.tried && liveTry.clear(r.tried, trying.own(now))) save("project", { ...now, tried: { ...r.tried, commit }, backs: undefined })
      const opened = !!r && r.tried.checks.some(c => c.what === "page" && c.ok)
        && r.tried.checks.every(c => (c.what !== "page" && c.what !== "signin") || c.ok)
        && (!trying.own(now) || (r.tried.how === "browser" && r.tried.checks.some(c => c.what === "signin")))
      await checkReleasePages(now, all_, opened)
      if (r && all_.length && currentTarget(now)) {
        const recovered = await recoverIncluded(now, commit, r.tried, verify)
        if (recovered) await checkReleasePages(now, recovered, true)
      }
      if (r?.soft.length && currentTarget(now) && all_.some(o => fresh(o)?.state === "delivered")) {
        tellChat(`live-check-${p.id}-${commit}`, p.id, hide(liveTry.softNotice(all_, r.soft)), { ownerOnly: true })
      }
    })().finally(() => liveTries.delete(key)))
  }
  return run
}

/** Takes what these quests brought back from the main branch with a new commit, and opens them again. */
export async function giveBack(p: Project, group: Kept[], saw: string[]): Promise<void> {
  const first = group[0]
  if (!first?.commit) return
  const broke = { saw, at: Date.now() }, one = group.length === 1
  const r = await takeBack(p, { from: group.find(q => q.base)?.base, commit: first.commit, n: first.n, title: one ? first.title : `with ${numbers(group.slice(1).map(q => q.n))}` })
  if ("why" in r) {
    if (r.why === "waits") throw new Error(r.err || "Git is not ready.")
    for (const q of group) stuck(q, `${liveTry.askBack(saw)} But that does not work by itself: ${r.why === "conflict" ? "something newer builds on it" : "what was there before is not known"}. It needs a repair on top.`, "live", { broke, backWanted: undefined })
    return
  }
  markMainMoved(p)
  for (const q of group) {
    const b = one ? await bringBack(p, { branch: branchOf(q), back: r.back, n: q.n, title: q.title }) : await partAgain(p, { branch: branchOf(q), base: q.base, tip: q.tip ?? q.commit, back: r.back, n: q.n, title: q.title })
    const now = fresh(q)
    if (now?.state !== "going") continue
    goingState.delete(q.id)
    const clean_: Partial<Kept> = { earlier: rememberRange(now), pushed: undefined, base: undefined, tip: undefined, broke: undefined, backWanted: undefined, tested: undefined, provedCommit: undefined, judge: undefined, short: undefined, moved: undefined, why: undefined, train: undefined }
    const ev: Event = { what: "back", n: now.round, cause: "fault", repairSource: "live", why: saw.join(" ") }
    if ("why" in b) stuck(now, `It broke the live page and is taken back: ${saw.join(" ")} Its work could not be put on its own branch again${b.err ? ` (${b.err.slice(0, 300)})` : ""}.`, "live", clean_, ev)
    // One of several: which one it was shows when each goes live alone.
    else if (!one) writeQuest(now, { ...clean_, commit: b.head, alone: true, state: get("project", p.id)?.push === "ask" ? "push?" : "pushing" }, ev)
    else { const open = writeQuest(now, { ...clean_, commit: b.head, state: "working", tries: 0 }, ev); addRepairTask(open, [liveTry.mend(saw)], { title: "Repair what broke when it was live", files: b.files }) }
  }
  const cur = get("project", p.id) ?? p, backs = [...(cur.backs ?? []), first.n], stop = backs.length >= 2 && cur.push === "alone"
  save("project", { ...cur, backs: stop ? undefined : backs, ...(stop && { push: "ask" as const }), backCheck: { commit: r.back, quests: group.map(q => q.n), saw, at: Date.now() } })
  if (stop) {
    for (const o of all("quest") as Kept[]) if (o.project === p.id && o.state === "pushing") move(o, { state: "push?", why: undefined }, ...closeWait(o))
    tellChat(`backs-ask-${p.id}-${r.back.slice(0, 12)}`, p.id, liveTry.TWO_IN_A_ROW, { asks: true })
  }
}

/** Once the version that takes something back runs, the page is looked at again, and the God says how it ended. */
export async function backTick(p: Project) {
  const c = p.backCheck
  if (!c || !p.live) return
  const quests = c.quests.map(n => ({ n })), say = (well?: boolean) => {
    const now = currentTarget(p)
    if (now?.backCheck?.commit !== c.commit) return
    save("project", { ...now, backCheck: undefined })
    // The owner took it back: the quest says that the live page runs without it.
    if (c.asked && well !== undefined) for (const q of all("quest") as Kept[]) if (q.project === p.id && c.quests.includes(q.n) && q.undo?.back === c.commit) writeQuest(q, { undo: { ...q.undo, seen: true, ...(well === false && { bad: true }) } })
    tellChat(`takeback-${p.id}-${c.commit.slice(0, 12)}`, p.id, c.asked ? liveTry.takenOut(c.quests[0]!, well === undefined ? "unseen" : well ? "well" : "bad") : liveTry.takenBack(quests, c.saw, well))
  }
  const res = await probe.running(p.live), runs = "commit" in res ? res.commit.trim().toLowerCase() : ""
  if (currentTarget(p)?.backCheck?.commit !== c.commit) return
  if (runs.length >= 7 && c.commit.startsWith(runs)) { const r = await liveTry.tryLive(p, p.tried); return say(!r.hard.length) }
  if (Date.now() - c.at > liveTry.tryTiming.checkMs) return say()
  await Bun.sleep(liveTiming.pollMs)
}

/** How the page looks before anything new comes, so that an old fault is not blamed on the next quest. */
export async function baseline(p: Project) {
  const r = await liveTry.tryLive(p)
  const now = get("project", p.id)
  if (now && !now.tried && liveTry.clear(r.tried, trying.own(now))) save("project", { ...now, tried: { ...r.tried, commit: "" } })
}

// Share the release check, but keep each quest's page results and timeout.
// A quest with many pages keeps its existing fan-out and runs on its own.
async function checkReleasePages(p: Project, group: readonly Kept[], verified: boolean) {
  let start = 0
  while (start < group.length) {
    let end = start, pages = 0
    while (end < group.length) {
      const count = group[end]!.proofs?.filter(pr => pr.what.page && pr.state !== "ok").length ?? 0
      if (end > start && pages + count > 6) break
      pages += count
      end++
    }
    const outcomes = await Promise.allSettled(group.slice(start, end).map(q => checkPagesAndDeliver(p, q, verified)))
    for (const result of outcomes) if (result.status === "rejected") throw result.reason
    start = end
  }
}

/** Opens any `page` proofs on the workspace's live host (at most 10s, never stops delivery), then delivers. */
export async function checkPagesAndDeliver(p: Project, q: Quest, verified = false): Promise<Kept | undefined> {
  const now = tracking(p, q)
  if (!now) return
  const proofs = now.proofs ?? []
  const live = p.live
  if (live && proofs.some(pr => pr.what.page && pr.state !== "ok")) {
    const timeout = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => timeout.resolve(undefined), 10_000)
    const updated = await Promise.race([
      Promise.all(proofs.map(async (pr): Promise<Proof> => {
        if (!pr.what.page || pr.state === "ok") return pr
        const r = await probe.page(pr.what.page, live).catch(e => ({ why: message(e) }))
        if ("why" in r) return { ...pr, state: "none", ...("status" in r && r.status !== undefined ? { status: r.status } : {}), why: r.why }
        if (r.status >= 200 && r.status < 300) return { ...pr, state: "ok", status: r.status, why: undefined }
        return { ...pr, state: "none", status: r.status, why: `The page answered with HTTP ${r.status}.` }
      })),
      timeout.promise,
    ]).finally(() => clearTimeout(timer)) ?? proofs.map(pr =>
      pr.what.page && pr.state !== "ok" ? { ...pr, state: "none" as const, why: "It took too long." } : pr,
    )
    const after = tracking(p, now)
    if (!after || after.proofs !== proofs || (after.commit && requestedBack(p, after.commit))) return
    save("quest", { ...after, proofs: updated } as Kept)
  } else if (now.commit && requestedBack(p, now.commit)) return
  return deliver(p, now, verified ? "live" : undefined)
}

const retryAt = new Map<string, number>()

/** One read per timed-out release per minute, even after an engine restart. */
export async function reconcileLive(p: Project, q: Kept, run = git) {
  if (!p.live || p.archived || !q.commit || !timedOut(q)) return
  const key = versionKey(p, q.commit)
  if (liveTries.has(key) || (retryAt.get(key) ?? 0) > Date.now()) return
  for (const [id, until] of retryAt) if (until <= Date.now()) retryAt.delete(id)
  retryAt.set(key, Date.now() + 60_000)
  if (!(await releaseVersion(p, q.commit, run)).included) return
  const cur = currentTarget(p)
  if (!cur) return
  const late = lateMates(cur, q.commit)[0]
  if (late) await afterLive(cur, late, true, run)
  if (!lateMates(cur, q.commit).length) retryAt.delete(key)
}

// A shared rollback owns the release until every member has its repair branch.
// An outstanding poll must not time out or deliver a sibling in the meantime.
async function rollbackRelease(p: Project, commit: string | undefined, saw: string[]): Promise<void> {
  if (!commit) return
  const key = versionKey(p, commit)
  const current = liveTries.get(key)
  if (current) {
    await current
    const now = currentTarget(p)
    const request = now && requestedBack(now, commit)
    if (now && request) return rollbackRelease(now, commit, request.broke?.saw ?? [])
    return
  }
  const pending = giveBack(p, mates(p, commit), saw).finally(() => liveTries.delete(key))
  liveTries.set(key, pending)
  return pending
}

export async function going(p: Project, q: Kept, run = git) {
  const proj = currentTarget(p)
  if (!proj || fresh(q) !== q || q.state !== "going" || q.project !== p.id) return
  const commit = q.commit
  if (q.backWanted) return rollbackRelease(proj, commit, q.broke?.saw ?? [])
  if (!commit) { goingState.delete(q.id); return void move(q, { state: "judging", judge: undefined, pushed: undefined }) }
  if (!tracking(proj, q)) return
  const pushed = q.pushed ?? Date.now()
  if (q.pushed === undefined) {
    const saved = move(q, { pushed })
    if (!saved) return
    q = saved
  }
  const checking = liveTries.get(versionKey(proj, commit))
  if (checking) return checking
  const prev = goingState.get(q.id)
  const started = Date.now()
  // Check short deployments sooner. Back off immediately on an unavailable host.
  const interval = prev?.answered && started - pushed < 30_000 ? Math.min(3_000, liveTiming.pollMs) : liveTiming.pollMs
  if (prev && started - prev.at < interval) return
  goingState.set(q.id, { at: started })

  const cacheMs = Math.min(60_000, 6 * liveTiming.pollMs)
  // A poll that crosses the deadline still needs a fresh final check.
  const overTime = started - pushed >= liveTiming.waitMs
  const cached = !overTime && started - (prev?.checked ?? 0) < cacheMs ? prev?.seen : undefined
  const { response: res, included, later, older } = await releaseVersion(proj, commit, run, cached)
  const now = tracking(proj, q), curProj = currentTarget(proj)
  if (!now || !curProj || requestedBack(curProj, commit)) { goingState.delete(q.id); return }
  if (included) {
    if (!curProj.live) return void deliver(curProj, now, "repository")
    return afterLive(curProj, now, later, run)
  }
  if (!curProj.live) return

  if (liveTries.has(versionKey(curProj, commit))) return
  // Ichor itself could not even start with it, twice, so the version before runs on.
  const never = trying.failed(curProj, now.commit ?? commit)
  if (never && (manualOnly || now.recoveredRelease === commit)) return stuck(now, never, "live")
  if (never) return rollbackRelease(curProj, commit, [never])

  const observed = { at: Date.now(), seen: older, checked: older && older === cached ? prev?.checked : started, answered: "commit" in res }
  goingState.set(q.id, observed)
  // An engine tick just before the next probe would add a whole tick of latency.
  // Wake the normal queue at the deadline, without probing a failed host more often.
  if (observed.answered && observed.at - pushed < 30_000 && liveTiming.pollMs >= 3_000) {
    setTimeout(() => {
      if (goingState.get(q.id) === observed && tracking(proj, q)) wakeEngine()
    }, 3_000).unref()
  }
  const host = hostOf(curProj.live)
  if ("commit" in res) {
    const running = res.commit.trim().toLowerCase().slice(0, 9)
    if (overTime) {
      goingState.delete(q.id)
      return stuck(now, `It is on ${curProj.branch}, but ${host} still runs ${running} after 30 minutes.`, "live")
    }
    const why = `On ${curProj.branch}; ${host} still runs ${running}.`
    if (now.why !== why) move(now, { why })
  } else {
    if (overTime) {
      goingState.delete(q.id)
      return stuck(now, `It is on ${curProj.branch}, but ${host} does not answer after 30 minutes: ${res.why}`, "live")
    }
    const why = `On ${curProj.branch}; ${host} does not answer (${res.why}).`
    if (now.why !== why) move(now, { why })
  }
}
