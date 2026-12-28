"""Read-only worker evidence. Only fixed gate names and a digest leave this process."""
import hashlib, json, os, re, sqlite3, subprocess, sys
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

# Invalid rows may contain private identifiers in exception messages. The
# last fixed gate and a nonzero exit are the entire failure protocol.
sys.excepthook = lambda *_: None
env = os.environ
home, root = Path(sys.argv[1]), Path.cwd()
thread, title, target = env["THREAD"], env["TITLE"], env["TARGET"]
prefix = target.rsplit("-", 1)[0] + "-"
before = int(env["BEFORE"])
work = Path(env["WORK"])
repair = bool(env["SOURCE_PARK"])
gitdir = root / ".git"


def gate(name):
    print("@gate", name, flush=True)


def require(ok):
    if not ok:
        sys.exit(1)


def digest(data):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def identity(path):
    st = path.stat()
    return st.st_dev, st.st_ino


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return
    sys.exit(1)


def entries(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return []
    require(path.resolve(strict=True) == path)
    return list(path.iterdir())


def git(*args):
    r = subprocess.run(["git", "-c", "core.fsmonitor=false", *args], capture_output=True, check=True)
    require(not r.stderr)
    return r.stdout.decode()


def related(value):
    return value is not None and (prefix in value or prefix.replace("/", "-") in value)


def stamp(value):
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z", value))
    return datetime.fromisoformat(value[:-1] + "+00:00")


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def record(raw):
    value = json.loads(raw, object_pairs_hook=unique, parse_constant=lambda _: require(False))
    require(isinstance(value, dict))
    return value


def identifier(value):
    require(isinstance(value, str) and value.strip())
    return value


def idle(data):
    for name in ("pendingBackgroundTasks", "queuedMessages", "pendingMessages", "pendingRequests",
                 "pendingQuestionRequestIds", "pendingApprovalRequestIds"):
        require(data.get(name, []) == [])
    for name in ("pendingRequestCount", "pendingApprovalCount", "queuedMessageCount", "pendingMessageCount"):
        require(type(data.get(name, 0)) is int and data.get(name, 0) == 0)
    for name in ("waitingForInput", "blockedOnThreadWait", "resumable", "canResume", "pinned", "snoozed"):
        require(data.get(name, False) is False)
    require(data.get("activeRunId") is None)


gate("origin")
require(git("status", "--porcelain", "--untracked-files=normal") == "")
require(git("rev-parse", "--is-shallow-repository") == "false\n")
absent(gitdir / "info/grafts")
size = {"sha1": 40, "sha256": 64}[git("rev-parse", "--show-object-format").strip()]
oid = "[0-9a-f]{%d}" % size
original = "refs/heads/" + target
main = env["MAIN"]


def refs(remote):
    data = git("ls-remote", "--refs", "origin") if remote else git("for-each-ref", "--format=%(objectname)%09%(refname)%09%(symref)")
    result = {}
    require(not data or data.endswith("\n"))
    for line in data.splitlines():
        sha, name, *sym = line.split("\t")
        require(len(sym) == (0 if remote else 1))
        require(re.fullmatch(oid, sha) and sha != "0" * size and name.startswith("refs/") and name not in result)
        require(not name.startswith("refs/replace/") and not any(related(s) for s in sym))
        require(name not in (env["PARK"], env["SOURCE_PARK"]))
        if related(name):
            require(not remote and repair and name == original and sym == [""])
        result[name] = sha
    return result


gate("refs")
local, remote = refs(False), refs(True)
if repair:
    for branch, expected in ((env["BASE"], env["QUEST"]), (env["OLD"], env["SOURCE"])):
        require(remote["refs/heads/" + branch] == local["refs/remotes/origin/" + branch] == expected)
        parked = branch + "-parked"
        require(not any(name.endswith("/" + parked) for name in (*remote, *local)))
    git("merge-base", "--is-ancestor", env["SOURCE"], env["QUEST"])
history = None
log = gitdir / "logs" / original
if original in local:
    gate("history")
    tip = local[original]
    live = remote["refs/heads/" + main]
    require(live == local["refs/heads/" + main] == local["refs/remotes/origin/" + main])
    require(log.resolve(strict=True) == log and log.is_file())
    raw = log.read_bytes()
    require(raw.endswith(b"\n") and b"\0" not in raw)
    last, when = "0" * size, 0
    for i, line in enumerate(raw.decode().split("\n")[:-1]):
        old, new, ts, message = re.fullmatch(
            f"({oid}) ({oid}) [^<>]+ <[^<>]*> ([0-9]+) [+-][0-9]{{4}}\t(.+)", line).groups()
        require(old == last and new != old and new != "0" * size and 0 < int(ts) < before // 1000 and int(ts) >= when)
        require(git("cat-file", "-t", new) == "commit\n")
        require(0 < int(git("show", "-s", "--format=%ct", new)) < before // 1000)
        if i == 0:
            require(re.fullmatch(r"branch: Created from \S+", message))
        else:
            git("merge-base", "--is-ancestor", old, new)
        last, when = new, int(ts)
    require(last == tip)
    git("merge-base", "--is-ancestor", tip, live)
    history = [live, tip, hashlib.sha256(raw).hexdigest()]
else:
    absent(log)

gate("checkouts")
require(work.is_absolute() and str(work) == env["WORK"])
absent(work)
folders = {home / "worktrees" / key for key in (env["ID"], env["PROJECT"])}
require(work.parent in folders and re.fullmatch(re.escape(target.replace("/", "-")) + r"-[a-f0-9]{16}", work.name))
trees = {}
for worktree in git("worktree", "list", "--porcelain", "-z").split("\0\0"):
    if not worktree:
        continue
    first, *fields = worktree.split("\0")
    require(first.startswith("worktree ") and not related(first))
    path = Path(first[9:])
    branch, = [v[7:] for v in fields if v.startswith("branch ")]
    require(path.is_absolute() and path not in trees and not related(branch))
    trees[path] = (branch, any(v.startswith("prunable") for v in fields))
require(root in trees)
dirs = {root}
for folder in folders:
    for item in entries(folder):
        require(item.is_dir() and item.resolve(strict=True) == item and not related(item.name))
        dirs.add(item)
require(dirs == set(trees))
seen = {root}
for meta in entries(gitdir / "worktrees"):
    require(meta.resolve(strict=True) == meta and not related(meta.name))
    pointer, head = meta / "gitdir", meta / "HEAD"
    require(not pointer.is_symlink() and not head.is_symlink())
    link = Path(pointer.read_text().rstrip("\n"))
    path = link.parent
    require(link.name == ".git" and path in dirs and path not in seen)
    seen.add(path)
    branch, prunable = trees[path]
    require(head.read_text().strip() == "ref: " + branch and branch in local)
    if prunable:
        absent(link)
    else:
        require(not link.is_symlink() and link.read_text().strip() == "gitdir: " + str(meta))
require(seen == dirs)

gate("projection")
file = home / "userdata/statev2.sqlite"
store = identity(file)
db = sqlite3.connect(file.absolute().as_uri() + "?mode=ro", uri=True, timeout=1)
db.execute("PRAGMA query_only=ON")
db.execute("BEGIN")
P = "orchestration_v2_projection_"


def rows(sql, *args):
    return db.execute(sql, args).fetchall()


(project,), = rows("""SELECT project_id FROM projection_projects WHERE workspace_root=?
    AND COALESCE(deleted_at,'')='' AND COALESCE(archived_at,'')=''""", str(root))
require(project == env["PROJECT"])
for tid, name, branch, path in rows("SELECT thread_id,title,branch,worktree_path FROM orchestration_v2_thread_launch_workflows"):
    require(tid != thread and name != title and not related(branch) and not related(path) and path != str(work))
members, match, omitted = [], None, []
for owner, tid, name, deleted, archived, payload in rows("SELECT project_id,thread_id,title,deleted_at,archived_at,payload_json FROM " + P + "threads"):
    data = record(payload)
    require(data["id"] == tid and data["projectId"] == owner and data["title"] == name)
    branch, path = data["branch"], data["worktreePath"]
    require(isinstance(tid, str) and tid and isinstance(name, str) and name.strip())
    require(branch is None or (isinstance(branch, str) and branch.strip()))
    require(path is None or (isinstance(path, str) and Path(path).is_absolute()))
    require(data["lineage"]["parentThreadId"] != thread)
    if tid == thread:
        require(owner == project and not deleted and not archived and match is None and name == title and branch == target)
        match = data
    else:
        require(name != title and not related(branch) and not related(path) and path != str(work))
    if owner != project or deleted:
        continue
    members.append([tid, name])
    if tid.startswith("thread:subagent:") and data.get("creationSource") == "provider" and data.get("createdBy") == "agent" and \
            data["lineage"]["relationshipToParent"] == "subagent" and data["lineage"]["parentThreadId"] and \
            not rows("SELECT 1 FROM " + P + "runs WHERE thread_id=?", tid):
        omitted.append(data)
require(match and len(members) <= 10000 and len({tid for tid, _ in members}) == len(members))
gate("membership")
if digest(sorted(members)) != env["MEMBERS"]:
    # The CLI hides provider-created, zero-run children. Account for the entire
    # difference, including direct shows, never accept an arbitrary subset.
    hidden = {d["id"] for d in omitted}
    require(hidden and digest(sorted(m for m in members if m[0] not in hidden)) == env["MEMBERS"])
    for d in omitted:
        tid = d["id"]
        require(not d["archivedAt"] and not d["deletedAt"] and stamp(d["createdAt"]) <= stamp(d["settledAt"]) <= stamp(d["updatedAt"]))
        require(stamp(d["updatedAt"]).timestamp() * 1000 < before)
        for table in ("runtime_requests", "provider_threads", "run_attempts"):
            require(not rows("SELECT 1 FROM " + P + table + " WHERE thread_id=?", tid))
        show = json.loads(subprocess.check_output([sys.argv[2], "thread", "show", tid, "--messages", "1", "--json"]))
        th = show["thread"]
        idle(th)
        require(th["status"] == "idle" and th["archived"] is False and th.get("latestRunId") is None)
        require(th["parentThreadId"] == d["lineage"]["parentThreadId"])
        require(show["error"] is None and th["threadId"] == tid and th["projectId"] == project and th["settled"] is True
                and th["activeRunId"] is None and th["pendingRequestCount"] == th["runCount"] == 0
                and all(th[k] == d[k] for k in ("title", "branch", "createdAt", "updatedAt", "settledAt", "worktreePath")))
        require(rows("SELECT streaming,run_id FROM " + P + "messages WHERE thread_id=?", tid) == [(0, None)] * 2)
        require(rows("SELECT count(*) FROM " + P + "turn_items WHERE thread_id=?", tid) == [(th["itemCount"],)])
else:
    omitted = []
gate("thread")
idle(match)
require(match["lineage"]["parentThreadId"] is None and not match.get("parentThreadId"))
require(all(match[k] is None for k in ("pinnedAt", "snoozedAt", "archivedAt", "deletedAt")))
require(match["worktreePath"] == str(work) and match["settledAt"] == env["SETTLED"] and
        match["updatedAt"] == env["UPDATED"] and match["createdAt"] == env["CREATED"])
runs = rows("SELECT ordinal,run_id,status,requested_at,completed_at FROM " + P + "runs WHERE thread_id=? ORDER BY ordinal", thread)
require(len(runs) == int(env["COUNT"]) and runs[-1][1] == env["LAST"])
attempts = rows("SELECT run_id,attempt_ordinal,status FROM " + P + "run_attempts WHERE thread_id=?", thread)
end = stamp(env["CREATED"])
intervals = {}
for i, (ordinal, rid, status, start, finish) in enumerate(runs, 1):
    require(ordinal == i and rid == "run:thread:" + quote(thread, safe="") + ":ordinal:" + str(i))
    require(status == "completed" and end <= stamp(start) <= stamp(finish) <= stamp(env["SETTLED"]))
    end = stamp(finish)
    intervals[rid] = stamp(start), end
    group = sorted((n, state) for key, n, state in attempts if key == rid)
    require(group and group == [(n+1, "completed") for n in range(len(group))])
require(all(key in intervals for key, _, _ in attempts))
gate("messages")
items = rows("SELECT run_id,ordinal,status FROM " + P + "turn_items WHERE thread_id=? ORDER BY ordinal", thread)
require(len(items) == int(env["ITEMS"]) and len({ordinal for _, ordinal, _ in items}) == len(items))
require(all(rid in intervals and state in ("completed", "idle", "failed", "cancelled", "interrupted") for rid, _, state in items))
require(not rows("SELECT 1 FROM projection_thread_messages WHERE thread_id=?", thread))
messages = []
for rid, role, streaming, made, changed, payload in rows("SELECT run_id,role,streaming,created_at,updated_at,payload_json FROM " + P + "messages WHERE thread_id=? ORDER BY created_at,rowid", thread):
    msg = record(payload)
    require(role in ("assistant", "user") and isinstance(msg["text"], str))
    require(streaming == 0 and msg["streaming"] is False and msg["threadId"] == thread and msg["runId"] == rid and msg["role"] == role)
    require(msg["createdAt"] == made and msg["updatedAt"] == changed and stamp(env["CREATED"]) <= stamp(made) <= stamp(changed) <= intervals[rid][1])
    messages.append([rid, role, msg["text"], made, changed])
require(match.get("messageCount", len(messages)) == len(messages))
require(digest([m[:3] for m in messages]) == env["MESSAGES"] and messages[-1][:2] == [env["LAST"], "assistant"])
gate("pending")
for table in (P + "runtime_requests", "workflow_steps", "pending_settle_scripts"):
    require(not rows("SELECT 1 FROM " + table + " WHERE thread_id=?", thread))
effects = rows("SELECT status FROM orchestration_v2_effect_outbox WHERE thread_id=?", thread)
require(all(state == "succeeded" for state, in effects))
# Check currency inside this snapshot. Unrelated events may advance the global
# sequence between reads, so only worker-specific rows enter the fingerprint.
def watermark(name):
    (version, sequence), = rows("SELECT schema_version,last_sequence FROM " + P + "metadata WHERE projection_name=?", name)
    require(version == 2 and type(sequence) is int and sequence >= 0)
    return sequence


latest = watermark("thread-projections")
pruned = watermark("event-log-pruned-through")
(high,), = rows("SELECT max(sequence) FROM orchestration_events")
require(latest > 0 and pruned <= latest and (high == latest or (high is None and pruned == latest)))
require(match["pullRequests"] == [] and all(match.get(k) is None for k in
        ("linkedPullRequest", "branchPullRequest", "goal", "activeGoal", "continuation", "pendingContinuation")))
(active, instance), = rows("SELECT active_provider_thread_id,provider_instance_id FROM " + P + "threads WHERE thread_id=?", thread)
require(identifier(active) == match["activeProviderThreadId"] and identifier(instance) == match["providerInstanceId"])

# Match both sides of each binding. A row indexed under another thread must
# not disappear if its payload or provider reference belongs to this worker.
providers = rows("""SELECT provider_thread_id,thread_id,provider_instance_id,driver,provider_session_id,
    owner_node_id,status,updated_at,first_run_ordinal,last_run_ordinal,payload_json FROM """ + P + """provider_threads
    WHERE thread_id=? OR json_extract(payload_json,'$.appThreadId')=? ORDER BY provider_thread_id""", thread, thread)
bindings, sessions, spans = {}, {}, {}
for pid, tid, iid, driver, sid, owner, status, updated, first, last, payload in providers:
    provider = record(payload)
    require(tid == provider["appThreadId"] == thread and identifier(pid) == provider["id"] and pid not in bindings)
    require(identifier(iid) == provider["providerInstanceId"] and identifier(driver) == provider["driver"])
    require(identifier(sid) == provider["providerSessionId"] and sid not in sessions)
    require(owner is None and provider["ownerNodeId"] is None and status == provider["status"] == "idle")
    require(provider["updatedAt"] == updated and stamp(env["CREATED"]) <= stamp(updated) <= stamp(env["UPDATED"]))
    # T3 decodes an absent optional roster as []. No other sentinel is valid.
    if "pendingBackgroundTasks" in provider:
        require(provider["pendingBackgroundTasks"] == [])
    idle(provider)
    require(type(first) is int and type(last) is int and 1 <= first <= last <= len(runs))
    require(first == provider["firstRunOrdinal"] and last == provider["lastRunOrdinal"])
    spans[pid] = first, last
    bindings[pid] = iid
    sessions[sid] = (driver, iid)
require(bindings[active] == instance)

# provider_sessions is keyed by session, not by worker. T3 can share one
# ready Codex session across thousands of threads. Attach/detach events
# maintain the separate binding table. No binding may remain for this worker.
require(not rows("SELECT 1 FROM " + P + "provider_session_bindings WHERE thread_id=?", thread))
evidence = []
for sid, expected in sorted(sessions.items()):
    (driver, iid, status, raw), = rows("SELECT driver,provider_instance_id,status,payload_json FROM " +
                                     P + "provider_sessions WHERE provider_session_id=?", sid)
    session = record(raw)
    require(session["id"] == sid and (driver, iid) == expected == (session["driver"], session["providerInstanceId"]))
    require(status == session["status"] and status in ("ready", "stopped"))
    shared = session["capabilities"]["sessions"]["supportsMultipleProviderThreadsPerSession"]
    require(shared is True or (shared is False and status == "stopped" and not rows(
        "SELECT 1 FROM " + P + "provider_session_bindings WHERE provider_session_id=?", sid)))
    idle(session)
    evidence.append([sid, driver, iid, status, raw])


def associated(table):
    # Use T3's thread/run indexes and partial active-work indexes. Scanning
    # every historical tool output by provider ID alone can time out on Husk.
    params = [thread]
    sql = "SELECT * FROM " + P + table + " WHERE thread_id=?"
    if table in ("turn_items", "run_attempts"):
        sql += " OR run_id IN (" + ",".join("?" for _ in intervals) + ")"
        params.extend(intervals)
    provider_filter = "provider_thread_id IN (" + ",".join("?" for _ in bindings) + ")"
    if table in ("nodes", "run_attempts", "turn_items"):
        states = "('pending','running','waiting')" if table == "turn_items" else "('pending','starting','running','waiting')"
        require(not rows("SELECT 1 FROM " + P + table + " WHERE status IN " + states +
                         " AND " + provider_filter + " AND thread_id IS NOT ?", *bindings, thread))
    else:
        sql += " OR " + provider_filter
        params.extend(bindings)
    cursor = db.execute(sql, params)
    names = [field[0] for field in cursor.description]
    for values in sorted(cursor, key=digest):
        row = dict(zip(names, values))
        require(row["thread_id"] == thread)
        evidence.append(row)
        yield row


for table in ("provider_session_runtime", "projection_thread_sessions"):
    require(not rows("SELECT 1 FROM " + table + " WHERE thread_id=?", thread))
require(not rows("SELECT 1 FROM " + P + "subagents WHERE child_thread_id=?", thread))
require(not list(associated("subagents")))

used = {pid: [] for pid in bindings}
run_providers, attempt_providers, roots = {}, {}, {}
ordinals = {rid: n for n, rid, *_ in runs}
for table in ("runs", "run_attempts"):
    for row in associated(table):
        data = record(row["payload_json"])
        rid, pid = row["run_id"], row["provider_thread_id"]
        require(rid in intervals and bindings[pid] == row["provider_instance_id"] == data["providerInstanceId"])
        require(data["providerThreadId"] == pid and data["status"] == row["status"] == "completed")
        idle(data)
        if table == "runs":
            require(data["id"] == rid and data["threadId"] == thread and data["ordinal"] == row["ordinal"])
            require(data["requestedAt"] == row["requested_at"] and data["completedAt"] == row["completed_at"])
            require(data.get("queuePosition") is None and data.get("restartContinuationOfRunId") is None)
            require(data.get("delegatedCompletion") is None)
            run_providers[rid] = (identifier(data["activeAttemptId"]), pid, identifier(data["rootNodeId"]))
        else:
            require(data["runId"] == rid and data["attemptOrdinal"] == row["attempt_ordinal"])
            aid = identifier(row["attempt_id"])
            require(data["id"] == aid and aid not in attempt_providers)
            attempt_providers[aid] = (rid, pid)
            require(identifier(row["root_node_id"]) == data["rootNodeId"])
            roots[aid] = row["root_node_id"]
            used[pid].append(ordinals[rid])
require(run_providers[env["LAST"]][1] == active)
for rid, (aid, pid, root_id) in run_providers.items():
    require(attempt_providers[aid] == (rid, pid) and roots[aid] == root_id)
for pid, numbers in used.items():
    require(numbers and (min(numbers), max(numbers)) == spans[pid])

terminal = ("completed", "failed", "cancelled", "interrupted")
nodes, turns, node_links, covered = {}, {}, {}, set()
for row in associated("nodes"):
    data = record(row["payload_json"])
    nid, rid = identifier(row["node_id"]), row["run_id"]
    require(nid == data["id"] and nid not in nodes and rid in intervals and rid == data["runId"])
    require(data["threadId"] == thread and data["status"] == row["status"] in terminal)
    # The writer can leave the SQL provider columns null on nodes.
    require(row["provider_thread_id"] in (None, data["providerThreadId"]))
    require(row["provider_turn_id"] in (None, data["providerTurnId"]))
    require((rid, data["providerThreadId"]) in attempt_providers.values())
    nodes[nid] = rid
    node_links[nid] = data["providerThreadId"], data["providerTurnId"]
for row in associated("provider_turns"):
    data = record(row["payload_json"])
    turn, aid = identifier(row["provider_turn_id"]), row["run_attempt_id"]
    require(turn == data["id"] and turn not in turns and aid == data["runAttemptId"])
    require(data["status"] == row["status"] in terminal and row["node_id"] == data["nodeId"])
    require(row["provider_thread_id"] == data["providerThreadId"])
    require(attempt_providers[aid] == (nodes[row["node_id"]], row["provider_thread_id"]))
    turns[turn] = attempt_providers[aid]
    covered.add(aid)
require(covered == set(attempt_providers))
for aid, root_id in roots.items():
    require((nodes[root_id], node_links[root_id][0]) == attempt_providers[aid])
for nid, (pid, turn) in node_links.items():
    require(turn is None or turns[turn] == (nodes[nid], pid))

item_ids = set()
for row in associated("turn_items"):
    data = record(row["payload_json"])
    item = identifier(row["turn_item_id"])
    require(item == data["id"] and item not in item_ids and data["threadId"] == thread)
    item_ids.add(item)
    require(row["status"] == data["status"] in terminal and row["ordinal"] == data["ordinal"])
    require(row["type"] == data["type"] in ("user_message", "assistant_message", "checkpoint", "reasoning",
            "command_execution", "dynamic_tool", "file_change", "file_search", "web_search", "todo_list",
            "compaction", "notification", "error", "system_notice", "proposed_plan"))
    require(row["node_id"] == data["nodeId"] and nodes[row["node_id"]] == row["run_id"] == data["runId"])
    require(row["provider_thread_id"] == data["providerThreadId"] and row["provider_turn_id"] == data["providerTurnId"])
    pair = row["run_id"], row["provider_thread_id"]
    require(pair in attempt_providers.values() and (row["provider_turn_id"] is None or turns[row["provider_turn_id"]] == pair))
    require(node_links[row["node_id"]][0] == row["provider_thread_id"])
    require(data.get("inputIntent") != "queued_turn")
    require(data.get("streaming", False) is False and
            stamp(env["CREATED"]) <= stamp(data["completedAt"]) <= stamp(env["UPDATED"]))
    idle(data)
require(len(item_ids) == len(items))
gate("processes")
proc = Path("/proc")
require((proc / "self/cmdline").is_file())
for process in proc.iterdir():
    if not process.name.isdigit():
        continue
    try:
        if process.stat().st_uid != os.getuid():
            continue
        args = (process / "cmdline").read_bytes().split(b"\0")
    except (FileNotFoundError, ProcessLookupError):
        continue
    for arg in args:
        value = os.fsdecode(arg)
        require(value not in (title, thread) and not value.endswith(("=" + title, "=" + thread)) and not related(value))
require(identity(file) == store)
print("@history", digest([project, str(root), identity(gitdir), store, match, runs, sorted(attempts), items,
                          messages, providers, evidence, effects, history, omitted]))
