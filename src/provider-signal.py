"""Shared by the change feed and the existing thread-show request. Only fixed labels and numbers leave the worker."""
import datetime, json, os, re, sqlite3

PROJECTION = "orchestration_v2_projection_"
BACKOFF, SKEW = 1_800_000, 1_000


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
    # Keep unmatched active runs and attempts in the ambiguity check. A queued
    # follow-up has a newer ordinal but does not own the provider turn.
    current = db.execute(f"""
        SELECT r.run_id, t.provider_turn_id, a.provider_turn_id, r.ordinal,
               (SELECT MAX(ordinal) FROM {p}runs WHERE thread_id=r.thread_id AND status!='queued')
        FROM {p}runs r
        LEFT JOIN {p}run_attempts a ON a.thread_id=r.thread_id AND a.run_id=r.run_id
            AND a.status IN ('running','waiting')
        LEFT JOIN {p}provider_turns t ON t.thread_id=r.thread_id AND t.run_attempt_id=a.attempt_id
            AND t.node_id=a.root_node_id AND t.status IN ('running','waiting')
        WHERE r.thread_id=? AND r.status IN ('running','waiting')
        LIMIT 2""", (thread,)).fetchall()
    if len(current) != 1:
        return None
    run, turn, recorded, ordinal, latest = current[0]
    if ordinal != latest or not turn or (recorded is not None and recorded != turn):
        return None
    # Bound work on a busy feed. Never load tool output, user input or assistant text.
    rows = db.execute(f"""
        SELECT type, status, updated_at, CASE WHEN type='error' THEN payload_json END
        FROM {p}turn_items WHERE thread_id=? AND run_id=? AND provider_turn_id=?
        ORDER BY ordinal DESC LIMIT 32""", (thread, run, turn))
    # Streaming items can be updated after an error with a higher ordinal.
    recent = sorted(rows, key=lambda row: epoch(row[2]), reverse=True)
    waits = []
    safe_int = 9_007_199_254_740_991
    retry_started = None
    for index, (kind, status, updated, payload) in enumerate(recent):
        if status in ("cancelled", "interrupted"):
            continue
        at = epoch(updated)
        if kind in ("command_execution", "dynamic_tool", "file_change", "web_search",
                    "file_search", "assistant_message", "reasoning", "subagent"):
            if status not in ("running", "completed", "streaming"):
                continue
            if not waits or at >= waits[0][0]:
                return dict(kind="progress", at=at, runCount=runs)
            # A counter spanning earlier errors and resumed work cannot prove
            # how many waits occurred since that work. Count distinct rows only.
            if (at >= retry_started if retry_started is not None else
                    any(row[0] == "error" for row in recent[index + 1:])):
                counter = 1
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
        valid_delay = type(delay) is int and 0 < delay <= safe_int
        max_present = "maxAttempts" in retry
        max_attempts = retry.get("maxAttempts")
        max_valid = type(max_attempts) is int and 0 < max_attempts <= safe_int
        reset, deadline = failure.get("resetAt"), retry.get("retryAt")
        due = epoch(deadline) if deadline is not None else None
        until = epoch(reset) if reset is not None else at + delay if valid_delay else due
        if reset is not None and until > at:
            quota = True
        if not quota and not (until and retry):
            break
        unlimited = max_present and max_attempts is None
        consistent = due is None or (due - at >= BACKOFF - SKEW and abs(due - until) <= SKEW)
        long_wait = (unlimited and reset is None and type(attempt) is int and 0 < attempt <= 2**53 - 1
                     and (valid_delay or "retryDelayMs" not in retry)
                     and until and until - at >= BACKOFF - SKEW and consistent)
        if not waits:
            signal = dict(kind="quota" if quota else "unknown", at=at, runCount=runs,
                          reason="HTTP 429" if http else "Provider quota" if quota else "Provider retry")
            if failure_class == "usage_limit":
                signal["failureClass"] = "usage_limit"
            if valid_delay:
                signal["retryDelayMs"] = delay
            if max_present and max_attempts is None:
                signal["maxAttempts"] = None
            elif max_valid:
                signal["maxAttempts"] = max_attempts
            # An explicit quota deadline wins for display, never as evidence
            # of repeated stalls when the delay and timestamp disagree.
            if reset is None and due and due > at and failure_class == "usage_limit":
                until = due
            if until and until > at:
                signal["retryAt"] = until
            if not long_wait:
                return signal
            # T3 overwrites one error item. Its counter includes any earlier
            # samples, so never add the row count to it.
            counter = attempt if valid_delay and delay <= BACKOFF else 1
            if status == "running" and item.get("startedAt"):
                retry_started = epoch(item["startedAt"])
                if retry_started <= 0 or retry_started > at - (BACKOFF - SKEW):
                    counter = 1
        if not long_wait:
            break
        if waits and (at >= waits[-1][0] or attempt >= waits[-1][1] or until >= waits[-1][2]):
            continue
        waits.append((at, attempt, until))
    if waits:
        signal["repeats"] = max(counter, len(waits))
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
