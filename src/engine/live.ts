/** Step 6: is it live, does the page open, and back when it is broken. */
import { git } from "../git.ts"
import { hide } from "../secret.ts"
import { clearQuestHelp } from "../stuck.ts"
import { lateMates, onMain, timedOut } from "./reconcile-live.ts"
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

/** A group goes live together. Share only the in-flight read, never a previous answer. */
const checking = new Map<string, ReturnType<typeof probe.running>>()
function releaseProbe(project: string, commit: string, url: string) {
  const key = JSON.stringify([project, commit, url])
  const current = checking.get(key)
  if (current) return current
  const next = probe.running(url).finally(() => checking.delete(key))
  checking.set(key, next)
  return next
}

/** It is live: the page is opened once for all that went live with this version, and what is seen decides how it goes on. */
export function afterLive(p: Project, q: Kept): Promise<void> {
  const commit = q.commit ?? "", key = `${p.id} ${commit}`
  let run = liveTries.get(key)
  if (!run) {
    liveTries.set(key, run = (async () => {
      for (const o of mates(p, commit)) move(o, { why: LOOKING })
      // Whatever keeps it from looking is no fault of the quest.
      const r = await liveTry.tryLive(p, p.tried).catch(e => { console.error("The live page could not be tried:", message(e)); return undefined })
      const now = get("project", p.id)
      if (!now || now.archived || !now.live || now.live !== p.live || now.branch !== p.branch || now.url !== p.url) return
      const all_ = mates(now, commit)
      if (r?.hard.length) {
        if (all_.length && !manualOnly && !all_.some(o => o.recoveredRelease === commit) && trying.own(now)) return await giveBack(now, all_, r.hard)
        for (const o of all_) stuck(o, liveTry.askBack(r.hard), "live", { broke: { saw: r.hard, at: Date.now() } })
        return
      }
      // A later version can confirm an entire timed-out release. Never roll back
      // historical work or overwrite the current baseline for a late check alone.
      const active = all_.length > 0
      if (r?.tried.checks.some(c => c.what === "page" && c.ok)) {
        for (const late of lateMates(now, commit)) {
          clearQuestHelp(late.id)
          const resumed = move(late, { state: "going", recoveredRelease: commit, help: undefined, godNote: undefined, why: LOOKING }, { what: "resumed" })
          if (resumed) all_.push(resumed)
        }
      }
      if (active && r && liveTry.clear(r.tried, trying.own(now))) save("project", { ...now, tried: { ...r.tried, commit }, backs: undefined })
      for (const o of all_) await checkPagesAndDeliver(now, o)
      if (r?.soft.length && all_.length) {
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
    const ev: Event = { what: "back", n: now.round, cause: "fault", why: saw.join(" ") }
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
    const now = get("project", p.id)
    if (now?.backCheck?.commit !== c.commit) return
    save("project", { ...now, backCheck: undefined })
    // The owner took it back: the quest says that the live page runs without it.
    if (c.asked && well !== undefined) for (const q of all("quest") as Kept[]) if (q.project === p.id && c.quests.includes(q.n) && q.undo?.back === c.commit) writeQuest(q, { undo: { ...q.undo, seen: true, ...(well === false && { bad: true }) } })
    tellChat(`takeback-${p.id}-${c.commit.slice(0, 12)}`, p.id, c.asked ? liveTry.takenOut(c.quests[0]!, well === undefined ? "unseen" : well ? "well" : "bad") : liveTry.takenBack(quests, c.saw, well))
  }
  const res = await probe.running(p.live), runs = "commit" in res ? res.commit.trim().toLowerCase() : ""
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

/** Opens any `page` proofs on the workspace's live host (at most 10s, never stops delivery), then delivers. */
export async function checkPagesAndDeliver(p: Project, q: Quest): Promise<Kept | undefined> {
  const now = fresh(q)
  if (!now || now.state !== "going" || now.commit !== q.commit) return
  const proofs = now.proofs ?? []
  const live = p.live
  if (live && proofs.some(pr => pr.what.page && pr.state !== "ok")) {
    const updated = await Promise.race([
      Promise.all(proofs.map(async (pr): Promise<Proof> => {
        if (!pr.what.page || pr.state === "ok") return pr
        const r = await probe.page(pr.what.page, live).catch(e => ({ why: message(e) }))
        if ("why" in r) return { ...pr, state: "none", ...("status" in r && r.status !== undefined ? { status: r.status } : {}), why: r.why }
        if (r.status >= 200 && r.status < 300) return { ...pr, state: "ok", status: r.status, why: undefined }
        return { ...pr, state: "none", status: r.status, why: `The page answered with HTTP ${r.status}.` }
      })),
      Bun.sleep(10_000).then(() => proofs.map(pr =>
        pr.what.page && pr.state !== "ok" ? { ...pr, state: "none" as const, why: "It took too long." } : pr,
      )),
    ])
    const after = fresh(now)
    if (!after || after.state !== "going" || after.commit !== q.commit) return
    save("quest", { ...after, proofs: updated } as Kept)
  }
  return deliver(get("project", p.id) ?? p, fresh(q) ?? q)
}

const retryAt = new Map<string, number>()

/** One read per timed-out release per minute, even after an engine restart. */
export async function reconcileLive(p: Project, q: Kept) {
  if (!p.live || p.archived || !q.commit || !timedOut(q)) return
  const key = p.id + " " + q.commit
  if (liveTries.has(key) || (retryAt.get(key) ?? 0) > Date.now()) return
  for (const [id, until] of retryAt) if (until <= Date.now()) retryAt.delete(id)
  retryAt.set(key, Date.now() + 60_000)
  const res = await releaseProbe(p.id, q.commit, p.live)
  if (!("commit" in res)) return
  const running = res.commit.trim().toLowerCase()
  if (!/^[0-9a-f]{7,64}$/.test(running)) return
  if (!q.commit.toLowerCase().startsWith(running) && await onMain(p, q.commit, running) !== "live") return
  const cur = get("project", p.id)
  if (!cur || cur.archived || cur.live !== p.live || cur.url !== p.url || cur.branch !== p.branch) return
  const late = lateMates(cur, q.commit)[0]
  if (late) await afterLive(cur, late)
  if (!lateMates(cur, q.commit).length) retryAt.delete(key)
}

export async function going(p: Project, q: Kept, run = git) {
  const proj = get("project", p.id) ?? p
  if (proj.archived) return
  if (!proj.live) return void deliver(proj, q)
  const commit = q.commit
  if (q.backWanted) return void await giveBack(proj, mates(proj, commit), q.broke?.saw ?? [])
  if (!commit) { goingState.delete(q.id); return void move(q, { state: "judging", judge: undefined, pushed: undefined }) }
  const pushed = q.pushed ?? Date.now()
  if (q.pushed === undefined) {
    const saved = move(q, { pushed })
    if (!saved) return
    q = saved
  }
  if (liveTries.has(p.id + " " + commit)) return
  const prev = goingState.get(q.id)
  const started = Date.now()
  // Check short deployments sooner. Back off immediately on an unavailable host.
  const interval = prev?.answered && started - pushed < 30_000 ? Math.min(3_000, liveTiming.pollMs) : liveTiming.pollMs
  if (prev && started - prev.at < interval) return
  goingState.set(q.id, { at: started, seen: prev?.seen })

  const res = await releaseProbe(proj.id, commit, proj.live)
  let now = fresh(q), curProj = get("project", p.id) ?? proj
  if (curProj.archived || !now || now.state !== "going") { goingState.delete(q.id); return }
  if (!curProj.live) return void deliver(curProj, now)

  if (now.commit !== commit || curProj.live !== proj.live || curProj.branch !== proj.branch || curProj.url !== proj.url) return
  let seen = prev?.seen, checked = prev?.checked
  if ("commit" in res) {
    const running = res.commit.trim().toLowerCase()
    const want = (now.commit ?? commit).toLowerCase()
    if (/^[0-9a-f]{7,64}$/.test(running) && want.startsWith(running)) return void await afterLive(curProj, now)
    // Only cache proven ancestors. Unknown or off-branch versions can reach main between polls.
    const due = seen !== running || started - (checked ?? 0) >= 60_000 || started - pushed >= liveTiming.waitMs
    if (/^[0-9a-f]{7,64}$/.test(running) && due) {
      const confirmed = await onMain(curProj, want, running, run)
      now = fresh(now)
      curProj = get("project", p.id) ?? curProj
      if (curProj.archived || !now || now.state !== "going") { goingState.delete(q.id); return }
      if (!curProj.live) return void deliver(curProj, now)
      if (now.commit !== commit || curProj.live !== proj.live || curProj.branch !== proj.branch || curProj.url !== proj.url) return
      if (confirmed === "live") return void await afterLive(curProj, now)
      if (confirmed === "older") { seen = running; checked = started }
    }
  }

  if (liveTries.has(p.id + " " + commit)) return
  // Ichor itself could not even start with it, twice, so the version before runs on.
  const never = trying.failed(curProj, now.commit ?? commit)
  if (never && (manualOnly || now.recoveredRelease === commit)) return stuck(now, never, "live")
  if (never) return void await giveBack(curProj, mates(curProj, now.commit), [never])

  goingState.set(q.id, { at: Date.now(), seen, checked, answered: "commit" in res })
  const host = hostOf(curProj.live)
  const overTime = Date.now() - (now.pushed ?? pushed) >= liveTiming.waitMs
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
