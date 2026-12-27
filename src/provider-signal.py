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
          AND r.ordinal=(SELECT MAX(ordinal) FROM {p}runs WHERE thread_id=?)
          AND a.status IN ('running','waiting') AND t.status IN ('running','waiting')
        LIMIT 2""", (thread, thread)).fetchall()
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
    safe_int = 9_007_199_254_740_991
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
            break
        if kind != "error":
            continue
        item = json.loads(payload)
        if not isinstance(item, dict):
            continue
        failure = item.get("failure")
        retry = item.get("retry")
        failure = failure if isinstance(failure, dict) else {}
        retry = retry if isinstance(retry, dict) else {}
        http = str(failure.get("code")) == "429" or bool(re.search(r"\b429\b|too many requests", str(failure.get("message")), re.I))
        failure_class = failure.get("class")
        quota = http or failure_class in ("usage_limit", "rate_limit", "quota_exceeded")
        delay, attempt = retry.get("retryDelayMs"), retry.get("attempt")
        delay_ok = type(delay) is int and 0 < delay <= safe_int
        max_present = "maxAttempts" in retry
        max_attempts = retry.get("maxAttempts")
        max_valid = type(max_attempts) is int and 0 < max_attempts <= safe_int
        deadline = retry.get("retryAt") or failure.get("resetAt")
        until = epoch(deadline) if deadline else at + delay if delay_ok else None
        if failure.get("resetAt") and until and until > at:
            quota = True
        if not quota and not (until and retry):
            break
        unlimited = max_present and max_attempts is None
        long_wait = unlimited and until and until - at >= 1_800_000 and type(attempt) is int and attempt > 0
        if not waits:
            signal = dict(kind="quota" if quota else "unknown", at=at, runCount=runs,
                          reason="HTTP 429" if http else "Provider quota" if quota else "Provider retry")
            if failure_class == "usage_limit":
                signal["failureClass"] = "usage_limit"
            if delay_ok:
                signal["retryDelayMs"] = delay
            if max_present and max_attempts is None:
                signal["maxAttempts"] = None
            elif max_valid:
                signal["maxAttempts"] = max_attempts
            if until and until > at:
                signal["retryAt"] = until
            if not long_wait:
                return signal
        if not long_wait:
            break
        if waits and (at >= waits[-1][0] or attempt >= waits[-1][1] or until >= waits[-1][2]):
            continue
        waits.append((at, attempt, until))
    if waits:
        signal["repeats"] = len(waits)
        if len(waits) > 1:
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
