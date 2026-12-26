/**
 * Angel verification, before and after the live tick, using the running service's ICHOR_HOME:
 * sqlite3 -readonly "${ICHOR_HOME:-$HOME/.local/share/ichor}/ichor.db" <<'SQL'
 * SELECT id,json_extract(json,'$.url') FROM docs WHERE kind='project' AND NOT coalesce(json_extract(json,'$.archived'),0);
 * SELECT id,json_extract(json,'$.ssh') FROM docs WHERE kind='server' AND json_extract(json,'$.on')=1
 *   AND json_extract(json,'$.rented') IS NULL ORDER BY id;
 * SELECT json_extract(json,'$.project'),json_extract(json,'$.n'),json_extract(json,'$.cleanup.checkRecheck')
 *   FROM docs WHERE kind='quest' AND json_extract(json,'$.n') IN (7,8);
 * SQL
 * Match the active ICHOR_REPO project as ichorWorkspace does. For each distinct SSH destination
 * (null means local), use the cleanup account and set ID to that project id. Save the output of:
 * d="$HOME/ichor/projects/$ID"
 * git -C "$d" worktree list --porcelain
 * for b in ichor/q7-3-check-1si6m ichor/q8-1-check-3ejcj; do
 *   echo "$b"
 *   git -C "$d" branch --list --format='%(refname) %(objectname)' "$b"
 * done
 * Match whole "branch refs/heads/$b" lines. Report each host's saved outcome and reason alongside
 * both listings. A local ref can survive removal. Missing records or failed listings prove no absence.
 */
import { runWorktreeCleanup } from "./cleanup.ts"
import { hide } from "./secret.ts"
import { all, get, save } from "./store.ts"
import { ichorWorkspace } from "./suggest.ts"
import * as t3 from "./t3.ts"
import { checkQuiet, collectStoreThreads } from "./threads.ts"
import type { Cleanup, Project, Quest, Server } from "./types.ts"

const targets = new Map([
  [7, "ichor/q7-3-check-1si6m"],
  [8, "ichor/q8-1-check-3ejcj"],
])
type Result = NonNullable<Cleanup["checkRecheck"]>["results"][number]

export function needsCheckRecheck(q: Quest): boolean {
  return targets.has(q.n) && (q.state === "delivered" || q.state === "stopped")
    && q.cleaned === true && !!q.cleanup && !q.cleanup.checkRecheck
    && !["looking", "taking", "bringing"].includes(q.undo?.state ?? "")
    && ichorWorkspace()?.id === q.project
}

function current(q: Quest) {
  const cur = get("quest", q.id)
  if (cur && cur.project === q.project && cur.n === q.n && cur.state === q.state
    && cur.ended === q.ended && needsCheckRecheck(cur)) return cur
}

async function inspect(s: Server, p: Project, q: Quest, branch: string, removed: Set<string>): Promise<Result> {
  const server = s.id
  const retain = (reason: string): Result => ({
    server, outcome: "retained",
    why: hide(reason).replace(/\s+/g, " ").trim().slice(0, 300) || "could not inspect this server",
  })
  if (s.load && !s.load.online) return retain(s.load.error || "server does not answer")
  try {
    const list = await t3.listThreads(s, p)
    if (!list) return retain("server did not list its threads")
    const active = collectStoreThreads({
      projects: all("project"), quests: all("quest"), tasks: all("task"), routines: all("routine"),
    })
    if (active.unknownActiveBranchProjects.has(p.id)) return retain("an active run has no known branch")
    if (active.activeBranchesByProject.get(p.id)?.has(branch)) return retain("an active run uses this branch")

    const unsettled: string[] = []
    for (const t of list) {
      // Even a settled thread may still have a running turn or background work.
      if (t.settled === true && checkQuiet({ ...t, settled: false }, {
        now: Date.now(), minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true, activeRunIds: active.activeRunIds,
      }).ok) continue
      if (!current(q)) return retain("quest changed")
      if (!t.threadId) return retain("cannot identify a thread")
      const name = await t3.threadBranch(s, t.threadId)
      if (name === undefined) return retain("could not identify a thread's branch")
      if (name) unsettled.push(name.replace(/^refs\/heads\//, ""))
    }

    if (!current(q)) return retain("quest changed")
    const host = get("server", server)
    if (!host?.on || host.rented || host.ssh !== s.ssh || (host.load && !host.load.online)) {
      return retain("server is no longer available")
    }
    const wt = await runWorktreeCleanup(s, p.id, { mode: "quest", questN: q.n, exactBranch: branch, unsettled })
    if (!wt.ok) return retain(wt.err || "could not inspect worktrees")
    if (wt.kept.length) return retain(wt.kept.map(k => k.why).join(", "))
    if (!wt.removed.length) return { server, outcome: "absent", why: "no worktree on this branch" }
    for (const item of wt.removed) {
      if (item.branch !== branch) return retain("unexpected branch in cleanup result")
      // The cleanup parser redacts and truncates paths. Never infer a match from a partial path.
      if (item.path.length < 500 && !item.path.includes("(hidden)")) removed.add(item.path)
    }
    return { server, outcome: "removed", why: "worktree passed the safety checks and Git removed it" }
  } catch (e) {
    return retain(String(e))
  }
}

export async function recheckOldCheck(q: Quest) {
  const branch = targets.get(q.n)
  const p = ichorWorkspace()
  if (!branch || !p || !current(q)) return
  const results: Result[] = []
  const paths = new Map<string, Set<string>>()
  const own = all("server").filter(s => s.on && !s.rented).sort((a, b) => a.id.localeCompare(b.id))
  const hosts = new Map<string, Server>()
  for (const s of own) {
    const key = s.ssh ?? "@local"
    const first = hosts.get(key)
    if (!first || (first.load && !first.load.online && (!s.load || s.load.online))) hosts.set(key, s)
  }
  for (const s of hosts.values()) {
    if (!current(q)) return
    const removed = new Set<string>()
    const result = await inspect(s, p, q, branch, removed)
    if (!current(q)) return
    results.push(result)
    if (result.outcome === "removed") paths.set(s.id, removed)
  }

  const latest = current(q)
  if (!latest?.cleanup) return
  const left = latest.cleanup.left.filter(x => x.kind !== "worktree" || !paths.get(x.server)?.has(x.path))
  const checkRecheck = { branch, at: Date.now(), results }
  save("quest", { ...latest, cleanup: { ...latest.cleanup, left, checkRecheck } })
}
