"""A read-only snapshot of an Ichor-linked T3 thread and its verified local delegations."""
import json
import os
import re
import sqlite3
from pathlib import Path

P = "orchestration_v2_projection_"
MESSAGES = {"user_message": "user", "assistant_message": "assistant", "proposed_plan": "assistant", "todo_list": "assistant"}
TOOLS = {
    "command_execution": ("Command", ("input", "output")),
    "dynamic_tool": ("Tool", ("input", "output")),
    "file_change": ("Edit", ("fileName", "operation", "diffStr", "oldStr", "newStr", "changes")),
    "file_search": ("Find files", ("pattern", "results")),
    "web_search": ("Search the web", ("patterns", "results")),
    "subagent": ("Subagent", ("prompt", "progress", "result")),
}
LIVE = {"pending", "queued", "preparing", "starting", "running", "waiting", "streaming"}
MAX_CHILDREN = 128


def render(value):
    if isinstance(value, str):
        return value
    # MCP text should read as prose, not escaped JSON interspersed with image data.
    if isinstance(value, dict) and isinstance(value.get("content"), list):
        blocks = value["content"]
        if blocks and all(isinstance(block, dict) and "type" in block for block in blocks):
            lines = [block["text"] if block.get("type") == "text" and isinstance(block.get("text"), str)
                     else "[Non-text content omitted]" for block in blocks]
            if value.get("structuredContent") is not None:
                lines.append(render(value["structuredContent"]))
            return "\n".join(lines)
    return json.dumps(value, ensure_ascii=False, indent=2)


def tool_title(kind, data):
    label = TOOLS[kind][0]
    if kind == "dynamic_tool":
        return data.get("toolName") or label
    detail = {
        "file_change": data.get("fileName"),
        "file_search": data.get("pattern"),
        "web_search": data.get("patterns"),
        "subagent": data.get("title") or data.get("prompt"),
    }.get(kind)
    if isinstance(detail, list):
        detail = ", ".join(str(x) for x in detail)
    if isinstance(detail, str) and detail.strip():
        label += " · " + detail.strip().split("\n", 1)[0]
    if kind == "command_execution" and type(data.get("exitCode")) is int:
        label += f" · exit {data['exitCode']}"
    return label


def entry(i, kind, status, at, raw):
    item = dict(i=i, at=at, role=MESSAGES.get(kind, "tool"), status=status, kind=kind)
    if raw is None:
        return dict(item, text="This entry is too large to transfer from T3 Code.")
    data = json.loads(raw)
    if kind in MESSAGES:
        body = data.get("markdown" if kind == "proposed_plan" else "text")
        if kind == "todo_list":
            body = "\n".join(f"[{step['status']}] {step['text']}" for step in data["steps"])
        if data.get("textOmitted"):
            body = "T3 Code omitted this message."
        if not isinstance(body, str):
            raise ValueError()
        return dict(item, text=body)
    if kind == "subagent" and data.get("childThreadId"):
        item["child"] = data["childThreadId"]
    parts = [render(data[k]) for k in TOOLS[kind][1] if data.get(k) is not None]
    if any(data.get(k) for k in ("outputOmitted", "outputExpired", "promptOmitted", "resultOmitted")):
        parts.append("Some details are no longer available in T3 Code.")
    return dict(item, text="\n\n".join(parts), title=tool_title(kind, data))


def items(db, thread, tools, before, limit):
    kinds = list(MESSAGES)
    if tools:
        kinds.extend(TOOLS)
    return db.execute(f"""SELECT ordinal,type,status,updated_at,
        CASE WHEN length(CAST(payload_json AS BLOB)) <= 7500000 THEN payload_json END
        FROM {P}turn_items WHERE thread_id=? AND ordinal<? AND type IN ({','.join('?' for _ in kinds)})
        ORDER BY ordinal DESC LIMIT ?""", (thread, before, *kinds, limit))


# Require both the actual delegation and the child's own lineage. This excludes forks,
# other projects, deleted threads and arbitrary identifiers found in tool text.
EDGES = f"""FROM {P}subagents s JOIN {P}threads c ON s.child_thread_id=c.thread_id
    WHERE c.project_id=? AND COALESCE(c.deleted_at,'')=''
    AND json_extract(c.payload_json,'$.lineage.relationshipToParent')='subagent'
    AND json_extract(c.payload_json,'$.lineage.parentThreadId')=s.thread_id"""


def verify(db, project, root, child):
    current = child
    seen = {root}
    status = None
    while current != root:
        if current in seen or len(seen) > MAX_CHILDREN:
            return None
        seen.add(current)
        row = db.execute(f"""SELECT s.thread_id,s.status {EDGES} AND s.child_thread_id=?
            ORDER BY s.updated_at DESC LIMIT 1""", (project, current)).fetchone()
        if not row:
            return None
        current, state = row
        status = status or state
    return status


