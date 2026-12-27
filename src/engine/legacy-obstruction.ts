/** One old release wrote the same intent for a failed lookup and a send.
 * Only the original worker's continuous launch journal can distinguish this
 * specific obstruction. No absence-only, cross-worker or modern fallback. */
import { gitRead } from "../git.ts"
import { ORIGIN, relayUrl } from "../park.ts"
import { run } from "../servers.ts"
import { confirmWrite, get, save, taskForQuest } from "../store.ts"
import { titles } from "../t3.ts"
import type { Project, Server } from "../types.ts"
import { fresh, hash, type Kept, type KeptTask } from "./kept.ts"
import { pickupAllowed } from "./parked-pickup.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"

// bbfb0ddca:src/t3.ts:369-380,1162-1168 rejected a different-branch,
// same-title unsettled worker BEFORE beforeSubmit. Bound to its live interval.
const deployed = Date.parse("2026-12-27T00:15:47.041Z")
const replaced = Date.parse("2026-12-27T00:59:13.520Z")

export const obstructionProbe = `set -eo pipefail
cd "$HOME/ichor/projects/$ID"
[ -d .git ]
${ORIGIN}
origin_ok
refs=$(git for-each-ref --format='%(refname)' "refs/heads/$TARGET" "refs/remotes/origin/$TARGET")
[ -z "$refs" ]
trees=$(git worktree list --porcelain)
grep -Fxq "branch refs/heads/$ORIGINAL" <<< "$trees"
if grep -Fxq "branch refs/heads/$TARGET" <<< "$trees"; then exit 1; else [ "$?" = 1 ]; fi
python3 -I -S - "\${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite" <<'PY'
import json, os, sqlite3, sys
from pathlib import Path
db = sqlite3.connect(Path(sys.argv[1]).absolute().as_uri() + "?mode=ro", uri=True, timeout=1)
db.execute("PRAGMA query_only=ON")
db.execute("BEGIN")
def require(condition):
    if not condition: sys.exit(1)
thread, original, target, title, since, until = (os.environ[k] for k in ("THREAD","ORIGINAL","TARGET","TITLE","SINCE","UNTIL"))
first, last, count, earliest, latest = db.execute("SELECT min(sequence),max(sequence),count(*),min(occurred_at),max(occurred_at) FROM orchestration_events").fetchone()
require(first == 1 and last == count and earliest < since and latest > until)
(project, payload,), = db.execute("""SELECT t.project_id,t.payload_json FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id=t.project_id WHERE t.thread_id=? AND p.workspace_root=?
    AND COALESCE(t.deleted_at,'')='' AND COALESCE(p.deleted_at,'')=''""", (thread, str(Path.cwd()))).fetchall()
head = json.loads(payload)
require(head["id"] == thread and head["title"] == title and head["branch"] == original and not head.get("activeRunId"))
require(not db.execute("SELECT 1 FROM orchestration_v2_thread_launch_workflows WHERE branch=? OR title=? LIMIT 1", (target,title)).fetchone())
# Include archived and deleted threads. A renamed, settled or unrecorded
# launch at any time invalidates this compatibility path.
created = []
for owner, kind, at, body in db.execute("""SELECT stream_id,event_type,occurred_at,payload_json FROM orchestration_events
    WHERE event_type LIKE 'thread.%' ORDER BY sequence"""):
    data = json.loads(body)
    if owner != thread:
        require(data.get("branch") not in (target, original) and data.get("title") != title)
        continue
    require(kind in ("thread.created","thread.metadata-updated") and data["projectId"] == project and data["id"] == thread)
    require(data["title"] == title and data["branch"] == original and data["settledAt"] is None and not data.get("deletedAt"))
    if kind == "thread.created": created.append(at)
require(len(created) == 1 and created[0] < since)
# Prove the same provider turn spanned the entire attempted start.
active = set()
failed = set()
for at, body in db.execute("SELECT occurred_at,payload_json FROM orchestration_events WHERE stream_id=? AND event_type='run.updated'", (thread,)):
    turn = json.loads(body)
    require(turn["threadId"] == thread)
    if turn["status"] == "running" and at < since and turn["startedAt"] == at: active.add(turn["id"])
    if turn["status"] == "failed" and at > until and turn["completedAt"] == at: failed.add(turn["id"])
require(len(active & failed) == 1)
require(db.execute("SELECT 1 FROM orchestration_command_receipts WHERE aggregate_id=? AND command_type='thread.create' AND status='accepted' AND accepted_at=?", (thread,created[0])).fetchone())
require(db.execute("SELECT 1 FROM orchestration_command_receipts WHERE accepted_at>? LIMIT 1", (until,)).fetchone())
require(not db.execute("SELECT 1 FROM orchestration_command_receipts WHERE accepted_at BETWEEN ? AND ? AND command_type='thread.create'", (since,until)).fetchone())
print("@obstructed")
PY`

