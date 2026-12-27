"""Shared by the change feed and the existing thread-show request. Only fixed labels and numbers leave the worker."""
import datetime, json, os, re, sqlite3

PROJECTION = "orchestration_v2_projection_"


def epoch(value):
    if isinstance(value, str):
        date = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if date.tzinfo:
            return round(date.timestamp() * 1000)
    if type(value) is int and value > 0:
        return value
    raise ValueError("missing timestamp")


def provider_signal(db, thread, runs):
    try:
        return current_signal(db, thread, runs)
    except (sqlite3.Error, TypeError, ValueError, AttributeError, OverflowError, OSError, RecursionError):
        # Older workers need not have the provider projections.
        return None


def current_signal(db, thread, runs):
    p = PROJECTION
    current = db.execute(f"""
        SELECT r.run_id, t.provider_turn_id FROM {p}runs r
        JOIN {p}run_attempts a ON a.thread_id=r.thread_id AND a.run_id=r.run_id
        JOIN {p}provider_turns t ON t.thread_id=r.thread_id AND t.run_attempt_id=a.attempt_id
            AND t.node_id=a.root_node_id
        WHERE r.thread_id=? AND r.status IN ('running','waiting')
          AND r.ordinal=(SELECT MAX(ordinal) FROM {p}runs WHERE thread_id=r.thread_id AND status!='queued')
          AND 1=(SELECT COUNT(*) FROM {p}runs WHERE thread_id=r.thread_id AND status IN ('running','waiting'))
          AND a.status IN ('running','waiting') AND t.status IN ('running','waiting')
        LIMIT 2""", (thread,)).fetchall()
    if len(current) != 1:
        return None
    run, turn = current[0]
    # Bound work on a busy feed. Never load tool output, user input or assistant text.
    rows = db.execute(f"""
        SELECT type, status, updated_at, CASE WHEN type='error' THEN payload_json END
        FROM {p}turn_items WHERE thread_id=? AND run_id=? AND provider_turn_id=?
        ORDER BY ordinal DESC LIMIT 32""", (thread, run, turn))
    # Streaming items can be updated after an error with a higher ordinal.
    recent = sorted(rows, key=lambda row: epoch(row[2]), reverse=True)
    waits = []
    inplace_started = None
    for kind, status, updated, payload in recent:
        if status in ("cancelled", "interrupted"):
            continue
        at = epoch(updated)
        if kind in ("command_execution", "dynamic_tool", "file_change", "web_search",
                    "file_search", "assistant_message", "reasoning", "subagent"):
            if status not in ("running", "completed", "streaming"):
                continue
            if not waits or at >= waits[0][0]:
                return dict(kind="progress", at=at, runCount=runs)
            if inplace_started is not None and at >= inplace_started:
                inplace_started = None
            break
        if kind != "error":
            continue
        item = json.loads(payload)
        failure, retry = item.get("failure") or {}, item.get("retry") or {}
        http = str(failure.get("code")) == "429" or re.search(r"\b429\b|too many requests", str(failure.get("message")), re.I)
        quota = http or failure.get("class") in ("usage_limit", "rate_limit", "quota_exceeded")
        delay, attempt = retry.get("retryDelayMs"), retry.get("attempt")
        deadline = retry.get("retryAt") or failure.get("resetAt")
        until = epoch(deadline) if deadline else at + delay if type(delay) is int and delay > 0 else None
        if failure.get("resetAt") and until and until > at:
            quota = True
        if not quota and not (until and retry):
            break
        unlimited = "maxAttempts" in retry and retry["maxAttempts"] is None
        # Some usage-limit retries jitter just below 30 minutes. An explicit
        # quota reset is always a deadline, never a reason to treat it as stuck.
        usage = failure.get("class") == "usage_limit"
        minimum = 1_500_000 if usage else 1_800_000
        long_wait = (unlimited and not failure.get("resetAt") and until and until - at >= minimum
                     and type(attempt) is int and attempt > 0)
        if not waits:
            signal = dict(kind="quota" if quota else "unknown", at=at, runCount=runs,
                          reason="HTTP 429" if http else "Provider quota" if quota else "Provider retry")
            if until and until > at:
                signal["retryAt"] = until
            if not long_wait:
                return signal
            # A provider may update one running error instead of inserting a
            # second one. Require elapsed time and no progress since it began.
            if usage and status == "running" and attempt >= 2 and item.get("startedAt"):
                started = epoch(item["startedAt"])
                if 0 < started <= at - minimum:
                    inplace_started = started
        if not long_wait:
            break
        if waits and (at >= waits[-1][0] or attempt >= waits[-1][1] or until >= waits[-1][2]):
            continue
        waits.append((at, attempt, until))
    if waits:
        signal["repeats"] = max(len(waits), 2 if inplace_started is not None else 1)
        if signal["repeats"] > 1:
            signal["kind"] = "stalled"
        return signal


def direct_signal(thread):
    home = os.environ.get("T3CODE_HOME") or os.path.expanduser("~/.t3")
    path = os.path.join(home, "userdata", "statev2.sqlite")
    with sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=0.1) as db:
        db.execute("BEGIN")
        runs = db.execute(f"SELECT COUNT(*) FROM {PROJECTION}runs WHERE thread_id=?", (thread,)).fetchone()[0]
        signal = provider_signal(db, thread, runs)
        if signal:
            print("\nICHOR_PROVIDER=" + json.dumps(signal))
