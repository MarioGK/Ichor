import { createHash } from "node:crypto"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { openQuestionForThread, unsentAnswerForThread, wordsTotal } from "../ask.ts"
import { ORIGIN, parkedRef, relayUrl } from "../park.ts"
import { takes } from "../servers.ts"
import { all, get, taskForQuest } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import { cli, listThreads, titles, writerDetails, type Listed, type ThreadShown } from "../t3.ts"
import { sending } from "../thread-sending.ts"
import { collectStoreThreads } from "../threads.ts"
import type { Project, Server } from "../types.ts"
import { branchOf, fresh, taskBranch, type Kept, type KeptTask } from "./kept.ts"
import { lookupReceipt, originOf } from "./legacy-start.ts"
import { settledHistory } from "./settled-history.ts"
import { attemptKey, type WorkerStart } from "./worker-start.ts"
import { repairStamp, unsentRepairEvidence } from "./unsent-repair.ts"
import { readableWorker } from "./worker-terminal.ts"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim()

function claimed(p: Project, t: KeptTask, x: WorkerStart, next: string, id: string) {
  const quests = all("quest") as Kept[], tasks = all("task") as KeptTask[]
  const index = collectStoreThreads({ projects: all("project"), quests, routines: all("routine"),
    tasks: tasks.map(a => a === t ? { ...a, workerStart: undefined, collisionRetry: undefined } : a) })
  const prefix = x.branch.slice(0, x.branch.lastIndexOf("-") + 1)
  const branch = (b?: string) => !!b && (b === next || b.includes(prefix) || b.includes(prefix.replace("/", "-")))
  const owners = new Map(quests.map(q => [q.id, q.project]))
  return sending.has(id) || index.knownIds.has(id) || index.blocked.has(id) ||
    index.unknownActiveBranchProjects.has(p.id) || index.pendingTitles.get(p.id)?.has(x.title) ||
    Array.from(index.activeBranchesByProject.get(p.id) ?? []).some(branch) ||
    all("routine").some(r => (!r.project || r.project === p.id) && branch(r.run?.branch)) ||
    quests.some(q => openQuestionForThread(q, id) || unsentAnswerForThread(q, id) || unsentCorrectionForThread(q, id) ||
      q.voiceLaunch?.run.thread === id || (q.project === p.id &&
        (branch(q.voiceLaunch?.run.branch) || q.agents?.some(a => branch(a.branch)) ||
          [q.leader, q.judge, q.short?.by].some(r => branch(r?.branch)) ||
          q.cleanup?.left.some(left => left.kind === "worktree" && branch(left.path))))) ||
    tasks.some(a => a !== t && ((a.quest === t.quest && a.n === t.n) ||
      a.sleepCopy?.thread === id || a.providerRecovery?.thread === id ||
      ((!owners.has(a.quest) || owners.get(a.quest) === p.id) &&
        (a.workerStart?.title === x.title || branch(a.workerStart?.branch) ||
          a.collisionRetry?.original.title === x.title || branch(a.collisionRetry?.original.branch) ||
          [a.run, a.check, a.parked, a.sleepCopy, a.providerRecovery].some(r => branch(r?.branch))))))
}

// Some versions expose queue fields only on one side of list/show.
function idle(record: object) {
  const r = record as Record<string, unknown>
  return ["waitingForInput", "blockedOnThreadWait", "pinned", "snoozed", "resumable", "canResume"]
    .every(k => !(k in r) || r[k] === false) &&
    ["pendingRequestCount", "pendingApprovalCount", "queuedMessageCount", "pendingMessageCount"]
      .every(k => !(k in r) || r[k] === 0) &&
    ["pendingRequests", "pendingApprovalRequestIds", "pendingQuestionRequestIds", "queuedMessages",
      "pendingMessages", "pendingBackgroundTasks"].every(k => !(k in r) ||
        (r[k] === null && (k === "pendingApprovalRequestIds" || k === "pendingQuestionRequestIds")) ||
        (k === "pendingBackgroundTasks" && r[k] === 0) || (Array.isArray(r[k]) && !r[k].length))
}