def running(db, thread, status):
    # Provider-native children have no runs of their own. Their delegation
    # records carry the state. Completed delegates can retain stale queued runs.
    if status in LIVE:
        return True
    states = ("preparing", "starting", "running", "waiting") if status else ("queued", "preparing", "starting", "running", "waiting")
    return bool(db.execute(f"""SELECT 1 FROM {P}runs WHERE thread_id=?
        AND status IN ({','.join('?' for _ in states)}) LIMIT 1""", (thread, *states)).fetchone())


def delegation_messages(db, project, child):
    # Some providers only report the prompt and response on the parent task.
    # Never read a parent payload until the child and its lineage were verified.
    row = db.execute(f"""SELECT s.status,s.updated_at,
        CASE WHEN length(CAST(s.payload_json AS BLOB))<=7500000 THEN s.payload_json END
        {EDGES} AND s.child_thread_id=? ORDER BY s.updated_at DESC LIMIT 1""", (project, child)).fetchone()
    if not row:
        return []
    status, at, raw = row
    if raw is None:
        return [entry(0, "assistant_message", status, at, None)]
    task = json.loads(raw)
    return [dict(i=i, kind=kind, role=MESSAGES[kind], status=status, at=at, text=task[key])
            for i, (key, kind) in enumerate((("prompt", "user_message"), ("result", "assistant_message")))
            if isinstance(task.get(key), str) and task[key].strip()]


def tree(db, project, root):
    result = {"root": root, "descendants": [], "running": running(db, root, None)}
    seen = {root}
    queue = [root]
    for parent in queue:
        rows = db.execute(f"""SELECT s.child_thread_id,c.title,s.status {EDGES}
            AND s.thread_id=? ORDER BY s.updated_at DESC, s.subagent_id""", (project, parent))
        for child, title, status in rows:
            if child in seen or not re.fullmatch(r"[A-Za-z0-9._:%-]{1,1024}", child):
                continue
            if len(queue) > MAX_CHILDREN:
                result["truncated"] = True
                break
            seen.add(child)
            queue.append(child)
            result["descendants"].append(dict(thread=child, parent=parent, title=title[:512],
                                              status=status, running=running(db, child, status)))
        if result.get("truncated"):
            break
    if os.environ["ACTIVITY"] == "1":
        result["activity"] = []
        for thread in queue:
            latest = []
            events = [entry(*row) for row in items(db, thread, True, 2**53 - 1, 3)]
            if not events and thread != root:
                events = list(reversed(delegation_messages(db, project, thread)))
            for item in events:
                item.pop("child", None)
                # Leave ample trailing context for server redaction before the short UI preview.
                item["text"] = item["text"][:1600]
                if "title" in item:
                    item["title"] = item["title"][:512]
                latest.append(dict(thread=thread, entry=item))
            result["activity"].extend(reversed(latest))
    return result


def read(db):
    root = os.environ["THREAD"]
    checkout = str(Path.home() / "ichor" / "projects" / os.environ["PROJECT"])
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    (project,), = db.execute(f"""SELECT t.project_id FROM {P}threads t JOIN projection_projects p
        ON p.project_id=t.project_id WHERE t.thread_id=? AND p.workspace_root=? COLLATE BINARY
        AND COALESCE(t.deleted_at,'')='' AND COALESCE(p.deleted_at,'')=''""", (root, checkout))
    if os.environ["TREE"] == "1":
        return tree(db, project, root)
    thread = os.environ.get("CHILD") or root
    status = verify(db, project, root, thread)
    if thread != root and not status:
        return {"missing": True}
    before = int(os.environ["BEFORE"])
    entries = []
    size = 0
    result = {"entries": entries, "running": running(db, thread, status)}
    for row in items(db, thread, os.environ["TOOLS"] == "1", before, 61):
        item = entry(*row)
        if "child" in item:
            if not db.execute(f"SELECT 1 {EDGES} AND s.thread_id=? AND s.child_thread_id=? LIMIT 1",
                              (project, thread, item["child"])).fetchone():
                del item["child"]
        length = len(json.dumps(item, ensure_ascii=False).encode())
        if entries and (len(entries) >= 60 or size + length > 300000):
            result["before"] = entries[-1]["i"]
            break
        if length > 7500000:
            item = entry(*row[:4], None)
        entries.append(item)
        size += length
    entries.reverse()
    if not entries and status and before == 2**53 - 1:
        result["entries"] = delegation_messages(db, project, thread)
    return result


home = Path(os.environ.get("T3CODE_HOME") or Path.home() / ".t3")
uri = (home / "userdata" / "statev2.sqlite").absolute().as_uri() + "?mode=ro"
try:
    page = read(sqlite3.connect(uri, uri=True, timeout=1))
    print(json.dumps(page, ensure_ascii=False, separators=(",", ":")))
except Exception:
    # No diagnostics containing raw worker data.
    raise SystemExit(1)
