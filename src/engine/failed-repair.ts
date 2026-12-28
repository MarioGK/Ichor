import { createHash } from "node:crypto"
import { cleanRepair, digest, receiptSeal, rentalIdentity, type FailedRepair } from "../failed-repair-backup.ts"
import { repairAttempt } from "../repair-evidence.ts"
import { gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { parkedRef } from "../park.ts"
import { all, get } from "../store.ts"
import { answer, writerDetails } from "../t3.ts"
import type { Project, Quest, Run } from "../types.ts"
import { resolveWaitDependency } from "../wait-chain.ts"
import { branchOf, clean, hash, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { verifiedRepairTurns } from "./repair-turns.ts"

type Inspection = { state: "other" } | { state: "blocked"; why: string; invalidClaim?: boolean } |
  { state: "verified"; server: string; thread: string; branch: string; started: number; runId: string; saved: string; fingerprint: string }
const blocked = (why: string) => ({ state: "blocked" as const, why })

function original(q: Kept, t: KeptTask, r: Run) {
  const peers = (tasksOf(q) as KeptTask[]).filter(x => x.id !== t.id && (x.run?.thread === r.thread || x.run?.branch === r.branch))
  const owner = peers[0], a = owner?.run
  if (peers.length !== 1 || !owner || !a?.ended || owner.role !== "builder" || owner.n >= t.n ||
      owner.state !== "done" || owner.workerStart || owner.providerRecovery || owner.parked || owner.proved !== owner.commit ||
      !sameGitObjectFormat(q.commit, owner.commit) || a.server !== r.server || a.model !== r.model ||
      a.branch !== r.branch || a.thread !== r.thread || !new RegExp(`^ichor/q${q.n}-${owner.n}-[a-z0-9]+$`).test(a.branch ?? "") ||
      a.started > a.ended || a.ended > r.started || a.asked || a.turn || a.toolAsking || (r.seenCount === 1 && (a.seenCount ?? 0) > 1)) return
  return owner
}

function competing(q: Kept, t: KeptTask, r: Run) {
  return (all("task") as KeptTask[]).some(x => x.id !== t.id && (x.providerRecovery?.thread === r.thread ||
    x.check?.thread === r.thread || x.parked?.thread === r.thread ||
    (t.providerRecovery?.token && x.providerRecovery?.token === t.providerRecovery.token) ||
    (x.quest === q.id && (x.n === t.n || x.workerStart?.branch === r.branch || x.providerRecovery?.branch === r.branch)) ||
    (x.quest !== q.id && x.run?.thread === r.thread)))
}

// agents/sync keeps the launch stamp. tellRun replaces the task stamp on
// every acknowledged send. Only the first repair send opens a task event.
function orderedTurns(q: Kept, t: KeptTask, r: Run, owner: KeptTask) {
  const turns = verifiedRepairTurns(q, t, r, owner)
  const launch = turns?.[0], repair = turns?.find(x => x.kind === "repair")
  const agents = q.agents?.filter(x => x.thread === r.thread || x.n === t.n || x.branch === r.branch)
  const a = agents?.[0]
  const events = q.events?.filter(e => e.n === t.n && e.what === "begun"), begun = events?.[0]
  if (!turns || !launch || !repair || !a || agents?.length !== 1 || a.n !== owner.n || a.role !== "builder" ||
      a.server !== r.server || a.thread !== r.thread || a.branch !== r.branch || a.model !== r.model ||
      a.started !== launch.started || (t.state === "running" && !(a.state === "running" && !a.ended ||
        a.state === "done" && a.ended === owner.run?.ended)) ||
      events?.length !== 1 || !begun || begun.server !== r.server ||
      begun.model !== r.model || !Number.isSafeInteger(begun.at) || begun.at < repair.started ||
      begun.at > (turns[repair.ordinal]?.sent ?? r.ended!) ||
      turns.some(x => x.runId !== undefined && x.runId !== turnId(r, x.ordinal))) return
  // Multiple additions can be delivered together. A words send still needs
  // an addition in the history since the previous send, before this one.
  const history = q.events ?? []
  let previous = -1
  for (const turn of turns) {
    if (turn.kind === "repair") previous = history.indexOf(begun)
    if (turn.kind !== "words") continue
    const added = history.findIndex((e, i) => i > previous && e.what === "added" &&
      e.at <= turn.sent && e.at >= turns[turn.ordinal - 2]!.sent)
    if (added < 0) return
    previous = added
  }
  return turns
}

const turnId = (r: Run, ordinal: number) => `run:thread:${encodeURIComponent(r.thread)}:ordinal:${ordinal}`

function identity(p: Project, q: Kept, t: KeptTask, r: Run, owner: KeptTask, turns?: FailedRepair["turns"]) {
  return digest([p.id, p.url, p.branch, q.id, q.n, q.at, q.commit, t.quest, t.id, t.n, t.title, t.model, t.files, t.after,
    t.branchRetry, t.role, t.together, t.tested, r.server, r.thread, r.model, r.branch, r.started, r.ended, r.seenCount, r.seen,
    owner.id, owner.n, owner.commit, owner.proved, owner.run?.started, owner.run?.ended, owner.run?.seen, owner.run?.seenCount,
    // Keep the exact original digest for already sealed two-turn receipts.
    ...(turns ? [turns, r.heard, q.wordsCut, q.words, q.events?.filter(e => e.what === "added" || (e.what === "begun" && e.n === t.n))] : [])])
}

// Called only on the parsed done:false path, before settlement. Retain no text,
// checkout path, URL or rental credentials in the task.
export async function captureFailedRepair(p: Project, q: Kept, t: KeptTask, r: Run, text: string, why: string,
  pin?: (field: "writer" | "copy", hash: string) => Promise<KeptTask | undefined>, updatedAt?: string) {
  const s = get("server", r.server), owner = original(q, t, r)
  if (t.state !== "running" || !t.run || t.run.ended || t.run.thread !== r.thread || t.run.started !== r.started ||
      t.run.branch !== r.branch || t.run.model !== r.model || t.run.server !== r.server || t.run.seen !== r.seen ||
      t.run.seenCount !== r.seenCount || t.quest !== q.id || q.project !== p.id || !s?.rented?.instance || s.rented.state !== "awake" || s.rented.project !== p.id ||
      !owner?.run?.ended || s.rented.made > owner.run.started || !r.ended || !r.seen || !r.seenCount ||
      t.tries !== 1 || !t.tested || !t.together || t.role !== "repair" || t.workerStart || t.parked) return
  const result = answer<{ done?: unknown; summary?: unknown }>(text)
  if (result?.done !== false || !why || clean(result.summary, 2_000) !== why) return
  const turns = r.seenCount === 1 ? undefined : orderedTurns(q, t, r, owner)
  if (r.seenCount !== 1 && (!turns || t.providerRecovery || t.failedRepair || q.state !== "working" ||
      p.archived || q.events?.some(e => e.n === t.n && ["again", "lost", "done"].includes(e.what)))) return
  const count = turns?.length ?? 2
  const author = turns?.[0]?.started ?? owner.run.started
  if (!author || author < s.rented.made || author > owner.run.started) return
  const current = () => {
    const server = get("server", s.id)
    return server?.rented?.state === "awake" && rentalIdentity(server) === rentalIdentity(s) &&
      server.agent?.joined === s.agent?.joined && get("project", p.id) === p && get("quest", q.id) === q &&
      get("task", t.id) === t && original(q, t, r) === owner && !competing(q, t, r)
  }
  if (!current()) return
  const d = await writerDetails(s, r.thread), th = d?.thread, last = d?.messages?.at(-1)
  const runId = th?.latestRunId ?? last?.runId
  if (!th || th.status !== "completed" || th.runCount !== count || th.activeRunId !== null ||
      (pin && th.updatedAt !== updatedAt) ||
      typeof runId !== "string" || !runId.endsWith(`:ordinal:${count}`) ||
      (turns && (runId !== turnId(r, count) || th.latestRunId !== runId || d?.messages?.length !== 1)) ||
      !last || last.runId !== runId || last.role !== "assistant" || last.text !== text ||
      (d?.latestRun && (d.latestRun.runId !== runId || d.latestRun.status !== "completed")) ||
      th.branch !== r.branch || !th.worktreePath || th.pendingRequestCount !== 0 || th.pendingApprovalCount ||
      (Array.isArray(th.pendingBackgroundTasks) ? th.pendingBackgroundTasks.length : th.pendingBackgroundTasks) ||
      th.pendingMessageCount || th.queuedMessageCount || th.waitingForInput || th.blockedOnThreadWait ||
      [th.pendingRequests, th.pendingQuestionRequestIds, th.pendingApprovalRequestIds, th.pendingMessages, th.queuedMessages]
        .some(x => x != null && (!Array.isArray(x) || x.length)) ||
      !(Date.parse(th.updatedAt) >= r.started && Date.parse(th.updatedAt) <= r.ended)) return
  if (!current()) return
  if (pin) {
    const saved = await pin("writer", digest([th, d?.latestRun, d?.messages]))
    if (!saved) return
    t = saved
    if (!current()) return
  }
  const copy = await cleanRepair(s, p, r, author, owner.run.ended, runId, turns)
  if (!current() || !copy || copy.checkout !== createHash("sha256").update(th.worktreePath).digest("hex")) return
  if (turns) {
    // cleanRepair independently reads the terminal answer for the checkout
    // probe. Refuse a changed writer view on either side of that read.
    if (pin) {
      const saved = await pin("copy", digest(copy))
      if (!saved) return
      t = saved
      if (!current()) return
    }
    const after = await writerDetails(s, r.thread)
    if (!current() || !after || digest([after.thread, after.latestRun, after.messages]) !==
        digest([th, d?.latestRun, d?.messages])) return
  }
  const receipt = { starts: q.starts ?? 0, brief: digest(t.brief), identity: identity(p, q, t, r, owner, turns), rental: rentalIdentity(s), runId, answer: digest(text),
    reason: digest(clean(why, 300)), author, authorEnd: owner.run.ended, ...copy, ...(turns && { turns }) }
  return { ...receipt, seal: receiptSeal(receipt) }
}

const delivery = (q: Quest) => digest([q.project, q.id, q.n, q.at, q.commit, q.ended])

export function dependencyResume(q: Kept, t: KeptTask, starts: number, brief: string): FailedRepair["resume"] {
  const f = t.failedRepair
  if (!f || receiptSeal(f) !== f.seal || f.resume || f.starts !== (q.starts ?? 0) || f.starts + 1 !== starts || f.brief !== digest(t.brief) ||
      q.id !== t.quest || get("quest", q.id) !== q || q.state !== "stuck" || q.help?.state !== "waiting" || q.help.forIchor ||
      t.state !== "stuck" || t.tries !== 1 || !t.why || t.tried?.length !== 1 || t.tried[0] !== t.why ||
      digest(clean(t.why, 300)) !== f.reason) return
  const dep = resolveWaitDependency(q, { byId: id => get("quest", id), all: () => all("quest") })
  if (!dep || dep.id === q.id || dep.state !== "delivered" || !dep.ended || !t.run?.ended ||
      dep.ended < t.run.ended || dep.ended > Date.now()) return
  return { dependency: dep.id, delivery: delivery(dep), starts, at: Date.now(), brief: digest(brief) }
}

const read = `export GIT_NO_REPLACE_OBJECTS=1
[ "$(git remote get-url --all origin)" = "$URL" ]
refs=$(git ls-remote --refs origin "refs/heads/$B" "refs/heads/$OLD" "refs/heads/$B-$N-*" "$PARKED")
expected=$(printf '%s\\trefs/heads/%s\\n%s\\trefs/heads/%s\\n' "$BASE" "$B" "$SAVED" "$OLD" | sort)
if [ -n "$PICKUP" ] && grep -Fqx "$(printf '%s\\trefs/heads/%s' "$SAVED" "$PICKUP")" <<< "$refs"; then
  expected=$(printf '%s\\n%s\\trefs/heads/%s\\n' "$expected" "$SAVED" "$PICKUP" | sort)
fi
[ "$(printf '%s\\n' "$refs" | sort)" = "$expected" ] || { echo @refs; exit 0; }
git merge-base --is-ancestor "$AUTHOR" "$BASE" && git merge-base --is-ancestor "$BASE" "$SAVED" || { echo @ancestry; exit 0; }
while read -r tip; do
  git merge-base --is-ancestor "$tip" "$BASE" || { echo @ancestry; exit 0; }
done <<< "$WORK"
echo @verified`

// Check the persisted claim before recovery can supply defaults or replace its phase.
export function matchingRepairClaim(t: KeptTask) {
  const c = t.providerRecovery as (KeptTask["providerRecovery"] & { failedRepair?: string }) | undefined
  const r = t.run, f = t.failedRepair
  if (!c) return true
  if (!r || !f || typeof c.token !== "string" || !c.token.trim() || c.stop !== undefined ||
      c.thread !== r.thread || c.started !== r.started || c.server !== r.server || c.branch !== r.branch ||
      c.providerWhy !== undefined || c.providerRetryAt !== undefined || c.rolling !== undefined ||
      typeof c.why !== "string" || (c.retryAt !== undefined && !Number.isSafeInteger(c.retryAt))) return false
  if (c.attempts === 0) return (c.phase === "checking" || c.phase === "blocked") &&
    c.saved === undefined && c.runId === undefined && c.failedRepair === undefined
  return Number.isSafeInteger(c.attempts) && c.attempts >= 1 && c.attempts <= 3 &&
    (c.phase === "checking" || (c.phase === "waiting" && !c.why) ||
      (c.phase === "blocked" && !!c.why && !!c.retryAt)) &&
    c.saved === f.saved && c.runId === f.runId && typeof c.failedRepair === "string" && /^[a-f0-9]{64}$/.test(c.failedRepair)
}

export async function inspectFailedRepair(p: Project, q: Kept, t: KeptTask): Promise<Inspection> {
  const records = inspectRepairRecords(p, q, t)
  const result = typeof records === "function" ? await records() : records
  return result.state === "blocked" ? { ...result, why: result.why + " Keep the refs and request a read-only ownership review." } : result
}

// Wait projection may inspect stored evidence synchronously. Only the full
// inspection runs the remote read and can return verified clearance.
export function inspectRepairRecords(p: Project, q: Kept, t: KeptTask): Inspection | (() => Promise<Inspection>) {
  const r = t.run, f = t.failedRepair, park = t.parked
  const evidence = t.repairEvidence
  if (evidence && r?.ended && t.role === "repair") {
    if (evidence.attempt !== repairAttempt(t, r) || (f && (evidence.rental !== f.rental || evidence.seal !== f.seal)))
      return blocked("The repair evidence belongs to a different attempt or rental.")
    if (evidence.reason) return blocked(evidence.reason)
  }
  if (!f && (t.role !== "repair" || !t.together || !r || park?.unsentRepair || !park || t.workerStart ||
      (!r.seenCount && !q.events?.some(e => e.what === "again" && e.n === t.n && e.cause === "fault")) ||
      !/^a37-[a-f0-9]{6}$/.test(r.server) || get("server", r.server))) return { state: "other" }
  if (!f) return blocked("Missing the exact failed turn and final clean checkout receipt.")
  if (receiptSeal(f) !== f.seal) return blocked("The saved turn and checkout receipts no longer match.")
  if (!r?.ended || !r.branch || !r.thread || !r.model || !r.seen || !r.seenCount || r.ended < r.started ||
      r.asked || r.turn || r.toolAsking || r.toolAsked?.length || !/^a37-[a-f0-9]{6}$/.test(r.server) ||
      p.archived || q.project !== p.id || q.state !== "working" || t.quest !== q.id || t.role !== "repair" ||
      !t.together || !t.tested || t.state !== "waiting" || t.tries !== 0 || t.tried || t.why || t.retryRun || t.retryMerge ||
      t.retryProof || t.commit || t.proved || t.sleepCopy || t.workerStart || park?.thread !== r.thread || park.branch !== r.branch ||
      park.from || park.verifyTerminal || park.snapshot || park.unsentRepair) return blocked("Repair attempt or parked work changed.")
  const owner = original(q, t, r)
  if (!owner?.run?.ended || competing(q, t, r)) return blocked("The original builder is missing or another task claims the repair.")
  const turns = r.seenCount === 1 ? undefined : orderedTurns(q, t, r, owner)
  if (r.seenCount === 1 ? (f.turns !== undefined || f.turnsVersion !== undefined) :
      !turns || f.turnsVersion !== 1 || !f.turns || digest(turns) !== digest(f.turns) ||
      f.runId !== turnId(r, turns.length))
    return blocked("The ordered repair messages or terminal run no longer match.")
  const agents = q.agents?.filter(x => x.thread === r.thread || x.n === t.n), a = agents?.[0]
  if (!a || agents?.length !== 1 || a.n !== owner.n || a.thread !== r.thread ||
      a.role !== "builder" || a.model !== r.model || a.server !== r.server || a.branch !== r.branch ||
      a.started !== (turns?.[0]?.started ?? owner.run.started) || f.author !== a.started || f.authorEnd !== owner.run.ended ||
      !(a.ended === r.ended && ["done", "failed"].includes(a.state) || a.ended === owner.run.ended && a.state === "done") ||
      f.identity !== identity(p, q, t, r, owner, turns) || q.lostTasks?.some(x => x.n === t.n || x.run?.thread === r.thread))
    return blocked("The completed builder or repair ownership no longer matches.")
  const resume = f.resume, dep = resume && get("quest", resume.dependency)
  if (!resume || !Number.isSafeInteger(resume.at) || resume.at > Date.now() || !dep || dep.project !== p.id || dep.id === q.id || dep.state !== "delivered" || !dep.ended ||
      dep.ended < r.ended || dep.ended > resume.at || delivery(dep) !== resume.delivery ||
      resume.starts !== q.starts || resume.starts !== f.starts + 1 || resume.brief !== digest(t.brief)) return blocked("Missing a verified dependency delivery and normal resume.")
  const events = q.events ?? [], activity = events.filter(e => e.n === t.n && ["begun", "again", "lost", "done"].includes(e.what))
  const [begun, failure] = activity, resumed = events.filter(e => e.what === "resumed" && e.at >= r.ended!)
  if (events.some(e => e.n === t.n && e.at >= r.ended! && e.what === "step" && e.step === "start" && e.at < resume.at) ||
      activity.length !== 2 || begun?.what !== "begun" || begun.server !== r.server || begun.model !== r.model ||
      (!turns && begun.at < r.started) || begun.at > r.ended || failure?.what !== "again" || failure.cause !== "fault" ||
      failure.server !== r.server || failure.model !== r.model || !Number.isSafeInteger(failure.at) || failure.at < r.ended || failure.at > resume.at ||
      !failure.why || digest(failure.why) !== f.reason || resumed.length !== 1 ||
      !Number.isSafeInteger(resumed[0]!.at) || resumed[0]!.at < resume.at || resumed[0]!.at > Date.now() ||
      events.indexOf(resumed[0]!) <= events.indexOf(failure) ||
      (turns && events.slice(events.indexOf(failure)).some(e => e.what === "added")) ||
      typeof f.runId !== "string" || !f.runId.endsWith(`:ordinal:${turns?.length ?? 2}`) ||
      ![f.history, f.checkout, f.rental, f.answer].every(x => /^[a-f0-9]{64}$/.test(x)))
    return blocked("Missing or conflicting terminal failure receipts.")
  if (!f.asleep || !f.removed || !Number.isSafeInteger(f.asleep) || !Number.isSafeInteger(f.removed) ||
      f.asleep < r.ended || f.removed < f.asleep || f.removed > Date.now() || get("server", r.server) ||
      all("server").some(s => s.rented && rentalIdentity(s) === f.rental)) return blocked("Removal of the original rental after a clean final checkout is unconfirmed.")
  if (!sameGitObjectFormat(f.saved, owner.commit, q.commit)) return blocked("The saved repair revision is incomplete.")
  const completed = () => tasksOf(q).filter(x => x.state === "done" && x.commit).map(x => [x.id, x.commit!] as const)
  const work = completed()
  if ((turns || evidence) && (!evidence || evidence.stage !== "removal" || evidence.verified !== true ||
      typeof evidence.cycle !== "string" || !evidence.cycle.trim() || evidence.confirmed !== f.removed ||
      !Number.isSafeInteger(evidence.reads) || evidence.reads < 1 || evidence.reads > 3))
    return blocked("The final checkout and rental removal lack matching confirmation.")
  if (work.some(([, tip]) => !sameGitObjectFormat(tip, q.commit))) return blocked("A completed task has an incomplete revision.")
  const fingerprint = digest([f, r, park, owner.id, owner.proved, a, activity, resumed, dep.id, resume.delivery, work])
  const claim = t.providerRecovery as (KeptTask["providerRecovery"] & { failedRepair?: string }) | undefined
  const claimed = !!claim?.attempts
  if (!matchingRepairClaim(t) || (claimed && claim?.failedRepair !== fingerprint))
    return { ...blocked("A different worker recovery owns this attempt."), invalidClaim: true }
  if (claim?.retryAt && claim.retryAt > Date.now()) return blocked("The repair recovery is still in backoff.")
  const pickup = claimed ? `${branchOf(q)}-${t.n}-${hash(`${q.starts ?? 0} ${r.thread}`).slice(0, 5)}-parked` : ""
  const stored = get("task", t.id) as KeptTask | undefined
  if (stored !== t && !(claimed && stored?.workerStart?.phase === "submit" &&
      stored.workerStart.branch + "-parked" === pickup && stored.workerStart.base === "origin/" + pickup &&
      digest({ ...stored, workerStart: undefined }) === digest(t))) return blocked("Repair task changed before inspection.")
  const branch = r.branch
  return async (): Promise<Inspection> => {
    const result = await gitRead(p, read, { URL: p.url, B: branchOf(q), OLD: branch, N: String(t.n),
      WORK: work.map(([, tip]) => tip).join("\n"), PICKUP: pickup, PARKED: parkedRef(r), BASE: q.commit!, AUTHOR: owner.commit!, SAVED: f.saved }, { noFetch: true }).catch(() => undefined)
    if (!result?.ready || !result.ok || result.lost || result.out.trim() !== "@verified")
      return blocked(result?.out.trim() === "@refs" ? "A repair, parked or joined remote ref is missing or changed." :
        "Cannot verify the saved repair contains the joined branch and completed builder work.")
    if (get("project", p.id) !== p || get("quest", q.id) !== q || get("task", t.id) !== stored ||
        digest(completed()) !== digest(work) || get("quest", dep.id) !== dep || get("server", r.server) || original(q, t, r) !== owner ||
        competing(q, t, r) || all("server").some(s => s.rented && rentalIdentity(s) === f.rental))
      return blocked("Repair evidence changed during inspection.")
    return { state: "verified", server: r.server, thread: r.thread, branch, started: r.started, runId: f.runId, saved: f.saved, fingerprint }
  }
}
