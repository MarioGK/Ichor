import { createHash } from "node:crypto"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { unsentAnswerForThread, wordsTotal } from "../ask.ts"
import { ORIGIN, parkedRef, relayUrl } from "../park.ts"
import { allowed, run } from "../servers.ts"
import { all, get, taskForQuest } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import { listThreads, titles, writerDetails, type Listed, type ThreadShown } from "../t3.ts"
import { sending } from "../thread-sending.ts"
import { collectStoreThreads } from "../threads.ts"
import type { Project, Server } from "../types.ts"
import { branchOf, fresh, taskBranch, type Kept, type KeptTask } from "./kept.ts"
import { lookupReceipt, originOf } from "./legacy-start.ts"
import { settledHistory } from "./settled-history.ts"
import { attemptKey, type WorkerStart } from "./worker-start.ts"
import { readableWorker } from "./worker-terminal.ts"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim()

function claimed(p: Project, t: KeptTask, x: WorkerStart, next: string, id: string) {
  const quests = all("quest") as Kept[], tasks = all("task") as KeptTask[]
  const index = collectStoreThreads({ projects: all("project"), quests, routines: all("routine"),
    tasks: tasks.map(a => a === t ? { ...a, workerStart: undefined, collisionRetry: undefined } : a) })
  const branch = (b?: string) => b === x.branch || b === x.branch + "-parked" || b === next || b === next + "-parked"
  const owners = new Map(quests.map(q => [q.id, q.project]))
  return sending.has(id) || index.knownIds.has(id) || index.blocked.has(id) ||
    index.unknownActiveBranchProjects.has(p.id) || index.pendingTitles.get(p.id)?.has(x.title) ||
    Array.from(index.activeBranchesByProject.get(p.id) ?? []).some(branch) ||
    quests.some(q => unsentAnswerForThread(q, id) || unsentCorrectionForThread(q, id) ||
      q.voiceLaunch?.run.thread === id || (q.project === p.id &&
        (branch(q.voiceLaunch?.run.branch) || q.agents?.some(a => branch(a.branch))))) ||
    tasks.some(a => a !== t && ((a.quest === t.quest && a.n === t.n) ||
      a.sleepCopy?.thread === id || a.providerRecovery?.thread === id ||
      ((!owners.has(a.quest) || owners.get(a.quest) === p.id) &&
        (a.workerStart?.title === x.title || branch(a.workerStart?.branch) ||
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
  const th = d.thread, last = d.messages?.at(-1)
  return settledHistory(row, d, before) && idle(row) && idle(th) && th.branch === x.branch &&
    !("parentThreadId" in th && th.parentThreadId) && th.pendingRequestCount === 0 && Number.isSafeInteger(th.runCount) && th.runCount! > 0 &&
    text(th.latestRunId) && th.latestRunId.endsWith(`:ordinal:${th.runCount}`) &&
    d.messages?.length === 1 && last?.role === "assistant" && text(last.text) &&
    (!d.latestRun || (d.latestRun.runId === th.latestRunId && d.latestRun.status === "completed")) &&
    [row.createdAt, row.updatedAt, row.settledAt].every(v => text(v) &&
      new Date(v).toISOString() === v.replace(/Z$/, v.includes(".") ? "Z" : ".000Z"))
}

// The CLI list can omit branches. Compare its complete membership with an
// independent workspace projection and inspect every branch in that snapshot.
const probe = `set -eo pipefail
export GIT_OPTIONAL_LOCKS=0
cd "$HOME/ichor/projects/$ID"
[ -d .git ] && [ ! -L .git ] || exit 1
[ "$(pwd -P)" = "$HOME/ichor/projects/$ID" ]
[ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ]
${ORIGIN}
origin_ok
dirty=$(git status --porcelain --untracked-files=normal)
[ -z "$dirty" ]
refs=$(git for-each-ref --format='%(refname)' "refs/heads/$TARGET" "refs/remotes/origin/$TARGET" "refs/heads/$TARGET-parked" "refs/remotes/origin/$TARGET-parked" "$PARK" \
  "refs/heads/$NEXT" "refs/remotes/origin/$NEXT" "refs/heads/$NEXT-parked" "refs/remotes/origin/$NEXT-parked")
[ -z "$refs" ]
trees=$(git worktree list --porcelain)
[ -n "$trees" ]
if grep -Fx -e "branch refs/heads/$TARGET" -e "branch refs/heads/$TARGET-parked" -e "branch refs/heads/$NEXT" -e "branch refs/heads/$NEXT-parked" <<< "$trees"; then exit 1; else [ "$?" = 1 ]; fi
remote=$(git ls-remote --refs origin "refs/heads/$TARGET" "refs/heads/$TARGET-parked" "refs/heads/$NEXT" "refs/heads/$NEXT-parked" "$PARK")
[ -z "$remote" ]
python3 -I -S - "\${T3CODE_HOME:-$HOME/.t3}" <<'PY'
import hashlib, json, os, sqlite3, sys
from pathlib import Path
def require(ok):
    if not ok: sys.exit(1)
def identity(path):
    st = path.stat()
    return st.st_dev, st.st_ino
def digest(data):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, separators=(',',':')).encode()).hexdigest()
def absent(path):
    try: path.lstat()
    except FileNotFoundError: return
    sys.exit(1)
home, root = Path(sys.argv[1]), Path.cwd()
file = home / "userdata/statev2.sqlite"
store = identity(file)
db = sqlite3.connect(file.absolute().as_uri() + "?mode=ro", uri=True, timeout=1)
db.execute("PRAGMA query_only=ON")
db.execute("BEGIN")
env = os.environ
thread, title, target = env["THREAD"], env["TITLE"], env["TARGET"]
branches = (target, target + "-parked", env["NEXT"], env["NEXT"] + "-parked")
(project,), = db.execute("""SELECT project_id FROM projection_projects WHERE workspace_root=?
    AND COALESCE(deleted_at,'')='' AND COALESCE(archived_at,'')=''""", (str(root),)).fetchall()
require(project == env["PROJECT"])
require(not db.execute("""SELECT 1 FROM orchestration_v2_thread_launch_workflows
    WHERE branch IN (?,?,?,?) OR title=? LIMIT 1""", (*branches,title)).fetchone())
members, match = [], None
for count, (tid, name, deleted, payload) in enumerate(db.execute("""SELECT thread_id,title,deleted_at,payload_json
    FROM orchestration_v2_projection_threads WHERE project_id=? LIMIT 10001""", (project,))):
    require(count < 10000)
    data = json.loads(payload)
    require(data["id"] == tid and data["projectId"] == project and data["title"] == name)
    branch = data["branch"]
    require(branch is None or isinstance(branch,str))
    if tid == thread:
        require(not deleted and match is None and name == title and branch == target)
        match = data
    else:
        require(name != title and branch not in branches)
    if not deleted: members.append([tid,name])
require(match and digest(sorted(members)) == env["MEMBERS"])
require(match.get("activeRunId") is None and not match.get("parentThreadId"))
require(not any(match.get(k) for k in ("pinned","snoozed","waitingForInput","pendingRequests",
    "blockedOnThreadWait","queuedMessages","pendingMessages","pendingBackgroundTasks","resumable")))
require(match["settledAt"] == env["SETTLED"] and match["updatedAt"] == env["UPDATED"] and
    match["createdAt"] == env["CREATED"] and not match.get("deletedAt"))
work = match["worktreePath"]
require(work == env["WORK"] and Path(work).is_absolute())
absent(Path(work))
for folder in (home / "worktrees" / project, root / ".git/worktrees"):
    try: entries = list(folder.iterdir())
    except FileNotFoundError: continue
    require(not any(item.name.startswith(b.replace("/", "-") + "-") for item in entries for b in branches))
runs = db.execute("""SELECT run_id,status FROM orchestration_v2_projection_runs
    WHERE thread_id=? ORDER BY run_id""", (thread,)).fetchall()
require(len(runs) == int(env["COUNT"]) and (env["LAST"],"completed") in runs)
prefix = env["LAST"].rsplit(":ordinal:",1)[0]
require({rid for rid,_ in runs} == {prefix + ":ordinal:" + str(i+1) for i in range(len(runs))})
require(all(status == "completed" for _,status in runs))
require(not db.execute("""SELECT 1 FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id=? AND status='pending' LIMIT 1""", (thread,)).fetchone())
for payload, in db.execute("SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE thread_id=?", (thread,)):
    require(not json.loads(payload).get("pendingBackgroundTasks"))
# A CLI may have started before its workflow reached the database.
proc = Path("/proc")
require((proc / "self/cmdline").is_file())
for process in proc.iterdir():
    if not process.name.isdigit(): continue
    try:
        if process.stat().st_uid != os.getuid(): continue
        args = (process / "cmdline").read_bytes().split(b"\\0")
    except (FileNotFoundError, ProcessLookupError):
        continue
    for value in (title, *branches):
        require(os.fsencode(value) not in args and not any(arg.endswith(b"=" + os.fsencode(value)) for arg in args))
require(identity(file) == store)
print("@history",digest([project,str(root),identity(root / ".git"),store,match,runs]))
PY`

/** Evidence only. The caller must compare a fresh observation before dispatch. */
export async function historicalCollision(s: Server, p: Project, q: Kept, t: KeptTask, x: WorkerStart,
  current: () => boolean): Promise<string | undefined> {
  try {
    const base = branchOf(q), before = Math.min(q.at, q.wished ?? q.at)
    // The handoff keeps the lookup receipt under its original key. Only the
    // corresponding replacement may hold a submit intent during the last read.
    const retry = t.collisionRetry
    const original = retry ? { ...t, branchRetry: undefined } : t
    const next = taskBranch(base, q, { ...t, branchRetry: 1 })
    const repairs = t.workerRepairs
    if (next === x.branch || (repairs && (repairs.key !== attemptKey(q, t) || !Number.isInteger(repairs.count) ||
        repairs.count < 0 || repairs.count > (retry ? 3 : 2) || repairs.pickup || repairs.scoutQueuedAt))) return
    if (retry ? retry.original !== x || t.branchRetry !== 1 || !repairs || repairs.count !== retry.count ||
        (t.workerStart && (t.workerStart.phase !== "submit" || t.workerStart.key !== repairs.key ||
          t.workerStart.branch !== next || t.workerStart.title !== x.title || t.workerStart.token === x.token))
      : t.workerStart !== x || t.branchRetry) return
    const at = parseInt(x.token.slice(0, 12), 16), receipt = lookupReceipt(x)
    const valid = () => {
      const host = get("server", s.id), project = get("project", p.id)
      return current() && x.phase === "lookup" && x.lookupReceipt === receipt && lookupReceipt(x) === receipt &&
        fresh(q) === q && taskForQuest(q.id, t.id) === t &&
        !!host && !!project && !project.archived && allowed(project, host) && host.on && host.load?.online &&
        readableWorker(host, project) && !host.rented?.drain && (!host.agent || (host.agent.connected && !host.agent.revoked &&
          host.agent.joined <= at)) && originOf(host, project) === x.origin && !stepIsHeld(q, "task", t.n)
    }
    if (!s.on || !s.load?.online || !readableWorker(s, p) || s.rented?.drain ||
        q.project !== p.id || q.state !== "working" || q.resuming || !Array.isArray(q.threads) ||
        t.quest !== q.id || t.state !== "waiting" || t.tries !== 0 || t.run || t.check || t.parked || t.commit ||
        t.providerRecovery || t.sleepCopy || t.retainedRental || t.retryRun || t.retryProof || t.retryMerge ||
        t.proved || t.proofTarget || t.proofs?.length || t.merge ||
        x.phase !== "lookup" || x.server !== s.id || x.origin !== originOf(s, p) ||
        !/^[a-f0-9]{24}$/.test(x.token) || !Number.isSafeInteger(q.at) || !Number.isSafeInteger(before) || before <= 0 || at < q.at ||
        at > Date.now() || at < (q.wished ?? q.at) || x.key !== attemptKey(q, original) || x.had !== wordsTotal(q) || !text(x.model) ||
        x.title !== titles.party(q, t) || x.base !== "origin/" + base ||
        x.branch !== taskBranch(base, q, original) || !valid()) return
    const rows = await listThreads(s, p, 15_000, true)
    if (!valid() || !rows?.length || rows.length > 10000 || new Set(rows.map(r => r.threadId)).size !== rows.length) return
    const matches = rows.filter(r => r.title === x.title)
    const row = matches[0]
    if (matches.length !== 1 || !row || !text(row.projectId) ||
        rows.some(r => !text(r.threadId) || !text(r.title) || !text(r.status) || r.projectId !== row.projectId ||
          typeof r.settled !== "boolean" || ("branch" in r && r.branch !== null && (!text(r.branch) ||
            (r !== row && (r.branch === x.branch || r.branch === x.branch + "-parked" || r.branch === next || r.branch === next + "-parked"))))) ||
        claimed(p, t, x, next, row.threadId)) return
    const d = await writerDetails(s, row.threadId)
    if (!valid() || !d || !historical(row, d, x, before) || !text(d.thread.worktreePath) || claimed(p, t, x, next, row.threadId)) return
    const result = await run(s, probe, { ID: p.id, URL: p.url, RELAY: relayUrl(s, p.id, p.url),
      NEXT: next, TARGET: x.branch, TITLE: x.title, THREAD: row.threadId, PARK: parkedRef({ thread: row.threadId }),
      PROJECT: row.projectId, MEMBERS: digest(rows.map(r => [r.threadId, r.title] as const).sort(([a], [b]) => a < b ? -1 : 1)),
      WORK: d.thread.worktreePath, CREATED: row.createdAt!, SETTLED: row.settledAt!, UPDATED: row.updatedAt,
      LAST: d.thread.latestRunId!, COUNT: String(d.thread.runCount) }, "", 20_000)
    if (!valid() || !result.ok || result.lost || !/^@history [a-f0-9]{64}$/.test(result.out.trim()) ||
        claimed(p, t, x, next, row.threadId)) return
    return digest([x.lookupReceipt, before, row, d.thread, d.messages, result.out.trim()])
  } catch { return undefined }
}