function historical(row: Listed, d: ThreadShown, x: WorkerStart, before: number) {
  const listed = row as Listed & { itemCount?: number; latestRunId?: string; archived?: boolean }
  const last = d.messages?.at(-1)
  const th = d.thread as ThreadShown["thread"] & { itemCount?: number; archived?: boolean; parentThreadId?: string | null }
  return settledHistory(row, d, before) && idle(row) && idle(th) && th.branch === x.branch &&
    !("archived" in listed && listed.archived !== false) && row.parentThreadId === null && th.parentThreadId === null && th.archived === false &&
    row.pinned === false && row.snoozed === false && th.snoozed === false &&
    listed.latestRunId === th.latestRunId && Number.isSafeInteger(listed.itemCount) && listed.itemCount! > 0 &&
    th.itemCount === listed.itemCount && d.error === null && th.pendingRequestCount === 0 && Number.isSafeInteger(th.runCount) && th.runCount! > 0 &&
    text(th.latestRunId) && th.latestRunId.endsWith(`:ordinal:${th.runCount}`) &&
    d.messages?.length === 1 && last?.role === "assistant" && text(last.text) &&
    (!d.latestRun || (d.latestRun.runId === th.latestRunId && d.latestRun.status === "completed")) &&
    [row.createdAt, row.updatedAt, row.settledAt].every(v => text(v) &&
      new Date(v).toISOString() === v.replace(/Z$/, v.includes(".") ? "Z" : ".000Z"))
}

// The CLI list can omit branches. Compare its complete membership with an
// independent workspace projection and inspect every branch in that snapshot.
const probe = `set -eo pipefail
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
cd "$HOME/ichor/projects/$ID"
[ -d .git ] && [ ! -L .git ] || exit 1
[ "$(pwd -P)" = "$HOME/ichor/projects/$ID" ]
[ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ]
${ORIGIN}
origin_ok
python3 -I -S - "\${T3CODE_HOME:-$HOME/.t3}" "$T3" <<'PY'
`

/** Evidence only. The caller must compare a fresh observation before dispatch. */
export async function historicalCollision(s: Server, p: Project, q: Kept, t: KeptTask, x: WorkerStart,
  current: () => boolean): Promise<string | undefined> {
  return inspectCollision(s, p, q, t, x, current, () => {})
}