export async function recoverObstruction(p: Project, q: Kept, t: KeptTask, s: Server, current: () => boolean) {
  const x = t.workerStart, r = t.run, old = t.parked
  if (!x || x.phase !== undefined || x.origin !== undefined || x.lookupReceipt !== undefined ||
      !/^[a-f0-9]{24}$/.test(x.token) || t.role !== "builder" || t.tries !== 0 || t.workerRepairs || t.providerRecovery ||
      t.retryRun || t.retryMerge || t.retryProof || t.commit || t.sleepCopy || t.branchRetry || !r?.ended || !r.branch ||
      !old || old.thread !== r.thread || old.branch !== r.branch || old.from || old.snapshot || old.verifyTerminal ||
      r.server !== s.id || x.server !== s.id || x.model !== r.model || x.branch === r.branch ||
      !s.rented || s.rented.made > r.started || !s.agent?.connected || s.agent.revoked) return false
  const prefix = new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]{5}$`)
  const at = Number.parseInt(x.token.slice(0, 12), 16)
  const expected = `ichor/q${q.n}-${t.n}-${hash(`${q.starts ?? 0} ${r.thread}`).slice(0, 5)}`
  const obstruction = q.events?.find(e => e.what === "waits" && e.at > at)
  if (x.title !== titles.party(q, t) || x.branch !== expected || !prefix.test(r.branch) || x.base !== "origin/ichor/q" + q.n ||
      at < deployed || at >= replaced || !(r.started < r.ended && r.ended < at) ||
      !obstruction || obstruction.at >= replaced || obstruction.why !== `Checking whether the agent started on ${s.id}. Waiting for a matching thread before continuing.` ||
      !q.threads?.includes(r.thread) || !q.agents?.some(a => a.thread === r.thread && a.n === t.n && a.server === s.id &&
        a.role === "builder" && a.started === r.started && a.ended === r.ended && a.branch === r.branch)) return false
  const valid = () => {
    const worker = get("server", s.id), latest = fresh(q)
    return current() && taskForQuest(q.id, t.id) === t && latest && latest.agents === q.agents &&
      latest.events === q.events && latest.threads === q.threads && pickupAllowed(latest, t) &&
      worker?.load?.online && worker.agent?.connected && !worker.agent.revoked && readableWorker(worker, p)
  }
  if (!valid()) return false
  const parked = { ...old, from: r.server, verifyTerminal: true as const }
  const verify = () => terminalRevision(p, { ...t, parked }, true)
  const revision = await verify()
  if (!revision || !valid()) return false
  const remote = await gitRead(p, `[ "$(git remote get-url origin)" = "$URL" ]
refs=$(git ls-remote --refs origin "refs/heads/$TARGET" "refs/heads/$TARGET-parked")
[ -z "$refs" ] && echo @absent`, { TARGET: x.branch, URL: p.url }).catch(() => undefined)
  if (!remote?.ok || !remote.ready || remote.out.trim() !== "@absent" || !valid()) return false
  const evidence = await run(s, obstructionProbe, { ID: p.id, URL: p.url, RELAY: relayUrl(s, p.id, p.url),
    THREAD: r.thread, ORIGINAL: r.branch, TARGET: x.branch,
    TITLE: x.title, SINCE: new Date(at).toISOString(), UNTIL: new Date(obstruction.at).toISOString() }, "", 15_000).catch(() => undefined)
  if (!evidence?.ok || evidence.lost || evidence.out.trim() !== "@obstructed" || !valid() ||
      revision !== await verify() || !valid()) return false
  // The writer still belongs to this task. Reconciliation and verified pickup
  // must both succeed on the next tick before any launch can be submitted.
  save("task", { ...t, workerStart: undefined, workerRepairs: { key: x.key, count: 1 }, parked } as KeptTask)
  await confirmWrite("task", t.id)
  return true
}
