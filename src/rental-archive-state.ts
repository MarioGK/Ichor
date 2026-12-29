/** Every field below is re-derived. Never accept a caller's list of holds, or touch a task, run or launch. */
import { conns, pending } from "./agents/machine-state.ts"
import { wanted } from "./agent37.ts"
import { unsentCorrections } from "./answer-delivery.ts"
import type { Kept, KeptTask } from "./engine/kept.ts"
import { repairCandidates } from "./failed-repair-backup.ts"
import { privateRevision } from "./private-store.ts"
import { inTrash, TRASH } from "./project-trash.ts"
import { otherRetirementHold } from "./rental-retire.ts"
import { readProof, requireProof, sha256, snapshot, stamp, type Approval, type Disk, type Snapshot } from "./rental-archive-proof.ts"
import { seraphRuns } from "./seraphim.ts"
import { all, documentRevision, get, initialSnapshotReady, isUnsaved, state } from "./store.ts"
import { sending } from "./thread-sending.ts"
import type { Run } from "./types.ts"
import { handDeliveryHold, retainedOn } from "./worker-backup.ts"

const quiet = "Work, a question or an unconfirmed writer still needs this disk."
const stale = "The original sleep, workspace or retained work changed."
const validTime = (n: number | undefined): n is number => Number.isSafeInteger(n) && n! > 0
const started = Date.now() - process.uptime() * 1000

export function originalSleep(d: Disk) {
  const s = get("server", d.id), r = s?.rented
  requireProof(initialSnapshotReady && state.kind === "terrascale" && state.ok, "Confirm persistent storage before archiving.")
  requireProof(s && s.on === false && s.ssh === null && r && r.state === "asleep" && r.instance === d.instance &&
    r.made === d.made && r.idle_since === d.asleep && d.made < d.asleep && d.asleep <= Date.now() &&
    r.project && r.project !== "image" && !r.why && !r.retire && !r.recoveryUntil && !r.drain && !r.job && !r.sleepCycle && !r.sleepProof?.length &&
    !s.agent?.connected && !s.load?.online && !conns.has(d.id) && !wanted.has(d.instance) &&
    ![...pending.values()].some(x => x.server === s.id) && !isUnsaved("server", s.id) &&
    !all("server").some(x => x.id !== s.id && x.rented?.instance === d.instance), stale)
  const p = get("project", r.project)
  requireProof(p && !p.archived && !inTrash(p.id) && !p.repos?.length && !isUnsaved("project", p.id) &&
    p.url && p.branch && !otherRetirementHold(s) && !repairCandidates(s).length, stale)
  return { s, p, r }
}