export async function inspectCollision(s: Server, p: Project, q: Kept, t: KeptTask, x: WorkerStart,
  current: () => boolean, gate: (name: string) => void): Promise<string | undefined> {
  try {
    gate("identity")
    const base = branchOf(q), before = Math.min(q.at, q.wished ?? q.at)
    // The handoff keeps the lookup receipt under its original key. Only the
    // corresponding replacement may hold a submit intent during the last read.
    const retry = t.collisionRetry
    const original = retry ? { ...t, branchRetry: undefined, collisionRetry: undefined, workerStart: x } : t
    const next = taskBranch(base, q, { ...t, branchRetry: 1 })
    const repairs = t.workerRepairs
    if (next === x.branch || (repairs && (repairs.key !== attemptKey(q, t) || !Number.isInteger(repairs.count) ||
        repairs.count < 0 || repairs.count > (retry ? 3 : 2) || repairs.pickup || repairs.scoutQueuedAt))) return
    if (retry ? retry.original !== x || retry.at !== q.at || retry.wish !== (q.wished ?? q.at) ||
        retry.count < 1 || t.branchRetry !== 1 || !repairs || repairs.count !== retry.count ||
        (t.workerStart && (t.workerStart.phase !== "submit" || t.workerStart.key !== repairs.key ||
          t.workerStart.base !== x.base || t.workerStart.had !== x.had || t.workerStart.branch !== next ||
          t.workerStart.title !== x.title || t.workerStart.token === x.token))
      : t.workerStart !== x || t.branchRetry) return
    const at = parseInt(x.token.slice(0, 12), 16), receipt = lookupReceipt(x)
    const stamp = t.parked && repairStamp(p, q, t, x)
    const valid = () => {
      const host = get("server", s.id), project = get("project", p.id)
      return current() && (!t.parked || (!!stamp && repairStamp(p, q, t, x) === stamp)) &&
        x.phase === "lookup" && x.lookupReceipt === receipt && lookupReceipt(x) === receipt &&
        fresh(q) === q && taskForQuest(q.id, t.id) === t &&
        !!host && !!project && !project.archived && takes(project, host) && host.on && host.load?.online === true &&
        readableWorker(host, project) && !host.rented?.drain && (!host.agent || (host.agent.connected === true && !host.agent.revoked &&
          host.agent.joined <= at)) && originOf(host, project) === x.origin && !stepIsHeld(q, "task", t.n)
    }
    if (!s.on || !s.load?.online || !readableWorker(s, p) || s.rented?.drain ||
        q.project !== p.id || q.state !== "working" || q.resuming || !Array.isArray(q.threads) ||
        t.quest !== q.id || t.state !== "waiting" || t.tries !== 0 || t.run || t.check || (t.parked !== undefined && t.parked?.unsentRepair !== true) || t.commit ||
        t.providerRecovery || t.sleepCopy || t.retainedRental || t.retryRun || t.retryProof || t.retryMerge ||
        t.proved || t.proofTarget || t.proofs?.length || t.merge ||
        x.phase !== "lookup" || x.server !== s.id || x.origin !== originOf(s, p) ||
        !/^[a-f0-9]{24}$/.test(x.token) || !Number.isSafeInteger(q.at) || !Number.isSafeInteger(before) || before <= 0 || at < q.at ||
        at > Date.now() || at < (q.wished ?? q.at) || x.key !== attemptKey(q, original) || x.had !== wordsTotal(q) || !text(x.model) ||
        x.title !== titles.party(q, t) || x.base !== "origin/" + base ||
        x.branch !== taskBranch(base, q, original) || !valid()) return
    gate("handoff")
    const handoff = t.parked ? await unsentRepairEvidence(p, q, t, x, valid) : undefined
    if (!valid() || (t.parked && !text(handoff))) return
    gate("list")
    const rows = await listThreads(s, p, 30_000, true)
    if (!valid() || !rows?.length || rows.length > 10000 || new Set(rows.map(r => r.threadId)).size !== rows.length) return
    const matches = rows.filter(r => r.title === x.title)
    const row = matches[0]
    const prefix = base + "-" + t.n + "-"
    if (matches.length !== 1 || !row || !text(row.projectId) ||
        rows.some(r => !text(r.threadId) || !text(r.title) || !text(r.status) || r.projectId !== row.projectId ||
          typeof r.settled !== "boolean" || ("branch" in r && r.branch !== null && (!text(r.branch) ||
            (r !== row && r.branch.includes(prefix))))) ||
        claimed(p, t, x, next, row.threadId)) return
    gate("show")
    const d = await writerDetails(s, row.threadId)
    if (!valid() || !d || !historical(row, d, x, before) || !text(d.thread.worktreePath) || claimed(p, t, x, next, row.threadId)) return
    gate("window")
    // Compare the wider CLI window with every projected message, separately from turn items.
    const full = await cli(s, '"$T3" thread show "$ID" --messages "$N" --json', { ID: row.threadId, N: "100" })
    if (!valid() || !full.ok || full.lost || claimed(p, t, x, next, row.threadId)) return
    const wide = JSON.parse(full.out) as ThreadShown
    if (wide.error !== null || digest(wide.thread) !== digest(d.thread) || digest(wide.latestRun ?? null) !== digest(d.latestRun ?? null) ||
        !Array.isArray(wide.messages) || !wide.messages.length || wide.messages.length > 100 ||
        wide.messages.some(m => !text(m.runId) || !text(m.role) || typeof m.text !== "string") ||
        digest(wide.messages.at(-1)) !== digest(d.messages?.[0])) return
    const total = wide.messages.length
    for (const record of [row, d.thread, wide, d]) {
      if ("messageCount" in record && record.messageCount !== total) return
      if ("truncated" in record && record.truncated !== false) return
    }
    const script = await Bun.file(import.meta.dir + "/historical-probe.py").text()
    if (!valid() || claimed(p, t, x, next, row.threadId)) return
    gate("repository")
    const author = t.parked && all("task").find(a => a.quest === q.id && a.run?.thread === t.parked!.thread)
    const result = await cli(s, probe + script + "\nPY", { ID: p.id, URL: p.url, RELAY: relayUrl(s, p.id, p.url),
      BASE: base, QUEST: q.commit ?? "", SOURCE: author?.commit ?? "", OLD: t.parked?.branch ?? "",
      MAIN: p.branch, BEFORE: String(before), SOURCE_PARK: t.parked ? parkedRef(t.parked) : "",
      TARGET: x.branch, TITLE: x.title, THREAD: row.threadId, PARK: parkedRef({ thread: row.threadId }),
      PROJECT: row.projectId, MEMBERS: digest(rows.map(r => [r.threadId, r.title] as const).sort(([a], [b]) => a < b ? -1 : 1)),
      WORK: d.thread.worktreePath, CREATED: row.createdAt!, SETTLED: row.settledAt!, UPDATED: row.updatedAt,
      ITEMS: String((row as Listed & { itemCount: number }).itemCount),
      MESSAGES: digest(wide.messages.map(m => [m.runId, m.role, m.text])),
      LAST: d.thread.latestRunId!, COUNT: String(d.thread.runCount) }, "", 45_000)
    const lines = result.out.trim().split("\n")
    const stages = ["origin", "refs", "history", "checkouts", "projection", "membership", "thread", "messages", "pending", "processes"]
    for (const stage of stages) {
      if (stage === "history" && lines[0] === "@gate checkouts") continue
      if (lines.shift() !== "@gate " + stage) return
      gate(stage)
    }
    if (!valid() || !result.ok || result.lost || lines.length !== 1 || !/^@history [a-f0-9]{64}$/.test(lines[0]!)) return
    gate("ownership")
    if (claimed(p, t, x, next, row.threadId)) return
    return digest([x.lookupReceipt, before, handoff, row, d.thread, d.latestRun, wide.messages, lines[0]])
  } catch { return undefined }
}
