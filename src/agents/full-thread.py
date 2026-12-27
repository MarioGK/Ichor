"""One page of visible messages and, optionally, calls from the linked T3 thread."""
import json
import os
import sqlite3
from pathlib import Path

P = "orchestration_v2_projection_"
MESSAGES = {"user_message": "user", "assistant_message": "assistant", "proposed_plan": "assistant"}
TOOLS = {
    "command_execution": ("Command", ("input", "output")),
    "dynamic_tool": ("Tool", ("input", "output")),
    "file_change": ("File change", ("fileName", "operation", "diffStr", "oldStr", "newStr", "changes")),
    "file_search": ("File search", ("pattern", "results")),
    "web_search": ("Web search", ("patterns", "results")),
    "subagent": ("Subagent", ("prompt", "progress", "result")),
}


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


def entry(i, kind, status, at, raw):
    item = dict(i=i, at=at, role=MESSAGES.get(kind, "tool"))
    if raw is None:
        return dict(item, text="This entry is too large to transfer from T3 Code.")
    data = json.loads(raw)
    if kind in MESSAGES:
        body = data.get("markdown" if kind == "proposed_plan" else "text")
        if data.get("textOmitted"):
            body = "T3 Code omitted this message."
        if not isinstance(body, str):
            raise ValueError()
        return dict(item, text=body)

    title, fields = TOOLS[kind]
    if kind == "dynamic_tool" and isinstance(data.get("toolName"), str):
        title = data["toolName"] or title
    if kind == "command_execution" and type(data.get("exitCode")) is int:
        title += f" · exit {data['exitCode']}"
    elif status and status != "completed":
        title += " · " + status
    parts = [render(data[k]) for k in fields if data.get(k) is not None]
    if any(data.get(k) for k in ("outputOmitted", "outputExpired", "promptOmitted", "resultOmitted")):
        parts.append("Some details are no longer available in T3 Code.")
    return dict(item, text="\n\n".join(parts), title=title)


def read(db):
    thread = os.environ["THREAD"]
    project = str(Path.home() / "ichor" / "projects" / os.environ["PROJECT"])
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    (_,), = db.execute(f"""SELECT 1 FROM {P}threads t JOIN projection_projects p
        ON p.project_id=t.project_id WHERE t.thread_id=? AND p.workspace_root=? COLLATE BINARY
        AND COALESCE(t.deleted_at,'')='' AND COALESCE(p.deleted_at,'')=''""", (thread, project))
    kinds = list(MESSAGES)
    if os.environ["TOOLS"] == "1":
        kinds.extend(TOOLS)
    before = int(os.environ["BEFORE"])
    rows = db.execute(f"""SELECT ordinal,type,status,updated_at,
        CASE WHEN length(CAST(payload_json AS BLOB)) <= 7500000 THEN payload_json END
        FROM {P}turn_items WHERE thread_id=? AND ordinal<? AND type IN ({','.join('?' for _ in kinds)})
        ORDER BY ordinal DESC LIMIT 61""", (thread, before, *kinds))
    entries = []
    size = 0
    result = {"entries": entries}
    for row in rows:
        item = entry(*row)
        length = len(json.dumps(item, ensure_ascii=False).encode())
        if entries and (len(entries) >= 60 or size + length > 300000):
            result["before"] = entries[-1]["i"]
            break
        if length > 7500000:
            item = entry(*row[:4], None)
        entries.append(item)
        size += length
    entries.reverse()
    return result


home = Path(os.environ.get("T3CODE_HOME") or Path.home() / ".t3")
uri = (home / "userdata" / "statev2.sqlite").absolute().as_uri() + "?mode=ro"
try:
    page = read(sqlite3.connect(uri, uri=True, timeout=1))
    print(json.dumps(page, ensure_ascii=False, separators=(",", ":")))
except Exception:
    # No diagnostics containing raw worker data.
    raise SystemExit(1)
