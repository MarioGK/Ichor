import type { repairHistoryProbe } from "./repair-history-probe.ts"
import type { answer } from "./t3.ts"

/** Executed on the original worker inside the terminal probe's read-only transaction.
 * A system-looking string in a user message never proves a background command. */
export function commandHistory(parse: typeof answer, ...args: Parameters<typeof repairHistoryProbe>) {
  const [{ env, P, stamp }, { check, id, record, one, object, sha }, rows, row, history] = args
  const thread = id(env.THREAD), provider = id(row.activeProviderThreadId)
  const start = Number(env.START), end = Number(env.END), fault = Number(env.FAULT)
  const first = history[0]!, last = history[1]!
  check(history.length === 2 && [start, end, fault].every(Number.isSafeInteger))
  check(row.id === thread && row.projectId === env.PROJECT && row.worktreePath === env.VERIFY_WORK &&
    row.createdAt === env.CREATED && row.deletedAt == null && row.archivedAt == null && !row.snoozedAt &&
    !row.activeRunId && !row.movedTo && !row.readOnly)
  check(one(rows(`SELECT project_id FROM ${P}threads WHERE thread_id=?`, thread))[0] === row.projectId)
  const [pid, status, from, to, raw] = one(rows(`SELECT provider_thread_id,status,first_run_ordinal,last_run_ordinal,payload_json
    FROM ${P}provider_threads WHERE thread_id=?`, thread))
  const state = record(raw)
  check(pid === provider && state.id === pid && state.appThreadId === thread && status === "idle" && state.status === status &&
    from === 1 && to === 2 && state.firstRunOrdinal === from && state.lastRunOrdinal === to &&
    Array.isArray(state.pendingBackgroundTasks) && !state.pendingBackgroundTasks.length)
  check(!rows(`SELECT 1 FROM ${P}runtime_requests WHERE thread_id=? LIMIT 1`, thread).length)
  check(!rows("SELECT 1 FROM orchestration_v2_thread_launch_workflows WHERE thread_id=? LIMIT 1", thread).length)
  check(stamp(row.createdAt) <= stamp(first[3]) && stamp(first[3]) <= start && start <= stamp(first[4]) &&
    stamp(first[4]) <= end && end <= fault && fault < stamp(last[3]) && stamp(last[4]) <= stamp(env.UPDATED))
  const payloads = rows(`SELECT provider_thread_id,payload_json FROM ${P}runs WHERE thread_id=? ORDER BY ordinal`, thread)
  const attempts = rows(`SELECT attempt_id,run_id,status FROM ${P}run_attempts WHERE thread_id=? ORDER BY run_id`, thread)
  check(attempts.length === history.length)
  const messages = rows(`SELECT message_id,run_id,role,streaming,created_at,updated_at,payload_json FROM ${P}messages
    WHERE thread_id=? ORDER BY created_at,message_id`, thread)
  const ids = new Set<string>()
  const all = messages.map(([mid, rid, role, streaming, created, updated, raw]) => {
    const m = record(raw)
    check(!ids.has(id(mid)) && m.id === mid && m.threadId === thread && m.runId === rid &&
      (rid === first[1] || rid === last[1]) && m.role === role && streaming === 0 && m.streaming === false &&
      m.createdBy === "agent" && m.createdAt === created && m.updatedAt === updated && stamp(created) <= stamp(updated) &&
      !m.senderThreadId && !m.delegatedCompletion && !m.scheduledTaskId && !m.workflowScript && !m.idleCompaction &&
      Array.isArray(m.attachments) && !m.attachments.length)
    ids.add(id(mid))
    return m
  })
  for (const [i, run] of history.entries()) {
    const [ordinal, rid, outcome, requested, completed] = run
    const [owner, raw] = payloads[i]!, payload = record(raw)
    check(ordinal === i + 1 && rid === `run:thread:${encodeURIComponent(thread)}:ordinal:${ordinal}` &&
      outcome === "completed" && stamp(requested) <= stamp(payload.startedAt) && stamp(payload.startedAt) <= stamp(completed) &&
      owner === provider && payload.providerThreadId === provider && payload.threadId === thread &&
      [payload.ordinal, payload.id, payload.status, payload.requestedAt, payload.completedAt].every((value, j) => value === run[j]) &&
      !payload.explicitQueue && !payload.delegatedCompletion && !payload.manualContinuationOfRunId)
    const [attempt, attemptRun, status] = attempts[i]!
    check(attempt === id(payload.activeAttemptId) && attemptRun === rid && status === "completed")
    const turn = all.filter(m => m.runId === rid), prompt = turn[0]!, reply = turn.at(-1)!
    check(turn.length >= 2 && prompt.id === payload.userMessageId && prompt.createdAt === requested &&
      reply.role === "assistant" && reply.creationSource === "provider" && !reply.notification &&
      stamp(reply.updatedAt) <= stamp(completed) && parse<{ done?: unknown }>(id(reply.text))?.done === true)
    for (const request of turn.slice(0,-1)) check(request.role === "user" && stamp(request.createdAt) >= stamp(requested) &&
      stamp(request.updatedAt) <= stamp(reply.createdAt))
    if (i === 0) {
      // Agent steering during the original run is covered only by its subsequent answer.
      check(turn.slice(0,-1).every(m => m.creationSource === "mcp" && !m.notification))
      continue
    }
    const notice = object(prompt.notification), source = object(notice.source)
    check(turn.length === 2 && prompt.creationSource === "provider" && notice.outcome === "completed" &&
      (source.kind === "background_command" || source.kind === "command") && source.commandCount === 1 &&
      (!("sourceRunId" in notice) || notice.sourceRunId === first[1]) &&
      !notice.threads && rid === env.RUN_ID && sha(id(reply.text)) === env.REPLY)
  }
  return sha(JSON.stringify([row.projectId, row.worktreePath, provider, history, payloads, attempts, messages]))
}
