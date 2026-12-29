/** Fast read-only SQLite thread inventory. Any failure returns `undefined` so callers fall back to `t3.listThreads`. */
import { readFileSync } from "node:fs"
import { repoTarget, type WorkspaceRepo } from "./repos.ts"
import { run } from "./servers.ts"
import type * as t3 from "./t3.ts"
import type { Project, Server } from "./types.ts"

export type FastListed = t3.Listed & {
  activeRunId?: string | null
  latestRunId?: string | null
  runCount?: number
  pendingRequestCount?: number
  pendingBackgroundTasks?: number
  snoozedUntil?: string | null
  branch?: string | null
  worktreePath?: string | null
}

let script: string | undefined

function loadScript() {
  script ??= readFileSync(new URL("./thread-inventory-fast.py", import.meta.url), "utf8")
  return script
}

function isOptStr(v: unknown): boolean {
  return v === undefined || v === null || typeof v === "string"
}

function isOptBool(v: unknown): boolean {
  return v === undefined || typeof v === "boolean"
}

function isOptCount(v: unknown): boolean {
  return v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0)
}

function validRow(row: unknown): row is FastListed {
  if (!row || typeof row !== "object") return false
  const r = row as Record<string, unknown>
  if (typeof r.threadId !== "string" || !r.threadId) return false
  if (typeof r.projectId !== "string") return false
  if (typeof r.title !== "string") return false
  if (typeof r.status !== "string") return false
  if (typeof r.updatedAt !== "string") return false
  if (typeof r.settled !== "boolean") return false
  if (typeof r.link !== "string") return false
  return isOptStr(r.createdAt)
    && isOptStr(r.settledAt)
    && isOptStr(r.snoozedUntil)
    && isOptStr(r.parentThreadId)
    && isOptStr(r.activeRunId)
    && isOptStr(r.latestRunId)
    && isOptStr(r.branch)
    && isOptStr(r.worktreePath)
    && isOptBool(r.snoozed)
    && isOptBool(r.pinned)
    && isOptBool(r.readOnly)
    && isOptBool(r.waitingForInput)
    && isOptCount(r.runCount)
    && isOptCount(r.pendingRequestCount)
    && isOptCount(r.pendingBackgroundTasks)
}

export async function fastProjectThreads(
  server: Server,
  project: Project,
  ms = 5_000,
  repo?: string | WorkspaceRepo,
): Promise<FastListed[] | undefined> {
  if (!server.on) return undefined
  if (server.rented && server.rented.state !== "awake") return undefined
  if (!project.id || typeof project.id !== "string") return undefined
  try {
    const dirId = repo ? repoTarget(project, repo).id : project.id
    const input = JSON.stringify({ project: dirId })
    const result = await run(server, 'python3 -I -c "$SCRIPT"', { SCRIPT: loadScript(), FAST_INVENTORY: "1" }, input, ms)
    if (!result.ok || result.lost || !result.out) return undefined
    const parsed = JSON.parse(result.out) as { ok?: unknown; threads?: unknown } | null
    if (!parsed || parsed.ok !== true || !Array.isArray(parsed.threads)) return undefined
    if (!parsed.threads.every(validRow)) return undefined
    return parsed.threads
  } catch {
    return undefined
  }
}
