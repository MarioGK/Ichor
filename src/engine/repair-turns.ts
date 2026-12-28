import { originOf } from "./legacy-start.ts"
import { digest, rentalIdentity } from "../failed-repair-backup.ts"
import { get } from "../store.ts"
import type { Look, SentMessage, ThreadShown } from "../t3.ts"
import type { Kept, KeptRun, KeptTask } from "./kept.ts"

type Kind = "launch" | "repair" | "words" | "reminder" | "answer" | "correction" | "system"
export type RepairTurn = {
  ordinal: number; runId?: string; task: string; attempt: number; starts: number; kind: Kind
  sent: number; acknowledged: number; started: number; request: string; prior?: string; seen?: string
  authority: string; binding: string; seal: string; from?: number; heard?: number
  origin?: string; rental?: string
}
export type TurnSource = {
  questId: string; taskId: string; kind: Exclude<Kind, "launch">; question?: string; revision?: number
}

const validDigest = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)
const validTime = (n: number) => Number.isSafeInteger(n) && n > 0
const validId = (r: KeptRun, id: string | undefined, ordinal: number) =>
  id === `run:thread:${encodeURIComponent(r.thread)}:ordinal:${ordinal}`
const binding = (q: Kept, t: KeptTask, r: KeptRun, starts: number, attempt: number) =>
  digest([q.project, q.id, q.n, q.at, starts, t.quest, t.id, t.n, t.role, t.repo, t.branchRetry ?? 0,
    attempt, r.thread, r.server, r.model, r.branch, r.repo])
const seal = ({ seal: _, ...entry }: RepairTurn, previous?: RepairTurn) => digest([previous?.seal, entry])

function entry(q: Kept, t: KeptTask, r: KeptRun, kind: Kind, attempt: number, authority: string,
  message: SentMessage, previous?: RepairTurn, prior?: string): RepairTurn {
  const starts = q.starts ?? 0
  const turn: RepairTurn = {
    ordinal: (previous?.ordinal ?? 0) + 1, ...(message.runId !== undefined && { runId: message.runId }),
    task: t.id, kind, starts, attempt,
    ...(kind === "words" && { from: t.run?.heard, heard: (q.wordsCut ?? 0) + (q.words?.length ?? 0) }),
    sent: message.sent, acknowledged: message.acknowledged, started: r.started, request: digest(message.text),
    ...(prior && { prior, seen: r.seen }), authority, binding: binding(q, t, r, starts, attempt), seal: "",
  }
  turn.seal = seal(turn, previous)
  return turn
}

// Called only for a direct launch acknowledgement with the persisted submission token.
// Adoption after an uncertain start deliberately carries no new evidence.
export function launchedBuilder(q: Kept, t: KeptTask, r: KeptRun, token: string, message: SentMessage): KeptRun {
  const pending = (get("task", t.id) as KeptTask | undefined)?.workerStart
  const server = get("server", r.server), project = get("project", q.project)
  if (!server?.rented?.instance || server.rented.project !== q.project || !project ||
      !pending || pending.origin !== originOf(server, project) || pending.phase !== "submit" || pending.token !== token || pending.server !== r.server ||
      pending.branch !== r.branch || pending.model !== r.model || r.ended || !r.thread ||
      t.role !== "builder" || t.quest !== q.id || !token || !message.text || !r.branch || r.seenCount ||
      t.retryMerge || r.repairTurns || message.acknowledged > r.started) return r
  const first = entry(q, t, r, "launch", t.tries + 1, digest([pending.key, token]), message)
  first.origin = pending.origin
  first.rental = rentalIdentity(server)
  first.seal = seal(first)
  return { ...r, repairTurns: [first] }
}

const repairAuthority = (q: Kept, t: KeptTask, owner: KeptTask) =>
  digest([q.commit, t.brief, t.wordsAt, owner.id, owner.commit, owner.run?.ended, owner.run?.repairTurns?.at(-1)?.seal])

