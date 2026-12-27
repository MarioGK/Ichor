"""One read-only worker snapshot. Omission always means ask T3 directly."""
import http.client
import json
import os
import re
import sqlite3
import sys
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

DATA = Path(os.environ.get("T3CODE_HOME") or Path.home() / ".t3").absolute() / "userdata"
P = "orchestration_v2_projection_"
IDENTIFIER = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
ENDED = {"completed", "failed", "cancelled", "interrupted", "rolled_back"}


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z", value):
        raise ValueError()
    return datetime.fromisoformat(value[:-1] + "+00:00")


def runtime():
    with (DATA / "server-runtime.json").open("rb") as f:
        data = json.loads(f.read(16385))
    port, version = data["port"], data["serverVersion"]
    if type(port) is not int or not 0 < port <= 65535 or not isinstance(version, str) or not version.strip():
        raise ValueError()
    return port, version, timestamp(data["startedAt"])


def one(db, sql, args=()):
    rows = db.execute(sql, args).fetchmany(2)
    if len(rows) != 1:
        raise ValueError()
    return rows[0]


def activity(db, project, thread, started, now):
    owner, provider, updated, archived, deleted, forks = one(db, f"""
        SELECT project_id, active_provider_thread_id, updated_at, archived_at, deleted_at, fork_run_ids_json
        FROM {P}threads WHERE thread_id=?""", (thread,))
    if owner != project or not provider or archived or deleted or forks not in (None, "[]"):
        return
    at = timestamp(updated)
    if at < started or not 0 <= (now - at).total_seconds() <= 60:
        return

    # A single running head is a safe subset of hear.py LIVE. Queued,
    # waiting and overlapping turns need the full T3 interpretation.
    runs = db.execute(f"""
        SELECT ordinal, run_id, status, provider_thread_id, requested_at, completed_at
        FROM {P}runs WHERE thread_id=? ORDER BY ordinal LIMIT 1025""", (thread,)).fetchall()
    if not runs or len(runs) > 1024 or len({r[1] for r in runs}) != len(runs):
        return
    for index, (ordinal, key, status, _, _, _) in enumerate(runs, 1):
        if type(ordinal) is not int or ordinal != index or not key or (index < len(runs) and status not in ENDED):
            return
    count, run, state, active, requested, completed = runs[-1]
    if state != "running" or completed is not None or active != provider or timestamp(requested) > at:
        return
    if db.execute(f"""SELECT 1 FROM {P}runtime_requests WHERE thread_id=?
            AND (status IS NULL OR status NOT IN ('resolved','cancelled')) LIMIT 1""", (thread,)).fetchone():
        return
    if one(db, f"""SELECT thread_id, status, last_run_ordinal FROM {P}provider_threads
            WHERE provider_thread_id=?""", (provider,)) != (thread, "active", count):
        return
    attempts = db.execute(f"""SELECT thread_id, provider_thread_id, attempt_ordinal, status
            FROM {P}run_attempts WHERE run_id=? ORDER BY attempt_ordinal LIMIT 65""", (run,)).fetchall()
    if not attempts or len(attempts) > 64:
        return
    for index, (source, _, ordinal, status) in enumerate(attempts, 1):
        if source != thread or ordinal != index:
            return
        if index < len(attempts) and status not in ENDED | {"superseded"}:
            return
    if attempts[-1] != (thread, provider, len(attempts), "running"):
        return

    items = db.execute(f"""SELECT ordinal, run_id, type, status, updated_at FROM {P}turn_items
            WHERE thread_id=? ORDER BY ordinal DESC LIMIT 2""", (thread,)).fetchall()
    if not items or (len(items) == 2 and items[0][0] == items[1][0]):
        return
    ordinal, source, kind, status, changed = items[0]
    if type(ordinal) is not int or source != run or status not in ("running", "completed", "streaming"):
        return
    if kind not in ("user_message", "assistant_message", "reasoning", "command_execution",
                    "dynamic_tool", "file_change", "file_search", "web_search", "subagent"):
        return
    event = timestamp(changed)
    if max(started, timestamp(requested)) <= event <= at and (now - event).total_seconds() <= 60:
        return dict(thread=thread, state="busy", runs=count, updatedAt=updated)


def snapshot():
    raw = sys.stdin.buffer.read(32769)
    if len(raw) > 32768:
        return []
    request = json.loads(raw)
    if set(request) != {"project", "threads"}:
        return []
    project, threads = request["project"], request["threads"]
    if not IDENTIFIER.fullmatch(project) or not isinstance(threads, list) or not 1 <= len(threads) <= 128:
        return []
    if not all(IDENTIFIER.fullmatch(t) for t in threads):
        return []
    checkout = Path.home() / "ichor" / "projects" / project
    if not checkout.is_dir() or checkout.resolve() != checkout:
        return []
    before = runtime()
    with closing(http.client.HTTPConnection("127.0.0.1", before[0], timeout=0.4)) as conn:
        conn.request("HEAD", "/")
        if not 200 <= conn.getresponse().status < 400:
            return []

    rows = []
    uri = (DATA / "statev2.sqlite").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=0.1, isolation_level=None)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        if one(db, f"SELECT schema_version FROM {P}metadata WHERE projection_name='thread-projections'") != (2,):
            return []
        owner, = one(db, """SELECT project_id FROM projection_projects WHERE workspace_root=? COLLATE BINARY
            AND (deleted_at IS NULL OR deleted_at='') AND (archived_at IS NULL OR archived_at='')""",
            (str(checkout),))
        if not isinstance(owner, str) or not owner.strip():
            return []
        if one(db, "SELECT workspace_root FROM projection_projects WHERE project_id=?", (owner,)) != (str(checkout),):
            return []
        now = datetime.now(timezone.utc)
        for thread in dict.fromkeys(threads):
            try:
                row = activity(db, owner, thread, before[2], now)
                if row:
                    rows.append(row)
            except (ValueError, TypeError, OverflowError):
                continue
    return rows if before == runtime() else []


start = time.monotonic_ns()
try:
    result = snapshot()
except Exception:
    # Never leak database paths, payloads or request data through diagnostics.
    result = []
print(json.dumps(dict(elapsedMs=(time.monotonic_ns() - start) / 1e6, rows=result), separators=(",", ":")))
