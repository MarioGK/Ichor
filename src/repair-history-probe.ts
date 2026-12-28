// Executed inside turnSnapshot's read transaction. Thread show enriches its
// result with counters that are absent in the stored T3 thread payload.
export const repairHistoryProbe = `
from urllib.parse import quote
def require(condition):
    if not condition: sys.exit(1)
def verify_idle(item):
    for key in ("pendingBackgroundTasks", "pendingRequests", "pendingQuestionRequestIds",
                "pendingApprovalRequestIds", "pendingMessages", "queuedMessages"):
        require(item.get(key) in (None, []))
    for key in ("pendingRequestCount", "pendingApprovalCount", "pendingMessageCount",
                "queuedMessageCount", "waitingForInput", "blockedOnThreadWait"):
        require(item.get(key) in (None, 0))

def message_digest(text):
    return hashlib.sha256(json.dumps(text, ensure_ascii=False).encode()).hexdigest()

def ordered_history(record):
    require(type(record["version"]) is int and record["version"] == 1)
    require(hashlib.sha256(row["worktreePath"].encode()).hexdigest() == record["checkout"])
    turns = record["turns"]
    count = len(history)
    require(count >= 3 and len(turns) == count and history[-1][1] == os.environ["RUN_ID"])
    require(row["id"] == thread and row.get("threadId", thread) == thread and
            row.get("status", "completed") == "completed" and row.get("runCount", count) == count and
            row.get("latestRunId", history[-1][1]) == history[-1][1])
    require(db.execute("SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id=?",
                       (thread,)).fetchall() == [(row["projectId"],)])
    verify_idle(row)
    (status, provider), = db.execute("""SELECT status, payload_json FROM orchestration_v2_projection_provider_threads
        WHERE thread_id=?""", (thread,)).fetchall()
    provider = json.loads(provider)
    require(status == provider["status"] == "idle" and provider["appThreadId"] == thread)
    verify_idle(provider)
    require(provider["pendingBackgroundTasks"] == [])
    require(not db.execute("""SELECT 1 FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id=? AND (status IS NULL OR status NOT IN ('resolved','cancelled')) LIMIT 1""", (thread,)).fetchone())

    records = db.execute("""SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE thread_id=? ORDER BY ordinal""", (thread,)).fetchall()
    messages = db.execute("""SELECT message_id, run_id, role, streaming, created_at, updated_at, payload_json
        FROM orchestration_v2_projection_messages WHERE thread_id=?""", (thread,)).fetchall()
    require(row.get("messageCount", len(messages)) == len(messages))
    by_run = {}
    ids = set()
    for mid, rid, role, streaming, created, updated, raw in messages:
        m = json.loads(raw)
        require(isinstance(mid, str) and mid and mid not in ids and m["id"] == mid)
        ids.add(mid)
        require(m["threadId"] == thread and m["runId"] == rid and m["role"] == role and
                streaming == 0 and m["streaming"] is False and m["createdAt"] == created and
                m["updatedAt"] == updated and isinstance(m["text"], str) and m["text"])
        require(role in ("user", "assistant") and role not in by_run.setdefault(rid, {}))
        by_run[rid][role] = (created, updated, m["text"], mid)
    require(len(by_run) == count)
    author, author_end, start, end = (int(os.environ[k]) for k in ("AUTHOR","AUTHOR_END","START","END"))
    require(author <= author_end <= start <= end)
    repair, = [t["ordinal"] for t in turns if t["kind"] == "repair"]
    require(1 < repair <= count and turns[0]["kind"] == "launch" and
            turns[0]["started"] == author and turns[-1]["started"] == start)
    evidence = []
    previous = None
    prior_end = 0
    for n, (run, turn) in enumerate(zip(history, turns), 1):
        rid = "run:thread:" + quote(thread, safe="!'()*") + ":ordinal:" + str(n)
        require(type(run[0]) is int and run[:3] == (n, rid, "completed"))
        requested, completed = ms(run[3]), ms(run[4])
        user, reply = by_run[rid]["user"], by_run[rid]["assistant"]
        payload = json.loads(records[n-1][0])
        require(payload["threadId"] == thread and payload["userMessageId"] == user[3] and
                (payload["ordinal"], payload["id"], payload["status"], payload["requestedAt"], payload["completedAt"]) == run)
        require(prior_end <= requested <= ms(user[0]) <= ms(user[1]) <= ms(reply[0]) <= ms(reply[1]) <= completed <= end)
        request, answer = message_digest(user[2]), message_digest(reply[2])
        require(turn["ordinal"] == n and turn.get("runId", rid if n == count else None) == rid and
                turn["request"] == request and turn.get("prior") == previous and
                prior_end <= turn["sent"] <= requested <= turn["acknowledged"] <= turn["started"] <= completed)
        if n < repair:
            require(completed <= author_end)
        else:
            require(author_end <= turn["sent"])
        evidence.append([run, user[:2], user[3], request, reply[:2], reply[3], answer])
        previous, prior_end = answer, completed
    require(previous == record["answer"])
    return [1, evidence]
`