export function archiveState(d: Disk, actor: string, provider = stamp("provider check pending"), proof?: Approval): Snapshot {
  const { s, p, r } = originalSleep(d)
  const tasks = all("task") as KeptTask[], quests = all("quest") as Kept[]
  const members: Snapshot["members"] = []
  const held = tasks.filter(t => t.retainedRental && (t.run?.server === s.id || t.retainedRental.instance === r.instance))
  const threads = new Set<string>(), branches = new Set<string>()
  for (const t of held) {
    const q = get("quest", t.quest) as Kept | undefined, run = t.run, x = t.workerStart
    requireProof(q && q.project === p.id && q.state === "delivered" && validTime(q.ended) &&
      run?.branch && run.thread && validTime(run.ended) && run.started < d.asleep && run.started <= run.ended && run.ended <= q.ended &&
      !run.repo && !t.repo && !t.providerRecovery && !t.collisionRetry && !t.failedRepair && !t.repairEvidence &&
      !t.parked?.snapshot && !t.sleepCopy && !t.workerRepairs?.pickup && !q.retainedCheckouts &&
      !isUnsaved("quest", q.id) && !isUnsaved("task", t.id) && q.commit && t.commit === q.commit &&
      retainedOn(t, s) && handDeliveryHold(q, t) && tasks.filter(a => a.quest === q.id && a.n === t.n).length === 1, stale)
    if (x) {
      // A legacy key identifies an attempt. It cannot dispatch a delivered task.
      // No in-flight submission in this process can predate the original sleep.
      // Its historical outcome stays unknown, even with a clean archive.
      requireProof(started > d.asleep && x.phase === undefined && !x.lookupReceipt && !x.origin &&
        x.server === s.id && x.key && x.token && x.branch !== run.branch && x.base === "origin/ichor/q" + q.n &&
        !quests.some(other => other.project === p.id && other.agents?.some(a => a.branch === x.branch)) &&
        !tasks.some(a => get("quest", a.quest)?.project === p.id && (a.run?.branch === x.branch ||
          a.check?.branch === x.branch || a.parked?.branch === x.branch || (a !== t && a.workerStart?.branch === x.branch))), quiet)
      branches.add(x.branch)
    }
    threads.add(run.thread)
    branches.add(run.branch)
    members.push({ quest: q.id, task: t.id, q: q.n, t: t.n, branch: run.branch, thread: sha256(run.thread), commit: q.commit,
      record: stamp([documentRevision("quest", q.id), documentRevision("task", t.id), q.starts, q.ended, run, t.parked, t.retainedRental]),
      ...(x && { launch: { branch: x.branch, record: stamp(x) } }) })
  }
  requireProof(members.length && threads.size === members.length && branches.size === members.length + members.filter(m => m.launch).length, stale)
  // Queued turns outside the retained set also have to belong to delivered tasks.
  for (const item of proof?.queue ?? []) {
    const [, n, part] = /^ichor\/q(\d+)-(\d+)-/.exec(item.branch)!
    const matches = quests.filter(q => q.project === p.id && q.n === Number(n))
    const q = matches[0]
    requireProof(matches.length === 1 && q?.state === "delivered" && validTime(q.ended) && !isUnsaved("quest", q.id), quiet)
    const work = tasks.filter(t => t.quest === q.id && t.n === Number(part))
    requireProof(work.length === 1 && work[0]?.state === "done" && !isUnsaved("task", work[0].id), quiet)
    const records = [work[0].run, ...(q.agents ?? []).filter(a => a.n === Number(part))]
    const record = records.find(a => a?.server === d.id && a.branch === item.branch && validTime(a.ended) &&
      sha256(a.thread) === item.thread)
    requireProof(record, "Check every archived turn against its original thread.")
    threads.add(record.thread)
    branches.add(item.branch)
  }
  // Bind other worker records as well. A completed and restored task still advances its revision.
  const revisions: string[] = []
  const bind = (kind: "quest" | "task", id: string) => {
    requireProof(!isUnsaved(kind, id), quiet)
    revisions.push(kind + ":" + id + ":" + documentRevision(kind, id))
  }
  for (const c of proof?.checkouts ?? []) if (c.branch.startsWith("ichor/")) branches.add(c.branch)
  const touches = (project?: string) => (a?: { server?: string; branch?: string; thread?: string }) => !!a &&
    (a.server === d.id || !!a.thread && threads.has(a.thread) || project === p.id && !!a.branch && branches.has(a.branch))
  const check = (project: string | undefined, run?: Run) => {
    if (!run || !touches(project)(run)) return
    requireProof(validTime(run.ended) && !run.toolAsking && !run.toolAsked?.length && run.asked?.state !== "sending" &&
      !sending.has(run.thread), quiet)
  }
  for (const q of quests) {
    const here = touches(q.project)
    const runs = [q.leader, q.judge, q.short?.by, ...seraphRuns(q), ...q.lostTasks?.flatMap(t => [t.run, t.check]) ?? []]
    const recorded = q.agents ?? []
    if ([...recorded, ...runs].some(a => a?.server === d.id)) bind("quest", q.id)
    for (const a of recorded.filter(here)) requireProof(validTime(a.ended) && a.state !== "running" && !sending.has(a.thread), quiet)
    requireProof(!here(q.workerStart) && !here(q.voiceLaunch?.run) && q.trying?.server !== d.id &&
      !q.questions?.some(x => here(x) && (x.state === "open" || x.state === "answered" && !x.sent)) &&
      !unsentCorrections(q).some(here), quiet)
    for (const run of runs) check(q.project, run)
  }
  for (const t of tasks) {
    const q = get("quest", t.quest), here = touches(q?.project)
    check(q?.project, t.run)
    check(q?.project, t.check)
    if (!(here(t.run) || here(t.check) || here(t.workerStart) || here(t.providerRecovery) ||
      here(t.collisionRetry?.original) || t.parked?.from === d.id || here(t.parked) || t.sleepCopy?.server === d.id)) continue
    if (t.run?.server === d.id || t.check?.server === d.id || t.parked?.from === d.id || t.sleepCopy?.server === d.id) bind("task", t.id)
    requireProof(q && (q.state === "delivered" || q.state === "stopped") && t.state === "done" &&
      !t.providerRecovery && !t.collisionRetry && !t.workerRepairs?.pickup && !t.repairEvidence && !t.failedRepair &&
      (!t.workerStart && !t.parked || held.includes(t)) && !t.proofs?.some(x => x.state === "runs" || x.state === "waits"), quiet)
  }
  for (const a of all("project")) for (const run of [a.god, a.memberGod, ...a.leaving ?? []]) check(a.id, run)
  for (const routine of all("routine")) {
    const here = touches(routine.project)
    requireProof(!here(routine.routineLaunch) && !here(routine.pendingThread), quiet)
    check(routine.project, routine.run)
  }
  return readProof(snapshot, { id: s.id, instance: r.instance, made: r.made, asleep: r.idle_since, project: p.id,
    owner: sha256(actor), repository: stamp([p.url, p.branch]), provider, version: documentRevision("server", s.id),
    sleep: stamp([s.id, r, s.agent?.joined, s.agent?.revoked, p.peopleRev, privateRevision(TRASH, p.id), revisions.sort()]),
    members: members.sort((a, b) => a.task.localeCompare(b.task)) })
}
