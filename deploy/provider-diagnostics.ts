import type { WriterEvidence } from "../src/engine/worker-ownership.ts"
import { worker } from "../src/server-role.ts"
import { get } from "../src/store.ts"
import type { Project } from "../src/types.ts"
import { inspectWorkerTurn, listThreads } from "../src/t3.ts"

const unavailable = { provider: null, queuedWork: null, pendingRequests: null, active: null }

/** A second observation can explain a blocker, but never authorizes replacement. */
export async function observeAttempt(project: Project, item: WriterEvidence) {
  const s = get("server", item.server)
  if (!item.thread || !item.branch || !s || !worker(s) || !s.on || s.load?.online === false ||
      (s.rented && (s.rented.state !== "awake" || s.rented.project !== project.id))) return unavailable
  try {
    const rows = await listThreads(s, project, 20_000, true)
    const matches = rows?.filter(row => row.threadId === item.thread)
    if (!rows || matches?.length !== 1 || !matches[0]?.projectId ||
        rows.some(row => row.projectId !== matches[0]!.projectId)) return unavailable
    const d = await inspectWorkerTurn(s, item.thread)
    if (!d || d.thread.projectId !== matches[0].projectId || d.thread.branch !== item.branch) return unavailable
    const th = d.thread as typeof d.thread & { activeRunId?: string | null }
    const id = th.activeRunId
    const last = d.messages?.at(-1)?.runId
    const active = typeof id === "string" && !!id.trim()
    const pendingRequests = Number.isSafeInteger(th.pendingRequestCount) && th.pendingRequestCount! >= 0
      ? th.pendingRequestCount! : null
    const queuedWork = active && typeof last === "string" && last ? last !== id : null
    const signal = active && d.provider
    return {
      active: active ? true : id === null ? false : null,
      queuedWork, pendingRequests,
      provider: signal ? {
        kind: signal.kind, repeats: signal.repeats ?? null, at: signal.at,
        retryAt: signal.retryAt ?? null, delayMs: signal.retryAt ? signal.retryAt - signal.at : null,
      } : null,
    }
  } catch {
    return unavailable
  }
}
