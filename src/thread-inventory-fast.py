"""Read-only SQLite thread inventory for a project. Any uncertainty emits ok=false for CLI fallback."""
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
ISO_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})")
ENDED = {"completed", "failed", "cancelled", "interrupted", "rolled_back"}
SUBAGENT_ENDED = {"completed", "idle", "failed", "cancelled", "interrupted", "stopped"}
REQUIRED_TABLES = (
    "projection_projects",
    f"{P}threads",
    f"{P}runs",
    f"{P}runtime_requests",
)


class Fallback(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def parse_iso(value):
    if not isinstance(value, str) or not ISO_RE.fullmatch(value):
        raise ValueError("invalid timestamp")
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    # Python 3.10 fromisoformat only accepts up to 6 fractional digits.
    match = re.fullmatch(r"([0-9T:.-]+)\.([0-9]+)([+-][0-9]{2}:[0-9]{2})", normalized)
    if match:
        normalized = f"{match.group(1)}.{match.group(2)[:6].ljust(6, '0')}{match.group(3)}"
    return datetime.fromisoformat(normalized).astimezone(timezone.utc)


def runtime():
    with (DATA / "server-runtime.json").open("rb") as f:
        data = json.loads(f.read(16385))
    port, version = data["port"], data["serverVersion"]
    if type(port) is not int or not 0 < port <= 65535 or not isinstance(version, str) or not version.strip():
        raise Fallback("bad_runtime")
    try:
        started = parse_iso(data["startedAt"])
    except (KeyError, ValueError, TypeError):
        raise Fallback("bad_runtime")
    return port, version, started


def check_server(port):
    try:
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=0.5)) as conn:
            conn.request("HEAD", "/")
            status = conn.getresponse().status
            if not 200 <= status < 400:
                raise Fallback("server_unhealthy")
    except Fallback:
        raise
    except Exception:
        raise Fallback("server_unreachable")


def optional_str(value, reason):
    if value is None:
        return None
    if not isinstance(value, str):
        raise Fallback(reason)
    return value