function authority(q: Kept, t: KeptTask, r: KeptRun, source: TurnSource) {
  const { kind, question, revision } = source
  if (kind === "repair") {
    const first = r.repairTurns?.[0]
    const owner = first && get("task", first.task) as KeptTask | undefined
    if (t.role === "repair" && t.together && t.tested && !t.tries && t.retryRun && !t.retryMerge && r.ended &&
        owner?.role === "builder" && owner.state === "done" && owner.quest === q.id && owner.run?.ended &&
        owner.commit && owner.proved === owner.commit && digest(owner.run.repairTurns ?? null) === digest(r.repairTurns))
      return repairAuthority(q, t, owner)
    return
  }
  if (t.state !== "running" || t.retryRun || r.ended) return
  if (kind === "words") {
    const from = (r.heard ?? -1) - (q.wordsCut ?? 0)
    if (from >= 0 && q.words && from < q.words.length) return digest([r.heard, q.words.slice(from)])
    return
  }
  if (kind === "reminder") {
    if (r.asked?.state === "sending" && r.asked.count === r.repairTurns?.length)
      return digest([r.asked.count, r.asked.since])
    return
  }
  const items = q.questions?.filter(x => x.id === question)
  const x = items?.[0]
  if (!x || items?.length !== 1 || x.thread !== r.thread || x.server !== r.server || x.task !== t.n || x.who !== "task") return
  if (kind === "answer" && x.state === "answered" && !x.sent && (x.answerRevision ?? 0) === revision ||
      kind === "correction" && x.correction && !x.correction.sent && x.correction.revision === revision ||
      kind === "system" && x.state === "closed" && x.why === "System repair pending" && !x.sent)
    return digest([kind, x.id, x.at, revision, x.ownerAction, x.parts, x.answer, x.correction])
}

// Snapshot the authorized slot before transport. The same source must still own
// it at acknowledgement, before the keeper consumes a retry or marks an answer sent.
export function pendingTurnEvidence(source: TurnSource, r: KeptRun, look: Look) {
  const turns = r.repairTurns
  if (!Array.isArray(turns)) return
  const last = turns.at(-1)
  if (!last || look.state !== "done" || !look.text || look.runCount !== turns.length ||
      last.started !== r.started || last.seen !== r.seen || (r.seenCount ?? 0) !== turns.length - 1) return
  const read = () => {
    const q = get("quest", source.questId) as Kept | undefined
    const t = get("task", source.taskId) as KeptTask | undefined
    const run = t?.run
    if (!q || !t || t.quest !== q.id || !run || run.started !== r.started || run.seen !== r.seen ||
        run.seenCount !== r.seenCount || digest(run.repairTurns ?? null) !== digest(turns) ||
        binding(q, t, run, q.starts ?? 0, t.tries) !== binding(q, t, r, q.starts ?? 0, t.tries)) return
    const server = get("server", r.server), project = get("project", q.project)
    if (!server?.rented || !project || turns[0]?.origin !== originOf(server, project) ||
        turns[0]?.rental !== rentalIdentity(server)) return
    const auth = authority(q, t, run, source)
    if (auth) return { q, t, auth, key: binding(q, t, run, q.starts ?? 0, t.tries) }
  }
  const slot = read()
  if (!slot) return
  return (next: KeptRun, message: SentMessage, before: ThreadShown) => {
    const fresh = read(), th = before.thread, id = th.latestRunId
    if (!Array.isArray(before.messages) || before.messages.length !== 2 || before.error ||
        th.pendingRequestCount !== 0 || th.pendingApprovalCount || th.pendingMessageCount || th.queuedMessageCount ||
        th.waitingForInput || th.blockedOnThreadWait || th.pendingMessages?.length || th.queuedMessages?.length) return
    const [user, answer] = before.messages
    if (!fresh || fresh.key !== slot.key || fresh.auth !== slot.auth || th.threadId !== r.thread ||
        th.branch !== r.branch || th.runCount !== turns.length || th.activeRunId !== null || th.status !== "completed" ||
        !id || !validId(r, id, turns.length) || last.runId !== undefined && last.runId !== id ||
        before.latestRun && (before.latestRun.runId !== id || before.latestRun.status !== "completed") ||
        user?.role !== "user" || user.runId !== id || typeof user.text !== "string" ||
        digest(user.text) !== last.request || answer?.role !== "assistant" || answer.runId !== id || answer.text !== look.text ||
        last.seal !== seal(last, turns.at(-2))) return
    // Close the previous send with the worker's exact id, without changing the
    // earlier task's copy. The terminal id is checked by the checkout probe.
    const closed = { ...last, runId: id }
    closed.seal = seal(closed, turns.at(-2))
    const attempt = slot.t.tries + Number(source.kind === "repair")
    return [...turns.slice(0, -1), closed, entry(slot.q, slot.t, next, source.kind, attempt, slot.auth,
      message, closed, digest(look.text))]
  }
}

