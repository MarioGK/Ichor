import type { WorkerProjection } from "./t3-projection.ts"
import type { WorkerEvidence } from "./worker-evidence.ts"

export type RepairRun = [number, string, string, string, string]

/** Validate ordered repair messages inside the same read transaction as the terminal snapshot. */
export function repairHistoryProbe(tools: WorkerProjection, evidence: WorkerEvidence, rows: ReturnType<WorkerEvidence["query"]>,
  row: Record<string, unknown>, history: RepairRun[]) {
  const { env, P, stamp } = tools, { check, sha, record, id, one, object } = evidence
  const thread = id(env.THREAD), runId = id(env.RUN_ID)
  const author = Number(env.AUTHOR), authorEnd = Number(env.AUTHOR_END), start = Number(env.START), end = Number(env.END)
  if (env.REPAIR_TURNS === undefined) {
    // Preserve the original two-turn receipt bytes.
    const [first, second] = history
    check(history.length === 2 && first![0] === 1 && first![1] === runId.slice(0, -1) + "1" && first![2] === "completed" &&
      second![0] === 2 && second![1] === runId && second![2] === "completed" &&
      stamp(first![4]) >= author && stamp(first![3]) <= stamp(first![4]) && stamp(first![4]) <= authorEnd &&
      authorEnd <= start && start <= stamp(second![3]) && stamp(second![3]) <= stamp(second![4]) && stamp(second![4]) <= end)
    return history
  }
  function idle(value: Record<string, unknown>) {
    for (const k of ["pendingBackgroundTasks", "pendingRequests", "pendingQuestionRequestIds", "pendingApprovalRequestIds",
      "pendingMessages", "queuedMessages"]) check(value[k] == null || (Array.isArray(value[k]) && !value[k].length))
    for (const k of ["pendingRequestCount", "pendingApprovalCount", "pendingMessageCount", "queuedMessageCount",
      "waitingForInput", "blockedOnThreadWait"]) check(value[k] == null || value[k] === false || value[k] === 0)
  }
  const proof = record(env.REPAIR_TURNS), count = history.length
  check(proof.version === 1 && sha(id(row.worktreePath)) === proof.checkout)
  if (!Array.isArray(proof.turns)) throw Error()
  const turns = proof.turns.map(object)
  check(count >= 3 && turns.length === count && history.at(-1)![1] === runId)
  check(row.id === thread && (!("threadId" in row) || row.threadId === thread) &&
    (!("status" in row) || row.status === "completed") && (!("runCount" in row) || row.runCount === count) &&
    (!("latestRunId" in row) || row.latestRunId === runId))
  check(one(rows(`SELECT project_id FROM ${P}threads WHERE thread_id=?`, thread))[0] === row.projectId)
  idle(row)
  const [status, body] = one(rows(`SELECT status,payload_json FROM ${P}provider_threads WHERE thread_id=?`, thread))
  const provider = record(body)
  check(status === "idle" && provider.status === status && provider.appThreadId === thread)
  idle(provider)
  check(Array.isArray(provider.pendingBackgroundTasks) && !provider.pendingBackgroundTasks.length)
  check(!rows(`SELECT 1 FROM ${P}runtime_requests WHERE thread_id=?
    AND (status IS NULL OR status NOT IN ('resolved','cancelled')) LIMIT 1`, thread).length)
  const records = rows(`SELECT payload_json FROM ${P}runs WHERE thread_id=? ORDER BY ordinal`, thread)
  const messages = rows<[string, string, string, number, string, string, string]>(
    `SELECT message_id,run_id,role,streaming,created_at,updated_at,payload_json FROM ${P}messages WHERE thread_id=?`, thread)
  check(!("messageCount" in row) || row.messageCount === messages.length)
  type Message = [string, string, string, string]
  const byRun = new Map<string, Map<string, Message>>(), ids = new Set<string>()
  for (const [mid, rid, role, streaming, created, updated, raw] of messages) {
    const m = record(raw)
    check(id(mid) && !ids.has(mid) && m.id === mid)
    ids.add(mid)
    if (typeof m.text !== "string" || !m.text) throw Error()
    check(m.threadId === thread && m.runId === rid && m.role === role && streaming === 0 && m.streaming === false &&
      m.createdAt === created && m.updatedAt === updated)
    const pair = byRun.get(rid) ?? new Map<string, Message>()
    check((role === "user" || role === "assistant") && !pair.has(role))
    pair.set(role, [created, updated, m.text, mid])
    byRun.set(rid, pair)
  }
  check(byRun.size === count && author <= authorEnd && authorEnd <= start && start <= end)
  const repair = one(turns.filter(t => t.kind === "repair")).ordinal
  if (typeof repair !== "number") throw Error()
  check(repair > 1 && repair <= count && turns[0]!.kind === "launch" && turns[0]!.started === author && turns.at(-1)!.started === start)
  const result = []
  let previous: string | null = null, priorEnd = 0
  for (const [i, run] of history.entries()) {
    const n = i + 1, turn = turns[i]!, rid = `run:thread:${encodeURIComponent(thread)}:ordinal:${n}`
    check(run[0] === n && run[1] === rid && run[2] === "completed")
    const requested = stamp(run[3]), completed = stamp(run[4])
    const user = byRun.get(rid)!.get("user")!, reply = byRun.get(rid)!.get("assistant")!
    const payload = record(records[i]![0])
    check(payload.threadId === thread && payload.userMessageId === user[3] &&
      [payload.ordinal, payload.id, payload.status, payload.requestedAt, payload.completedAt].every((v, j) => v === run[j]))
    const times = [priorEnd, requested, stamp(user[0]), stamp(user[1]), stamp(reply[0]), stamp(reply[1]), completed, end]
    check(times.every((t, j) => !j || times[j - 1]! <= t))
    const request = sha(JSON.stringify(user[2])), answer = sha(JSON.stringify(reply[2]))
    const { sent, acknowledged, started } = turn
    if (typeof sent !== "number" || typeof started !== "number" || typeof acknowledged !== "number") throw Error()
    check(turn.ordinal === n && (turn.runId === rid || (n === count && !("runId" in turn))) &&
      turn.request === request && (turn.prior ?? null) === previous && priorEnd <= sent && sent <= requested &&
      requested <= acknowledged && acknowledged <= started && started <= completed)
    check(n < repair ? completed <= authorEnd : authorEnd <= sent)
    result.push([run, user.slice(0, 2), user[3], request, reply.slice(0, 2), reply[3], answer])
    previous = answer
    priorEnd = completed
  }
  check(previous === proof.answer)
  return [1, result]
}