def inventory():
    raw = sys.stdin.buffer.read(16385)
    if len(raw) > 16384:
        raise Fallback("bad_request")
    try:
        request = json.loads(raw)
    except Exception:
        raise Fallback("bad_request")
    if not isinstance(request, dict) or set(request) != {"project"}:
        raise Fallback("bad_request")
    project = request["project"]
    if not isinstance(project, str) or not IDENTIFIER.fullmatch(project) or ".." in project:
        raise Fallback("bad_project")

    base = Path.home() / "ichor" / "projects"
    checkout = base / project
    if checkout.is_symlink() or not checkout.is_dir() or checkout.resolve() != (base.resolve() / project) or not (checkout / ".git").exists():
        raise Fallback("missing_project")

    try:
        before = runtime()
    except Fallback:
        raise
    except Exception:
        raise Fallback("missing_runtime")
    check_server(before[0])

    db_path = DATA / "statev2.sqlite"
    if not db_path.is_file():
        raise Fallback("missing_db")

    uri = db_path.as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=2.0, isolation_level=None)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA busy_timeout=2000")
        db.execute("BEGIN")
        try:
            tables = {
                row[0]
                for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            for name in REQUIRED_TABLES:
                if name not in tables:
                    raise Fallback("missing_table")

            if f"{P}metadata" in tables:
                meta = db.execute(
                    f"SELECT schema_version FROM {P}metadata WHERE projection_name='thread-projections'"
                ).fetchmany(2)
                if meta != [(2,)]:
                    raise Fallback("schema_version")

            projects = db.execute(
                """SELECT project_id FROM projection_projects
                   WHERE workspace_root=? COLLATE BINARY
                     AND (deleted_at IS NULL OR deleted_at='')
                     AND (archived_at IS NULL OR archived_at='')""",
                (str(checkout),),
            ).fetchmany(2)
            if len(projects) == 0:
                raise Fallback("project_not_found")
            if len(projects) > 1:
                raise Fallback("ambiguous_project")
            owner = projects[0][0]
            if not isinstance(owner, str) or not owner.strip():
                raise Fallback("bad_project_row")

            check_root = db.execute(
                "SELECT workspace_root FROM projection_projects WHERE project_id=?",
                (owner,),
            ).fetchmany(2)
            if check_root != [(str(checkout),)]:
                raise Fallback("ambiguous_project")

            if "projection_threads" in tables:
                legacy = db.execute(
                    f"""SELECT 1 FROM projection_threads v1
                        WHERE v1.project_id=?
                          AND (v1.deleted_at IS NULL OR v1.deleted_at='')
                          AND NOT EXISTS (
                            SELECT 1 FROM {P}threads v2 WHERE v2.thread_id = v1.thread_id
                          )
                        LIMIT 1""",
                    (owner,),
                ).fetchone()
                if legacy is not None:
                    raise Fallback("legacy_threads")

            thread_rows = db.execute(
                f"""SELECT thread_id, project_id, title, created_at, updated_at, payload_json
                    FROM {P}threads
                    WHERE project_id=?
                      AND (deleted_at IS NULL OR deleted_at='')
                      AND (archived_at IS NULL OR archived_at='')""",
                (owner,),
            ).fetchall()

            run_rows = db.execute(
                f"""SELECT r.thread_id, r.ordinal, r.run_id, r.status, r.completed_at
                    FROM {P}runs r
                    WHERE r.thread_id IN (
                      SELECT thread_id FROM {P}threads
                      WHERE project_id=?
                        AND (deleted_at IS NULL OR deleted_at='')
                        AND (archived_at IS NULL OR archived_at='')
                    )""",
                (owner,),
            ).fetchall()

            req_rows = db.execute(
                f"""SELECT rr.thread_id, COUNT(*)
                    FROM {P}runtime_requests rr
                    WHERE (rr.status IS NULL OR rr.status NOT IN ('resolved', 'cancelled'))
                      AND rr.thread_id IN (
                        SELECT thread_id FROM {P}threads
                        WHERE project_id=?
                          AND (deleted_at IS NULL OR deleted_at='')
                          AND (archived_at IS NULL OR archived_at='')
                      )
                    GROUP BY rr.thread_id""",
                (owner,),
            ).fetchall()

            subagent_rows = []
            if f"{P}subagents" in tables:
                subagent_cols = {
                    row[1]
                    for row in db.execute(f"PRAGMA table_info({P}subagents)").fetchall()
                }
                if not {"thread_id", "status", "completed_at"}.issubset(subagent_cols):
                    raise Fallback("schema_version")
                subagent_rows = db.execute(
                    f"""SELECT s.thread_id, COUNT(*)
                        FROM {P}subagents s
                        WHERE (s.completed_at IS NULL OR s.completed_at = ''
                               OR s.status IS NULL
                               OR s.status NOT IN ('completed', 'idle', 'failed', 'cancelled', 'interrupted', 'stopped'))
                          AND s.thread_id IN (
                            SELECT thread_id FROM {P}threads
                            WHERE project_id=?
                              AND (deleted_at IS NULL OR deleted_at='')
                              AND (archived_at IS NULL OR archived_at='')
                          )
                        GROUP BY s.thread_id""",
                    (owner,),
                ).fetchall()
        finally:
            try:
                db.execute("ROLLBACK")
            except Exception:
                pass

    try:
        after = runtime()
    except Exception:
        raise Fallback("runtime_changed")
    if before != after:
        raise Fallback("runtime_changed")

    run_state = {}
    for thread_id, ordinal, run_id, status, completed_at in run_rows:
        if (
            not isinstance(thread_id, str)
            or type(ordinal) is not int
            or ordinal < 0
            or not isinstance(run_id, str)
            or not run_id
            or not isinstance(status, str)
            or not status
        ):
            raise Fallback("malformed_run")
        entry = run_state.get(thread_id)
        if entry is None:
            entry = {
                "count": 0,
                "ordinals": set(),
                "latest": None,
                "active": None,
            }
            run_state[thread_id] = entry
        if ordinal in entry["ordinals"]:
            raise Fallback("malformed_run")
        entry["ordinals"].add(ordinal)
        entry["count"] += 1
        if entry["latest"] is None or ordinal > entry["latest"][0]:
            entry["latest"] = (ordinal, run_id, status)
        is_active = completed_at is None or completed_at == "" or status not in ENDED
        if is_active and (entry["active"] is None or ordinal > entry["active"][0]):
            entry["active"] = (ordinal, run_id, status)

    pending_by_thread = {}
    for thread_id, count in req_rows:
        if not isinstance(thread_id, str) or type(count) is not int or count < 0:
            raise Fallback("malformed_request")
        pending_by_thread[thread_id] = count

    subagent_by_thread = {}
    for thread_id, count in subagent_rows:
        if not isinstance(thread_id, str) or type(count) is not int or count < 0:
            raise Fallback("malformed_subagent")
        subagent_by_thread[thread_id] = count

    now = datetime.now(timezone.utc)
    seen_threads = set()
    parent_of = {}
    live_subagent_ids = []
    parsed_rows = []
    for thread_id, project_id, title, created_at, updated_at, payload_json in thread_rows:
        if not isinstance(thread_id, str) or not thread_id or thread_id in seen_threads:
            raise Fallback("malformed_thread")
        seen_threads.add(thread_id)
        if not isinstance(project_id, str) or project_id != owner:
            raise Fallback("malformed_thread")
        if not isinstance(payload_json, str):
            raise Fallback("malformed_thread")
        try:
            payload = json.loads(payload_json)
        except Exception:
            raise Fallback("malformed_thread")
        if not isinstance(payload, dict):
            raise Fallback("malformed_thread")

        if payload.get("deletedAt") or payload.get("archivedAt"):
            continue

        lineage = payload.get("lineage")
        if lineage is not None and not isinstance(lineage, dict):
            raise Fallback("malformed_lineage")
        relationship = lineage.get("relationshipToParent") if lineage else None
        parent_thread_id = optional_str(lineage.get("parentThreadId") if lineage else None, "malformed_parent")
        parent_of[thread_id] = parent_thread_id

        settled_at = optional_str(payload.get("settledAt"), "malformed_settled")
        settled_override = payload.get("settledOverride")
        if settled_override == "settled":
            settled = True
        elif settled_override in ("unsettled", "active"):
            settled = False
        elif settled_override is None:
            settled = bool(settled_at)
        else:
            raise Fallback("unknown_settled_override")

        snoozed_until = optional_str(payload.get("snoozedUntil"), "malformed_snooze")
        snoozed = False
        if snoozed_until:
            try:
                snoozed = parse_iso(snoozed_until) > now
            except ValueError:
                raise Fallback("malformed_snooze")

        pinned_at = optional_str(payload.get("pinnedAt"), "malformed_pinned")
        pinned = bool(pinned_at)

        info = run_state.get(thread_id)
        if info is None:
            status = "idle"
            latest_run_id = None
            active_run_id = None
            run_count = 0
        else:
            latest_run_id = info["latest"][1]
            if info["active"] is not None:
                active_run_id = info["active"][1]
                status = info["active"][2]
            else:
                active_run_id = None
                status = info["latest"][2]
            run_count = info["count"]

        pending_count = pending_by_thread.get(thread_id, 0)
        read_only = payload.get("readOnly", False)
        if not isinstance(read_only, bool):
            raise Fallback("malformed_read_only")
        moved = payload.get("movedTo") is not None

        if relationship == "subagent":
            if (
                not settled
                or active_run_id is not None
                or pending_count > 0
                or pinned
                or snoozed
                or read_only
                or moved
                or status not in SUBAGENT_ENDED
            ):
                live_subagent_ids.append(thread_id)
            continue

        raw_title = payload.get("title")
        final_title = raw_title if isinstance(raw_title, str) else title
        if not isinstance(final_title, str):
            raise Fallback("malformed_title")

        final_created = created_at if isinstance(created_at, str) and created_at else payload.get("createdAt")
        final_updated = updated_at if isinstance(updated_at, str) and updated_at else payload.get("updatedAt")
        if not isinstance(final_created, str) or not final_created or not isinstance(final_updated, str) or not final_updated:
            raise Fallback("malformed_timestamp")

        branch = optional_str(payload.get("branch"), "malformed_branch")
        worktree_path = optional_str(payload.get("worktreePath"), "malformed_worktree")

        parsed_rows.append({
            "threadId": thread_id,
            "projectId": project_id,
            "title": final_title,
            "status": status,
            "link": "",
            "createdAt": final_created,
            "updatedAt": final_updated,
            "settled": settled,
            "settledAt": settled_at,
            "snoozed": snoozed,
            "snoozedUntil": snoozed_until,
            "pinned": pinned,
            "readOnly": read_only,
            # Only the presence of the handoff matters for cleanup.
            "movedTo": True if moved else None,
            "parentThreadId": parent_thread_id,
            "activeRunId": active_run_id,
            "latestRunId": latest_run_id,
            "runCount": run_count,
            "waitingForInput": pending_count > 0,
            "pendingRequestCount": pending_count,
            "branch": branch,
            "worktreePath": worktree_path,
        })

    # Keep active/unsettled subagents visible to parent protection checks even though
    # subagent rows stay excluded from top-level thread lists (matching `t3 thread list`).
    active_bg = {}

    def add_bg(target_id, amount):
        seen = set()
        cur = target_id
        while cur and cur not in seen:
            seen.add(cur)
            active_bg[cur] = active_bg.get(cur, 0) + amount
            cur = parent_of.get(cur)

    for thread_id, count in subagent_by_thread.items():
        if count > 0:
            add_bg(thread_id, count)
    for sub_id in live_subagent_ids:
        parent = parent_of.get(sub_id)
        if parent:
            add_bg(parent, 1)

    threads = []
    for item in parsed_rows:
        bg_count = active_bg.get(item["threadId"], 0)
        if bg_count > 0:
            item["pendingBackgroundTasks"] = bg_count
        threads.append(item)

    threads.sort(key=lambda item: item["updatedAt"], reverse=True)
    return threads


start = time.monotonic_ns()
try:
    rows = inventory()
    elapsed = (time.monotonic_ns() - start) / 1e6
    print(json.dumps({"ok": True, "elapsedMs": elapsed, "threads": rows}, separators=(",", ":")))
except Fallback as exc:
    elapsed = (time.monotonic_ns() - start) / 1e6
    print(json.dumps({"ok": False, "reason": exc.reason, "elapsedMs": elapsed}, separators=(",", ":")))
except Exception:
    elapsed = (time.monotonic_ns() - start) / 1e6
    print(json.dumps({"ok": False, "reason": "error", "elapsedMs": elapsed}, separators=(",", ":")))