/** Pure verification of the private send chain. Worker history and the final
 * checkout must be independently reconciled before sealing a failure. */
export function verifiedRepairTurns(q: Kept, t: KeptTask, r: KeptRun, owner: KeptTask): readonly Readonly<RepairTurn>[] | undefined {
  const a = owner.run, prefix = a?.repairTurns, turns = r.repairTurns
  const f = t.failedRepair, resume = f?.resume
  const starts = resume && f ? f.starts : q.starts ?? 0
  if (!a?.ended || !Array.isArray(prefix) || !prefix.length || !Array.isArray(turns) || turns.length <= prefix.length ||
      !validDigest(turns[0]?.origin) || !validDigest(turns[0]?.rental) || f && f.rental !== turns[0]?.rental ||
      owner.id === t.id || owner.quest !== q.id || t.quest !== q.id || owner.role !== "builder" || owner.state !== "done" ||
      owner.n >= t.n || !Number.isSafeInteger(owner.tries) || owner.tries < 1 || !owner.commit || owner.commit !== owner.proved ||
      t.role !== "repair" || !t.together || !t.tested || t.tries !== (resume ? 0 : 1) ||
      resume && (resume.starts !== q.starts || starts + 1 !== resume.starts) ||
      !new RegExp(`^ichor/q${q.n}-${owner.n}-[a-z0-9]+$`).test(r.branch ?? "") ||
      !r.model || !r.server || !r.thread || a.branch !== r.branch || a.model !== r.model ||
      a.server !== r.server || a.thread !== r.thread || a.repo !== r.repo ||
      r.seenCount !== turns.length - 1 || (a.seenCount ?? 0) !== prefix.length - 1 ||
      a.started !== prefix.at(-1)?.started || a.seen !== prefix.at(-1)?.seen || a.ended < a.started ||
      r.started !== turns.at(-1)?.started || r.seen !== turns.at(-1)?.seen ||
      t.run?.started !== r.started || t.run.seen !== r.seen || t.run.seenCount !== r.seenCount ||
      t.run.thread !== r.thread || t.run.branch !== r.branch || t.run.model !== r.model || t.run.server !== r.server ||
      digest(t.run.repairTurns ?? null) !== digest(turns) ||
      turns[prefix.length]?.authority !== repairAuthority(q, t, owner)) return
  for (let i = 0; i < turns.length; i++) {
    const x = turns[i], prev = turns[i - 1], task = i < prefix.length ? owner : t
    const attempt = task === owner ? owner.tries : 1
    if (!x || x.ordinal !== i + 1 || x.task !== task.id || x.attempt !== attempt || x.starts !== starts ||
        x.binding !== binding(q, task, r, starts, attempt) || x.seal !== seal(x, prev) ||
        !validDigest(x.request) || !validDigest(x.authority) || !validTime(x.sent) || !validTime(x.acknowledged) ||
        !validTime(x.started) || x.sent > x.acknowledged || x.acknowledged > x.started ||
        (i < turns.length - 1 || x.runId !== undefined) && !validId(r, x.runId, i + 1) ||
        (prev ? prev.started > x.sent || !validDigest(x.prior) || !x.seen : x.prior !== undefined || x.seen !== undefined) ||
        (i === 0 ? x.kind !== "launch" : i === prefix.length ? x.kind !== "repair" || x.sent < a.ended :
          !["words", "reminder", "answer", "correction", "system"].includes(x.kind))) return
    if (x.kind === "words") {
      const cut = q.wordsCut ?? 0
      if (x.from === undefined || x.heard === undefined || !q.words || x.from < cut || x.heard <= x.from ||
          x.heard > cut + q.words.length || x.authority !== digest([x.from, q.words.slice(x.from - cut, x.heard - cut)])) return
    }
    if (i < prefix.length) {
      const saved = prefix[i]
      if (!saved || saved.seal !== seal(saved, prefix[i - 1]) ||
          (saved.runId !== undefined || i !== prefix.length - 1) && saved.runId !== x.runId ||
          digest({ ...saved, runId: x.runId, seal: x.seal }) !== digest(x)) return
    }
  }
  return Object.freeze(turns.map(x => Object.freeze({ ...x })))
}
