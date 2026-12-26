/** Threads of T3 Code, on any server, over its own command line. */
import { rentedName } from "./rent-models.ts"
import { groupLine } from "./groups.ts"
import * as hear from "./hear.ts"
import { optionFor } from "./catalog.ts"
import { LIMIT } from "./models.ts"
import { pickLevel, splitModel } from "./model-list.ts"
import { reserve, run, wave, type Ran } from "./servers.ts"
import { all } from "./store.ts"
import { tellShape } from "./shapes.ts"
import { STRUCTURE } from "./structure.ts"
import type { Leader, Project, Quest, Run, Server, Task } from "./types.ts"

/**
 * After T3 Code updates itself, the `t3` of the PATH can be older than the running server and then refuses to work.
 * So the program of the running version is used, when it is there.
 */
const T3 = `T3=t3
v=$(sed -n 's/.*"serverVersion":"\\([^"]*\\)".*/\\1/p' "\${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json" 2>/dev/null)
[ -n "$v" ] && [ -x "\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3" ] && T3="\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3"
`
export const cli = (s: Server, script: string, env: Record<string, string>, input = "", ms = 60_000) =>
  run(s, T3 + script, env, input, ms).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))

const FOLDER = `d="$HOME/ichor/projects/$ID"`
const known = new Set<string>()
const retired = new Set<string>()

/** T3 Code takes no longer message. */
const MOST = 120_000
const fits = (text: string) => { if (text.length > MOST) throw new Error(`The message has ${text.length} characters, and an agent takes at most ${MOST}.`) }

/** Errors that are likely gone a moment later. */
const passing = /took too long|timed? ?out|ssh:|mux_client|kex_exchange|connection (refused|reset|closed)|broken pipe|econn|not running|could not (reach|resolve)|database is locked|temporar|early eof|unable to access|index\.lock/i
const said = (r: Ran) => `${r.err}\n${r.out}`.trim()
const short = (r: Ran) => (r.err || r.out).trim().slice(0, 300) || "no word from it"

function serverModel(s: Server, model: string) {
  return (s.rented || s.proxied ? rentedName(model)?.model : undefined) ?? model
}

// Keep the CLI verdict when truncation or a server alias would change it.
function cliError(r: Ran, actual: string, selected: string) {
  const raw = (r.err || r.out).trim()
  const display = short(r)
  if (actual === selected && raw.length <= 300) return display
  const limited = LIMIT.test(raw, actual)
  if (limited === LIMIT.test(display, selected)) return display
  return limited ? `${splitModel(selected).provider} usage limit reached` : `CLI error: ${display.slice(0, 289)}`
}

/** `claudeAgent/claude-opus-5-6:high` */
export function model(text: string) {
  const [path = "", effort] = text.split(":")
  const at = path.indexOf("/")
  return { provider: path.slice(0, at), name: path.slice(at + 1), effort }
}

const line = (text: string) => text.replace(/\s+/g, " ").trim()
const title = (tags: string, text: string) => `${tags} ${line(text)}`.slice(0, 120).trim()
export const titles = {
  god: (p: Project, fresh?: string) => {
    if (!fresh) return title("[GOD]", p.name)
    const mark = ` #${fresh.slice(-6)}`
    return `${title("[GOD]", p.name).slice(0, 120 - mark.length).trimEnd()}${mark}`
  },
  leader: (q: Quest, hero?: Leader | string) => title(`[Q${q.n}][LEADER]`, `${hero ? `${typeof hero === "string" ? hero : hero.name}: ` : ""}${q.title}`),
  party: (q: Quest, t: Task) => title(`[Q${q.n}][T${t.n}][${(t.role ?? "builder").toUpperCase()}]`, t.title),
  check: (q: Quest, t: Task) => title(`[Q${q.n}][T${t.n}][CHECK]`, t.title),
  shortCheck: (q: Quest) => title(`[Q${q.n}][CHECK]`, q.title),
  judge: (q: Quest) => title(`[Q${q.n}][ANGEL R${q.round}]`, q.title),
}

/** How T3 Code says that it knows a project already, which is what we want. The words changed with 0.1.19: that stopped 17 quests on 26 December 2026. */
export const THERE = `*ProjectAlreadyExists*|*"project already exists"*`

/** The project is on the server, with the newest commits. Starts side by side share one clone, so one at a time fetches. */
export async function ready(s: Server, p: Project) {
  const key = `${s.id} ${p.id}`
  const script = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}; mkdir -p "$HOME/ichor/projects"
    exec 9>"$d.lock"; flock -w 150 9
    [ -d "$d/.git" ] || git clone -q "$URL" "$d" 9>&-
    ${STRUCTURE}
    [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
    git -C "$d" fetch -q --prune origin 9>&-
    flock -u 9
    [ -n "$KNOWN" ] || out=$("$T3" project add "$d" --title "$NAME" 2>&1) || case "$out" in ${THERE}) ;;
      # Whatever the words are: a project whose threads T3 Code can list is there.
      *) "$T3" thread list --project "$d" --json >/dev/null 2>&1 || { printf '%s\\n' "$out" | head -3 >&2; exit 1; } ;; esac`
  for (let n = 1; ; n++) {
    const r = await cli(s, script, { ID: p.id, URL: p.url, NAME: p.name, KNOWN: known.has(key) ? "1" : "" }, "", 180_000)
    if (r.ok) return void known.add(key)
    if (n >= 3 || !passing.test(said(r))) throw new Error(`${s.id} cannot get the repository: ${short(r)}`)
    await Bun.sleep(n * 3_000)
  }
}

export const OLD_COPY = "\n\nYour copy of the code may be old: it could not be brought up to date."

/** Brings the worktree that stands on `branch` up to the newest main. Only forward: nothing is reset or thrown away. */
export async function refresh(s: Server, p: Project, branch: string | undefined): Promise<boolean> {
  if (!branch) return false
  const script = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}
    exec 9>"$d.lock"; flock -w 20 9
    w=$(git -C "$d" worktree list --porcelain | awk -v b="branch refs/heads/$BRANCH" '/^worktree /{w=substr($0,10)} $0==b{print w; exit}')
    [ -n "$w" ]
    [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
    git -C "$d" fetch -q origin 9>&-
    git -C "$w" merge-base --is-ancestor "origin/$MAIN" HEAD || git -C "$w" merge -q --ff-only "origin/$MAIN" 9>&-`
  return (await cli(s, script, { ID: p.id, URL: p.url, BRANCH: branch, MAIN: p.branch }, "", 60_000)).ok
}

export type Listed = {
  threadId: string
  projectId?: string
  title: string
  status: string
  link: string
  createdAt?: string
  updatedAt: string
  settled?: boolean
  snoozed?: boolean
  pinned?: boolean
  blockedOnThreadWait?: boolean
  pendingBackgroundTasks?: readonly unknown[] | number | null
  waitingForInput?: boolean
  parentThreadId?: string | null
}

/** Every thread of the project on this server, including settled ones. `undefined` means that the server did not say. */
export async function listThreads(s: Server, p: Project): Promise<Listed[] | undefined> {
  const r = await cli(s, `${FOLDER}; [ -d "$d/.git" ] || { echo '[]'; exit 0; }; "$T3" thread list --project "$d" --json`, { ID: p.id }, "", 30_000)
  const list = r.ok ? read(r.out, "[") : undefined
  if (!Array.isArray(list)) return
  return list as Listed[]
}

/** Every thread of a T3 Code project (by project id or folder) on this server. `undefined` means the server did not say. */
export async function listProjectThreads(s: Server, project: string): Promise<Listed[] | undefined> {
  const r = await cli(s, `"$T3" thread list --project "$PROJ" --json`, { PROJ: project }, "", 30_000)
  const list = r.ok ? read(r.out, "[") : undefined
  if (!Array.isArray(list)) return
  return list as Listed[]
}

/** The unsettled threads of the project with this title, newest first. `undefined` means that the server did not say. */
async function titled(s: Server, p: Project, name: string): Promise<Listed[] | undefined> {
  const list = await listThreads(s, p)
  if (!list) return
  const oldName = name.includes("[ANGEL R") ? name.replace("[ANGEL R", "[JUDGE R") : undefined
  return list.filter(t => !t.settled && !retired.has(`${s.id} ${t.threadId}`) && (t.title === name || (oldName !== undefined && t.title === oldName))).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

const GONE = /\bthread\b[^\r\n]*(?:no longer available|was not found)/i

export type ThreadMessage = {
  role: string
  text: string
  runId?: string
  createdBy?: string
  creationSource?: string
  senderThreadId?: string
}

type ShownThread = {
  status: string
  link: string
  branch?: string | null
  worktreePath?: string | null
  createdAt?: string
  updatedAt: string
  settled?: boolean
  snoozed?: boolean
  pinned?: boolean
  waitingForInput?: boolean
  blockedOnThreadWait?: boolean
  pendingBackgroundTasks?: readonly unknown[] | number | null
  runCount?: number
  pendingRequestCount?: number
  pendingRequests?: unknown[]
}

export type ThreadShown = {
  thread: ShownThread
  messages?: ThreadMessage[]
  error?: unknown
}

async function show(s: Server, thread: string, messages = 0): Promise<ThreadShown | Ran> {
  const r = await cli(s, `"$T3" thread show "$ID" --messages "$N" --json`, { ID: thread, N: `${messages}` }, "", 25_000)
  const d = read(r.out) as ThreadShown | undefined
  return d?.thread ? d : r
}

export type ThreadInfo = { ok: true; thread: ShownThread } | { ok: false; gone: boolean; why: string }

/** Fresh details of one thread via `t3 thread show`. */
export async function threadInfo(s: Server, thread: string): Promise<ThreadInfo> {
  const d = await show(s, thread, 0)
  if ("thread" in d) return { ok: true, thread: d.thread }
  return { ok: false, gone: GONE.test(said(d)), why: short(d) }
}

export type FetchMessagesResult =
  | { ok: true; data: ThreadShown; reduced: boolean }
  | { ok: false; gone: boolean; tooBig?: boolean; why: string }

const FETCH_COUNTS = [500, 200, 100, 50, 20, 10, 5, 2, 1]

/**
 * Fetches messages of a thread with `t3 thread show --messages N --json`.
 * Because `servers.ts` cuts stdout at 8,000,000 chars, retries with fewer messages when JSON is truncated.
 */
export async function fetchMessages(s: Server, thread: string, maxMessages = 500): Promise<FetchMessagesResult> {
  const counts = FETCH_COUNTS.filter(n => n <= maxMessages)
  if (!counts.length || counts[0] !== maxMessages) counts.unshift(Math.max(1, maxMessages))
  let truncated = false
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i]!
    const r = await cli(s, `"$T3" thread show "$ID" --messages "$N" --json`, { ID: thread, N: `${n}` }, "", 30_000)
    const d = read(r.out) as ThreadShown | undefined
    if (d?.thread) return { ok: true, data: { ...d, messages: Array.isArray(d.messages) ? d.messages : [] }, reduced: i > 0 }
    if (GONE.test(said(r))) return { ok: false, gone: true, why: "The agent's messages are gone from its server." }
    // Cut stdout at 8M characters (or malformed/truncated JSON on exit 0) -> retry with fewer messages.
    if (r.ok || r.out.length >= 7_500_000) {
      truncated = true
      continue
    }
    return { ok: false, gone: false, why: short(r) }
  }
  return { ok: false, gone: false, tooBig: truncated, why: truncated ? "The agent's messages were too large to read." : "The server did not answer." }
}

/** The branch of a thread: string when known, null when the thread is gone, undefined when unknown or the server did not say. */
export async function threadBranch(s: Server, thread: string): Promise<string | null | undefined> {
  const d = await show(s, thread, 0)
  if (!("thread" in d)) return GONE.test(said(d)) ? null : undefined
  return d.thread.branch || undefined
}

/** A thread with this title on this branch: the start of an earlier try that did get through. */
async function started(s: Server, p: Project, name: string, branch: string, skip?: string) {
  const list = await titled(s, p, name)
  if (!list) return undefined
  for (const t of list.filter(t => t.threadId !== skip).slice(0, 5)) {
    const d = await show(s, t.threadId)
    if (!("thread" in d)) return undefined
    if (d.thread.branch === branch || (!d.thread.branch && d.thread.status === "preparing")) return { thread: t.threadId, link: d.thread.link }
  }
  return null
}

export type SoundAttachment = {
  /** Absolute path already on the target server (from bring()). */
  path: string
  name: string
  mimeType: string
  sizeBytes: number
}

export type SoundSendOptions = {
  attachments: SoundAttachment[]
  /** Words-only message to send via the old CLI route if sound upload/send fails and we confirmed nothing arrived. */
  fallbackMessage?: string
  /** Lazy fallback builder (e.g. can wait for late words before falling back). */
  buildFallback?: () => Promise<string>
  /** Called if sound upload/send failed and fell back to words on the CLI route. */
  onFallback?: (why: string) => void
}

const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

/**
 * Runs on the target server in ONE MCP session:
 * - Issues a short-lived token (orchestration:read + orchestration:operate) kept in bash memory only.
 * - Opens an MCP session (JSON or SSE), finds projectId when launching in a workspace.
 * - For each file: calls t3_attachment_prepare_upload, POSTs exact bytes with `curl --data-binary "@path"` (no second copy over ssh).
 * - Calls t3_thread_send_attachments or t3_thread_launch with clientRequestId.
 * - Always revokes the session token and deletes temporary files on exit.
 * Never prints words, recordings, or tokens.
 */
const MCP_SOUND_SCRIPT = `set -u
umask 077
sid=""
tok=""
esc_tok=""
tmp=""
cleanup() {
  if [ -n "$tmp" ]; then
    rm -rf "$tmp" >/dev/null 2>&1 || true
  fi
  if [ -n "$sid" ]; then
    "$T3" auth session revoke "$sid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

tmp=$(mktemp -d) || { echo "@err tmp"; exit 1; }
cat > "$tmp/req.json"

rt=""
rt_kind=""
for cand in "\${ICHOR_RT:-}" bun node "$HOME/.bun/bin/bun" "$HOME/.local/share/mise/shims/bun" "$HOME/.local/share/mise/shims/node"; do
  [ -n "$cand" ] || continue
  if "$cand" -e 'process.exit(0)' >/dev/null 2>&1; then rt="$cand"; rt_kind="js"; break; fi
done
if [ -z "$rt" ]; then
  for cand in python3 python; do
    if "$cand" -c 'import json, sys' >/dev/null 2>&1; then rt="$cand"; rt_kind="py"; break; fi
  done
fi
[ -n "$rt" ] || { echo "@err nort"; exit 1; }

out=$("$T3" auth session issue --scope orchestration:read --scope orchestration:operate --subject mcp-client --ttl 5m --label ichor-sound --json 2>/dev/null) || { echo "@err auth"; exit 1; }
re_sid='"sessionId"[[:space:]]*:[[:space:]]*"([^"]+)"'
re_tok='"token"[[:space:]]*:[[:space:]]*"([^"]+)"'
[[ "$out" =~ $re_sid ]] && sid="\${BASH_REMATCH[1]}"
[[ "$out" =~ $re_tok ]] && tok="\${BASH_REMATCH[1]}"
unset out
[ -n "$tok" ] || { echo "@err auth"; exit 1; }

mcp_out=$("$T3" mcp url --json 2>/dev/null) || { echo "@err url"; exit 1; }
re_url='"url"[[:space:]]*:[[:space:]]*"([^"]+)"'
url=""
[[ "$mcp_out" =~ $re_url ]] && url="\${BASH_REMATCH[1]}"
unset mcp_out
[ -n "$url" ] || { echo "@err url"; exit 1; }

if [ "$rt_kind" = "js" ]; then
  origin=$(ICHOR_URL="$url" "$rt" -e 'console.log(new URL(process.env.ICHOR_URL).origin)' 2>/dev/null) || { echo "@err url"; exit 1; }
else
  origin=$("$rt" -c 'import sys, urllib.parse as u; p = u.urlparse(sys.argv[1]); print("%s://%s" % (p.scheme, p.netloc))' "$url" 2>/dev/null) || { echo "@err url"; exit 1; }
fi
[ -n "$origin" ] || { echo "@err url"; exit 1; }

bs='\\'
dq='"'
esc_tok=\${tok//"$bs"/"$bs$bs"}
esc_tok=\${esc_tok//"$dq"/"$bs$dq"}
unset tok

if [ "$rt_kind" = "js" ]; then
cat > "$tmp/helper.cjs" <<'JS'
const fs = require("fs");
const path = require("path");

function parseMcp(raw) {
  const t = String(raw || "").trim();
  if (!t) return null;
  try {
    const o = JSON.parse(t);
    if (o && typeof o === "object" && !Array.isArray(o)) return o;
  } catch {}
  let found = null;
  for (const block of t.replace(/\\r\\n/g, "\\n").split("\\n\\n")) {
    const lines = block.split("\\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).replace(/^ /, ""));
    if (!lines.length) continue;
    try {
      const o = JSON.parse(lines.join("\\n"));
      if (o && typeof o === "object" && !Array.isArray(o)) {
        if ("result" in o || !found) found = o;
      }
    } catch {}
  }
  return found;
}

function toolResult(raw) {
  const rpc = parseMcp(raw);
  if (!rpc || typeof rpc !== "object") return [null, "bad_rpc"];
  if (rpc.error != null) {
    const msg = typeof rpc.error === "object" ? rpc.error.message : String(rpc.error);
    return [null, String(msg || "rpc_error").slice(0, 200)];
  }
  const res = rpc.result;
  if (!res || typeof res !== "object") return [null, "no_result"];
  if (res.isError === true) {
    let txt = "";
    for (const item of Array.isArray(res.content) ? res.content : []) {
      if (item && typeof item === "object" && typeof item.text === "string") txt += item.text + " ";
    }
    return [null, (txt.trim() || "tool_error").slice(0, 200)];
  }
  if (Array.isArray(res.content)) {
    for (const item of res.content) {
      if (item && typeof item === "object" && typeof item.text === "string") {
        try {
          const parsed = JSON.parse(item.text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return [parsed, null];
        } catch {}
      }
    }
  }
  return [res, null];
}

const [cmd, tmp, a3, a4, a5] = process.argv.slice(2);
const readJson = f => JSON.parse(fs.readFileSync(path.join(tmp, f), "utf8"));
const writeJson = (f, v) => fs.writeFileSync(path.join(tmp, f), JSON.stringify(v));
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };

if (cmd === "meta") {
  const req = readJson("req.json");
  console.log(req.mode || "");
  console.log(req.scratch ? "1" : "0");
  console.log((req.attachments || []).length);
  process.exit(0);
}
if (cmd === "proj_req") {
  const cursor = Number(a3) || 0;
  writeJson("body.json", { jsonrpc: "2.0", id: 10 + cursor, method: "tools/call", params: { name: "t3_project_list", arguments: { limit: 50, ...(cursor > 0 ? { cursor } : {}) } } });
  process.exit(0);
}
if (cmd === "proj_parse") {
  const rawTarget = a3, target = real(a3);
  const [data, err] = toolResult(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
  if (err || !data) { console.log("ERR"); process.exit(0); }
  for (const p of Array.isArray(data.projects) ? data.projects : []) {
    if (!p || typeof p !== "object") continue;
    const wr = p.workspaceRoot || p.path || p.cwd || "";
    if (wr === rawTarget || (wr && real(wr) === target)) {
      const pid = p.id || p.projectId || "";
      if (pid) { console.log("FOUND " + pid); process.exit(0); }
    }
  }
  const nc = data.nextCursor;
  console.log(typeof nc === "number" && nc > 0 ? "NEXT " + nc : "NONE");
  process.exit(0);
}
if (cmd === "prep_req") {
  const idx = Number(a3);
  const req = readJson("req.json");
  const att = req.attachments[idx];
  const fpath = att.path;
  if (!fs.existsSync(fpath) || !fs.statSync(fpath).isFile()) { console.log("MISSING"); process.exit(2); }
  const size = fs.statSync(fpath).size;
  if (size <= 0) { console.log("EMPTY"); process.exit(2); }
  writeJson("body.json", { jsonrpc: "2.0", id: 100 + idx, method: "tools/call", params: { name: "t3_attachment_prepare_upload", arguments: { upload: { type: "file", name: att.name, mimeType: att.mimeType, sizeBytes: size } } } });
  console.log(fpath);
  console.log(att.mimeType);
  console.log(size);
  process.exit(0);
}
if (cmd === "prep_parse") {
  const idx = Number(a3), orig = a4, size = Number(a5);
  const req = readJson("req.json");
  const att = req.attachments[idx];
  const [data, err] = toolResult(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
  if (err || !data) process.exit(1);
  const aid = data.attachmentId || data.id;
  let up = data.uploadUrl || "";
  if (!up && data.relativeUrl) up = orig.replace(/\\/+$/, "") + "/" + String(data.relativeUrl).replace(/^\\/+/, "");
  if (!aid || !up) process.exit(1);
  const pf = path.join(tmp, "prepared.json");
  const cur = fs.existsSync(pf) ? JSON.parse(fs.readFileSync(pf, "utf8")) : [];
  cur.push({ type: "file", id: String(aid), name: att.name, mimeType: att.mimeType, sizeBytes: size });
  fs.writeFileSync(pf, JSON.stringify(cur));
  console.log(up);
  process.exit(0);
}
if (cmd === "final_req") {
  const projectId = a3;
  const req = readJson("req.json");
  const prepared = readJson("prepared.json");
  const mode = req.mode;
  let tool, args;
  if (mode === "send") {
    tool = "t3_thread_send_attachments";
    args = { threadId: req.threadId, message: req.message, attachments: prepared, clientRequestId: req.clientRequestId };
  } else {
    tool = "t3_thread_launch";
    args = { title: req.title, message: req.message, attachments: prepared, modelSelection: req.modelSelection, clientRequestId: req.clientRequestId };
    if (req.scratch) args.scratch = true;
    else {
      args.projectId = projectId;
      if (req.workspaceStrategy) args.workspaceStrategy = req.workspaceStrategy;
    }
  }
  writeJson("body.json", { jsonrpc: "2.0", id: 500, method: "tools/call", params: { name: tool, arguments: args } });
  process.exit(0);
}
if (cmd === "final_parse") {
  const req = readJson("req.json");
  const [data, err] = toolResult(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
  if (err || !data) { console.log("ERR " + (err || "failed")); process.exit(1); }
  if (req.mode === "launch") {
    const th = data.thread && typeof data.thread === "object" ? data.thread : {};
    const tid = data.threadId || th.threadId || th.id || data.id || "";
    const link = data.link || th.link || "";
    if (!tid) { console.log("ERR no_thread_id"); process.exit(1); }
    console.log(JSON.stringify({ ok: true, threadId: String(tid), link: String(link) }));
  } else {
    console.log(JSON.stringify({ ok: true }));
  }
  process.exit(0);
}
JS
helper() { "$rt" "$tmp/helper.cjs" "$@"; }
else
cat > "$tmp/helper.py" <<'PY'
import json, os, sys

def parse_mcp(raw):
    raw = raw.strip()
    if not raw:
        return None
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    found = None
    for block in raw.replace("\\r\\n", "\\n").split("\\n\\n"):
        lines = [l[5:].lstrip(" ") for l in block.split("\\n") if l.startswith("data:")]
        if not lines:
            continue
        try:
            obj = json.loads("\\n".join(lines))
            if isinstance(obj, dict):
                if "result" in obj or found is None:
                    found = obj
        except Exception:
            pass
    return found

def tool_result(raw):
    rpc = parse_mcp(raw)
    if not isinstance(rpc, dict):
        return None, "bad_rpc"
    if "error" in rpc and rpc["error"] is not None:
        err = rpc["error"]
        msg = err.get("message") if isinstance(err, dict) else str(err)
        return None, str(msg or "rpc_error")[:200]
    res = rpc.get("result")
    if not isinstance(res, dict):
        return None, "no_result"
    if res.get("isError") is True:
        txt = ""
        for item in res.get("content") or []:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                txt += item["text"] + " "
        return None, (txt.strip() or "tool_error")[:200]
    content = res.get("content")
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                try:
                    parsed = json.loads(item["text"])
                    if isinstance(parsed, dict):
                        return parsed, None
                except Exception:
                    pass
    return res, None

cmd = sys.argv[1]
tmp = sys.argv[2]

if cmd == "meta":
    req = json.load(open(os.path.join(tmp, "req.json")))
    print(req.get("mode", ""))
    print("1" if req.get("scratch") else "0")
    print(len(req.get("attachments") or []))
    sys.exit(0)

if cmd == "proj_req":
    cursor = int(sys.argv[3])
    body = {"jsonrpc": "2.0", "id": 10 + cursor, "method": "tools/call", "params": {"name": "t3_project_list", "arguments": {"limit": 50, **({"cursor": cursor} if cursor > 0 else {})}}}
    json.dump(body, open(os.path.join(tmp, "body.json"), "w"))
    sys.exit(0)

if cmd == "proj_parse":
    target = os.path.realpath(sys.argv[3])
    raw_target = sys.argv[3]
    data, err = tool_result(open(os.path.join(tmp, "res.out")).read())
    if err or not isinstance(data, dict):
        print("ERR")
        sys.exit(0)
    for p in data.get("projects") or []:
        if not isinstance(p, dict):
            continue
        wr = p.get("workspaceRoot") or p.get("path") or p.get("cwd") or ""
        if wr == raw_target or (wr and os.path.realpath(wr) == target):
            pid = p.get("id") or p.get("projectId") or ""
            if pid:
                print("FOUND " + str(pid))
                sys.exit(0)
    nc = data.get("nextCursor")
    if isinstance(nc, int) and nc > 0:
        print("NEXT " + str(nc))
    else:
        print("NONE")
    sys.exit(0)

if cmd == "prep_req":
    idx = int(sys.argv[3])
    req = json.load(open(os.path.join(tmp, "req.json")))
    att = req["attachments"][idx]
    path = att["path"]
    if not os.path.isfile(path):
        print("MISSING")
        sys.exit(2)
    size = os.path.getsize(path)
    if size <= 0:
        print("EMPTY")
        sys.exit(2)
    body = {"jsonrpc": "2.0", "id": 100 + idx, "method": "tools/call", "params": {"name": "t3_attachment_prepare_upload", "arguments": {"upload": {"type": "file", "name": att["name"], "mimeType": att["mimeType"], "sizeBytes": size}}}}
    json.dump(body, open(os.path.join(tmp, "body.json"), "w"))
    print(path)
    print(att["mimeType"])
    print(size)
    sys.exit(0)

if cmd == "prep_parse":
    idx = int(sys.argv[3])
    origin = sys.argv[4]
    size = int(sys.argv[5])
    req = json.load(open(os.path.join(tmp, "req.json")))
    att = req["attachments"][idx]
    data, err = tool_result(open(os.path.join(tmp, "res.out")).read())
    if err or not isinstance(data, dict):
        sys.exit(1)
    aid = data.get("attachmentId") or data.get("id")
    up = data.get("uploadUrl") or ""
    if not up:
        rel = data.get("relativeUrl") or ""
        if rel:
            up = origin.rstrip("/") + "/" + rel.lstrip("/")
    if not aid or not up:
        sys.exit(1)
    pf = os.path.join(tmp, "prepared.json")
    cur = json.load(open(pf)) if os.path.exists(pf) else []
    cur.append({"type": "file", "id": str(aid), "name": att["name"], "mimeType": att["mimeType"], "sizeBytes": size})
    json.dump(cur, open(pf, "w"))
    print(up)
    sys.exit(0)

if cmd == "final_req":
    project_id = sys.argv[3]
    req = json.load(open(os.path.join(tmp, "req.json")))
    prepared = json.load(open(os.path.join(tmp, "prepared.json")))
    mode = req["mode"]
    if mode == "send":
        args = {"threadId": req["threadId"], "message": req["message"], "attachments": prepared, "clientRequestId": req["clientRequestId"]}
        tool = "t3_thread_send_attachments"
    else:
        args = {"title": req["title"], "message": req["message"], "attachments": prepared, "modelSelection": req["modelSelection"], "clientRequestId": req["clientRequestId"]}
        if req.get("scratch"):
            args["scratch"] = True
        else:
            args["projectId"] = project_id
            if req.get("workspaceStrategy"):
                args["workspaceStrategy"] = req["workspaceStrategy"]
        tool = "t3_thread_launch"
    body = {"jsonrpc": "2.0", "id": 500, "method": "tools/call", "params": {"name": tool, "arguments": args}}
    json.dump(body, open(os.path.join(tmp, "body.json"), "w"))
    sys.exit(0)

if cmd == "final_parse":
    req = json.load(open(os.path.join(tmp, "req.json")))
    data, err = tool_result(open(os.path.join(tmp, "res.out")).read())
    if err or not isinstance(data, dict):
        print("ERR " + str(err or "failed"))
        sys.exit(1)
    if req["mode"] == "launch":
        th = data.get("thread") if isinstance(data.get("thread"), dict) else {}
        tid = data.get("threadId") or th.get("threadId") or th.get("id") or data.get("id") or ""
        link = data.get("link") or th.get("link") or ""
        if not tid:
            print("ERR no_thread_id")
            sys.exit(1)
        print(json.dumps({"ok": True, "threadId": str(tid), "link": str(link)}))
    else:
        print(json.dumps({"ok": True}))
    sys.exit(0)
PY
helper() { "$rt" "$tmp/helper.py" "$@"; }
fi

mcp_sid=""
mcp_post() {
  local body_file="$1"
  local code=""
  if [ -n "$mcp_sid" ]; then
    code=$(printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: application/json"\\nheader = "Accept: application/json, text/event-stream"\\nheader = "Expect:"\\nheader = "Mcp-Session-Id: %s"\\n' "$esc_tok" "$mcp_sid" | curl -sS -m 90 -K - -D "$tmp/res.hdr" -o "$tmp/res.out" -w '%{http_code}' -X POST --data-binary "@$body_file" "$url") || return 1
  else
    code=$(printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: application/json"\\nheader = "Accept: application/json, text/event-stream"\\nheader = "Expect:"\\n' "$esc_tok" | curl -sS -m 90 -K - -D "$tmp/res.hdr" -o "$tmp/res.out" -w '%{http_code}' -X POST --data-binary "@$body_file" "$url") || return 1
  fi
  printf '%s' "$code" > "$tmp/res.code"
  case "$code" in
    2*) return 0 ;;
    *) return 1 ;;
  esac
}

printf '%s' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"ichor","version":"1"}}}' > "$tmp/body.json"
if ! mcp_post "$tmp/body.json"; then
  code=$(cat "$tmp/res.code" 2>/dev/null || echo "")
  case "$code" in 401|403) echo "@err auth" ;; *) echo "@err init" ;; esac
  exit 1
fi
mcp_sid=$(awk 'tolower($0) ~ /^mcp-session-id:/{sub(/^[^:]*:[ \\t]*/,""); sub(/\\r$/,""); print; exit}' "$tmp/res.hdr")

printf '%s' '{"jsonrpc":"2.0","method":"notifications/initialized"}' > "$tmp/body.json"
mcp_post "$tmp/body.json" >/dev/null 2>&1 || true

{ IFS= read -r mode; IFS= read -r scratch; IFS= read -r att_count; } < <(helper meta "$tmp")
mode="\${mode:-}"
scratch="\${scratch:-0}"
att_count="\${att_count:-0}"

project_id=""
if [ "$mode" = "launch" ] && [ "$scratch" != "1" ]; then
  d="$HOME/ichor/projects/$ID"
  cursor=0
  page=0
  while [ "$page" -lt 20 ]; do
    helper proj_req "$tmp" "$cursor" || { echo "@err noproject"; exit 1; }
    mcp_post "$tmp/body.json" || { echo "@err noproject"; exit 1; }
    pr=$(helper proj_parse "$tmp" "$d")
    case "$pr" in
      "FOUND "*) project_id="\${pr#FOUND }"; break ;;
      "NEXT "*) cursor="\${pr#NEXT }" ;;
      *) break ;;
    esac
    page=$((page + 1))
  done
  [ -n "$project_id" ] || { echo "@err noproject"; exit 1; }
fi

i=0
while [ "$i" -lt "$att_count" ]; do
  helper prep_req "$tmp" "$i" > "$tmp/ainfo" || { echo "@err missing"; exit 1; }
  { IFS= read -r up_path; IFS= read -r up_mime; IFS= read -r up_size; } < "$tmp/ainfo"
  up_path="\${up_path:-}"
  up_mime="\${up_mime:-}"
  up_size="\${up_size:-0}"
  [ -n "$up_path" ] && [ -f "$up_path" ] || { echo "@err missing"; exit 1; }
  mcp_post "$tmp/body.json" || { echo "@err prepare"; exit 1; }
  up_url=$(helper prep_parse "$tmp" "$i" "$origin" "$up_size") || { echo "@err prepare"; exit 1; }
  up_code=$(printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: %s"\\nheader = "Expect:"\\n' "$esc_tok" "$up_mime" | curl -sS -m 120 -K - -o "$tmp/up.out" -w '%{http_code}' -X POST --data-binary "@$up_path" "$up_url") || { echo "@err upload"; exit 1; }
  case "$up_code" in
    2*) ;;
    *) echo "@err upload $up_code"; exit 1 ;;
  esac
  i=$((i + 1))
done

helper final_req "$tmp" "$project_id" || { echo "@err $mode"; exit 1; }
if ! mcp_post "$tmp/body.json"; then
  echo "@err $mode"
  exit 1
fi
final_out=$(helper final_parse "$tmp") || { echo "@err $mode"; exit 1; }
printf '@ichor-mcp-ok %s\\n' "$final_out"
`

type McpSoundResult =
  | { ok: true; threadId?: string; link?: string }
  | { ok: false; err: string; preSend: boolean; noProject?: boolean }

function sanitizeAttachments(atts: readonly SoundAttachment[]): SoundAttachment[] {
  return atts.map(a => ({
    path: a.path,
    name: a.name.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200) || "audio",
    mimeType: SAFE_MIME_RE.test(a.mimeType.split(";")[0]!.trim()) ? a.mimeType.split(";")[0]!.trim() : "audio/wav",
    sizeBytes: a.sizeBytes,
  }))
}

async function runMcpSound(s: Server, env: Record<string, string>, payload: Record<string, unknown>, ms = 180_000): Promise<McpSoundResult> {
  const fullEnv = s.ssh ? env : { ICHOR_RT: process.execPath, ...env }
  const r = await cli(s, MCP_SOUND_SCRIPT, fullEnv, JSON.stringify(payload), ms)
  const okLine = r.out.split("\n").findLast(l => l.startsWith("@ichor-mcp-ok "))
  if (r.ok && okLine) {
    try {
      const parsed = JSON.parse(okLine.slice("@ichor-mcp-ok ".length)) as { ok?: boolean; threadId?: string; link?: string }
      if (parsed?.ok) return { ok: true, threadId: parsed.threadId, link: parsed.link }
    } catch {}
  }
  const errLine = r.out.match(/^@err ([^\n]+)$/m)?.[1]?.trim()
  const errTag = errLine?.split(/\s+/)[0] ?? ""
  const preSend = ["tmp", "nort", "auth", "url", "init", "noproject", "missing", "prepare", "upload"].includes(errTag)
  return {
    ok: false,
    err: errLine ? `sound ${errLine}` : short(r),
    preSend,
    noProject: errTag === "noproject",
  }
}

const options = `set --; [ -z "$OPT_VAL" ] || set -- --option "$OPT_ID=$OPT_VAL"`

export async function start(s: Server, p: Project, x: { title: string; message: string; model: string; base: string; branch: string; sound?: SoundSendOptions }): Promise<Run> {
  const message = groupLine(p, x.title) + tellShape(x.message, p)
  fits(message)
  const free = reserve(s.id, x.title), begun = await wave(s.id)
  try {
    await ready(s, p)
    // A machine without logins has the same model under another name. The run keeps the name that everybody knows.
    const rented = s.rented || s.proxied ? rentedName(x.model) : undefined
    const there = rented?.model ?? x.model
    const m = model(there)
    const opt = optionFor(s.id, there)
    const level = pickLevel(m.effort, opt.levels)
    const optEnv = { OPT_ID: opt.id, OPT_VAL: level ?? "" }
    const req = splitModel(x.model)
    // An effort that the name there carries is no option, and still the one that ran.
    const effort = rented?.effort ?? level
    const effectiveModel = effort ? `${req.key}:${effort}` : req.key
    const made = (thread: string, link: string, branch = x.branch): Run => ({ server: s.id, thread, link, model: effectiveModel, branch, started: Date.now() })
    let replaceOld: Listed | undefined

    // A workspace has one God, and its God stays in one thread unless configure does not take effect.
    if (x.title.startsWith("[GOD] ")) {
      const list = await titled(s, p, x.title)
      if (!list) throw new Error(`The server ${s.id} does not list its agents.`)
      const old = list[0]
      if (old) {
        const c = await cli(s, `${options}; "$T3" thread configure "$ID" --provider "$PROVIDER" --model "$MODEL" "$@" --json`, { ID: old.threadId, PROVIDER: m.provider, MODEL: m.name, ...optEnv })
        let configured = false
        if (c.ok) {
          const got = await cli(s, `"$T3" thread configure "$ID" --json`, { ID: old.threadId })
          const cfg = got.ok ? read(got.out) as { instanceId?: string; model?: string; options?: { id?: string; value?: unknown }[] } | undefined : undefined
          const sameOpt = !level || (Array.isArray(cfg?.options) && cfg.options.some(o => o?.id === opt.id && String(o?.value) === level))
          configured = cfg?.instanceId === m.provider && cfg?.model === m.name && sameOpt
        }
        if (configured) {
          const run = made(old.threadId, old.link)
          const fresh = await refresh(s, p, await threadBranch(s, old.threadId) || undefined)
          const suffix = fresh ? "" : OLD_COPY
          const soundOpt = x.sound?.attachments.length
            ? {
                ...x.sound,
                ...(x.sound.fallbackMessage !== undefined && { fallbackMessage: x.sound.fallbackMessage + suffix }),
                ...(x.sound.buildFallback && { buildFallback: async () => (await x.sound!.buildFallback!()) + suffix }),
              }
            : undefined
          await send(run, x.message + suffix, s, soundOpt)
          const d = await show(s, old.threadId)
          return { ...run, branch: ("thread" in d && d.thread.branch) || x.branch }
        }
        console.warn("The God starts a new thread for its new model:", c.ok ? "configure did not take effect" : short(c))
        replaceOld = old
      }
    }

    const finish = async (run: Run): Promise<Run> => {
      if (replaceOld) {
        const staleId = replaceOld.threadId, staleLink = replaceOld.link
        retired.add(`${s.id} ${staleId}`)
        const res = await settle({ server: s.id, thread: staleId }, s)
        if (!res.ok) {
          const stale: Run = { server: s.id, thread: staleId, link: staleLink, model: "", started: Date.now() }
          void (async () => {
            for (const end = Date.now() + 30 * 60_000; Date.now() < end;) {
              await new Promise<void>(r => { const t = setTimeout(r, 10_000); t.unref?.() })
              const l = await look(stale)
              if (l.state === "done" || l.state === "failed") { await settle(stale, s); return }
            }
          })().catch(() => {})
        }
      }
      return run
    }

    const cliStart = async (msg: string): Promise<Run | { err: string; retryable: boolean; noProject: boolean }> => {
      fits(msg)
      const r = await cli(s, `${FOLDER}; ${options}; "$T3" thread start "$d" - --title "$TITLE" --provider "$PROVIDER" --model "$MODEL" "$@" --worktree "$BASE" --branch "$BRANCH" --json`,
        { ID: p.id, TITLE: x.title, PROVIDER: m.provider, MODEL: m.name, ...optEnv, BASE: x.base, BRANCH: x.branch }, msg, 120_000)
      const id = read(r.out)?.threadId
      if (typeof id === "string") {
        const d = await show(s, id)
        return finish(made(id, "thread" in d ? d.thread.link : ""))
      }
      return { err: cliError(r, there, x.model), retryable: passing.test(said(r)), noProject: /no t3 code project/i.test(said(r)) }
    }

    const hasSound = !!x.sound?.attachments.length
    let fallback: string | undefined
    const clientRequestId = hasSound ? `ichor-start-${crypto.randomUUID()}` : ""
    const modelSelection: Record<string, unknown> = {
      instanceId: m.provider,
      model: m.name,
      ...(level ? { options: { [opt.id]: level } } : {}),
    }

    let why = `The server ${s.id} does not list its threads.`
    for (let n = 1; n <= 3; n++) {
      // A start whose answer was lost may have worked. It is never repeated before the server has said that it did not.
      const there = await started(s, p, x.title, x.branch, replaceOld?.threadId)
      if (there) return finish(made(there.thread, there.link))
      if (there === null) {
        if (!hasSound || fallback !== undefined) {
          const res = await cliStart(fallback ?? message)
          if ("thread" in res) return res
          why = res.err
          if (res.noProject) { known.delete(`${s.id} ${p.id}`); await ready(s, p) }
          else if (!res.retryable) {
            const after = await started(s, p, x.title, x.branch, replaceOld?.threadId)
            if (after) return finish(made(after.thread, after.link))
            break
          }
        } else {
          const res = await runMcpSound(s, { ID: p.id }, {
            mode: "launch",
            scratch: false,
            title: x.title,
            message,
            clientRequestId,
            modelSelection,
            workspaceStrategy: { type: "worktree", baseRef: x.base, branch: x.branch, startFromOrigin: false },
            attachments: sanitizeAttachments(x.sound!.attachments),
          }, 180_000)
          if (res.ok && res.threadId) {
            const link = res.link || (await show(s, res.threadId).then(d => ("thread" in d ? d.thread.link : ""), () => ""))
            return finish(made(res.threadId, link))
          }
          why = res.ok ? "sound launch returned no thread" : res.err
          if (!res.ok && res.noProject) {
            known.delete(`${s.id} ${p.id}`)
            await ready(s, p)
          } else {
            // Confirm the message did NOT arrive before ever falling back to words.
            const after = await started(s, p, x.title, x.branch, replaceOld?.threadId)
            if (after) return finish(made(after.thread, after.link))
            if (after === null) {
              const fbBody = x.sound!.buildFallback ? await x.sound!.buildFallback() : (x.sound!.fallbackMessage ?? x.message)
              x.sound!.onFallback?.("Could not send sound; sent words instead")
              // The fallback builder also updates the delivery record. A transient
              // CLI failure must retry that same message, never switch back to sound.
              fallback = groupLine(p, x.title) + tellShape(fbBody, p)
              const cliRes = await cliStart(fallback)
              if ("thread" in cliRes) return cliRes
              why = cliRes.err
              if (!cliRes.retryable) break
            }
          }
        }
      }
      if (n < 3) await Bun.sleep(n * 5_000)
    }
    throw new Error(`The server ${s.id} started nothing: ${why}`)
  } finally { free(); begun() }
}

/** Starts a throwaway scratch thread with sound attachments through the exact same MCP upload + launch code (used for hearing probes). */
export async function startScratch(s: Server, x: { title: string; message: string; model: string; attachments: SoundAttachment[] }): Promise<Run> {
  fits(x.message)
  const m = model(x.model)
  const opt = optionFor(s.id, x.model)
  const level = pickLevel(m.effort, opt.levels)
  const modelSelection: Record<string, unknown> = {
    instanceId: m.provider,
    model: m.name,
    ...(level ? { options: { [opt.id]: level } } : {}),
  }
  const res = await runMcpSound(s, {}, {
    mode: "launch",
    scratch: true,
    title: x.title,
    message: x.message,
    clientRequestId: `ichor-hear-${crypto.randomUUID()}`,
    modelSelection,
    attachments: sanitizeAttachments(x.attachments),
  }, 180_000)
  if (!res.ok || !res.threadId) throw new Error(`The server ${s.id} started nothing: ${res.ok ? "no thread id" : res.err}`)
  const link = res.link || (await show(s, res.threadId).then(d => ("thread" in d ? d.thread.link : ""), () => ""))
  return { server: s.id, thread: res.threadId, link, model: x.model, started: Date.now() }
}

const at = (r: Pick<Run, "server">) => {
  const s = all("server").find(s => s.id === r.server)
  if (!s) throw new Error(`The server ${r.server} is gone.`)
  return s
}

/** Gives a thread its next message via the CLI route. */
async function sendCli(r: Run, text: string, s: Server, initialBefore?: number) {
  fits(text)
  let before = initialBefore, why = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread)
    if ("thread" in d) {
      // One more turn than before: the message of a try without an answer did arrive.
      if (before !== undefined && (d.thread.runCount ?? 0) > before) return hear.unsure(r)
      before ??= d.thread.runCount ?? 0
      const x = await cli(s, `"$T3" thread send "$ID" - --json`, { ID: r.thread }, text)
      if (x.ok) return hear.unsure(r)
      why = cliError(x, serverModel(s, r.model), r.model)
      if (!passing.test(said(x))) break
    } else {
      why = short(d)
      if (!passing.test(said(d))) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  throw new Error(`The server ${r.server} did not take the message: ${why}`)
}

/** Gives a thread its next message. A busy thread gets it as its next turn. Carries sound attachments over MCP when given, falling back to words over CLI only after confirming the message did not arrive. */
export async function send(r: Run, text: string, s = at(r), sound?: SoundSendOptions) {
  const plain = text
  text = tellShape(text)
  if (!sound?.attachments.length) return sendCli(r, text, s)
  fits(text)
  const clientRequestId = `ichor-send-${crypto.randomUUID()}`
  let before: number | undefined
  let why = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread)
    if ("thread" in d) {
      if (before !== undefined && (d.thread.runCount ?? 0) > before) return hear.unsure(r)
      before ??= d.thread.runCount ?? 0
      const res = await runMcpSound(s, {}, {
        mode: "send",
        threadId: r.thread,
        message: text,
        clientRequestId,
        attachments: sanitizeAttachments(sound.attachments),
      }, 180_000)
      if (res.ok) return hear.unsure(r)
      why = res.err
      // Before falling back, confirm the message did NOT arrive on T3.
      const check = await show(s, r.thread)
      if ("thread" in check) {
        if ((check.thread.runCount ?? 0) > before) return hear.unsure(r)
        // Confirmed not arrived: fall back to sending words via the old CLI route.
        const fb = tellShape(sound.buildFallback ? await sound.buildFallback() : (sound.fallbackMessage ?? plain))
        sound.onFallback?.("Could not send sound; sent words instead")
        return sendCli(r, fb, s, before)
      }
      // Cannot confirm whether the message arrived; retry checking rather than sending twice.
      why = short(check)
      if (!passing.test(said(check))) break
    } else {
      why = short(d)
      if (!passing.test(said(d))) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  throw new Error(`The server ${r.server} did not take the message: ${why}`)
}

export type Look = { state: "busy" | "done" | "failed" | "unknown"; text: string; link: string; why?: string; providerLimited?: boolean; runCount?: number; updatedAt?: string }

/** What the server has said by itself, when it can be believed, else a real look at the thread. */
export async function look(r: Run, fresh = false): Promise<Look> {
  const h = !fresh && r.link ? hear.heard(r) : undefined
  if (h) return { state: h.state as "busy" | "done", text: h.state === "done" ? h.text! : "", link: r.link, runCount: h.runs }
  const before = hear.word(r), real = await reallyLook(r)
  hear.compare(r, before, real)
  return real
}

async function reallyLook(r: Run): Promise<Look> {
  const s = at(r)
  const d = await show(s, r.thread, 1)
  if (!("thread" in d)) {
    const gone = GONE.test(said(d))
    return { state: gone ? "failed" : "unknown", text: "", link: r.link, why: gone ? "The agent's messages are gone from its server." : short(d) }
  }
  const { status, link, updatedAt, pendingRequestCount, runCount } = d.thread
  const last = d.messages?.at(-1)
  const text = last?.role === "assistant" ? last.text : ""
  if (pendingRequestCount) return { state: "failed", text, link, runCount, updatedAt, why: "The agent waits for an answer to a question. Open the agent to give it." }
  // Without a question, "waiting" is a turn that waits for its own background work and goes on by itself.
  if (["running", "starting", "queued", "preparing", "waiting"].includes(status)) return { state: "busy", text, link, runCount, updatedAt }
  if (status !== "completed" && status !== "idle") {
    // A shortened JSON object cannot be parsed. Keep only the verdict and a bounded explanation.
    const error = d.error ? JSON.stringify(d.error) : ""
    return { state: "failed", text, link, runCount, updatedAt, providerLimited: LIMIT.test(error, serverModel(s, r.model)),
      why: error ? error.slice(0, 300) : `The agent ended with "${status}".` }
  }
  // A message that was just sent has not begun its turn yet.
  if (last?.role === "user" && Date.now() - Date.parse(updatedAt) < 60_000) return { state: "busy", text, link, runCount, updatedAt }
  return { state: "done", text, link, runCount, updatedAt }
}

export type Settled = { ok: boolean; why?: string }

/** Puts a finished thread out of the way in T3 Code. A running one stays. A missing thread counts as settled. */
export async function settle(r: Pick<Run, "server" | "thread"> & Partial<Run>, s?: Server): Promise<Settled> {
  try {
    const x = await cli(s ?? at(r), `"$T3" thread settle "$ID"`, { ID: r.thread }, "", 30_000)
    if (x.ok) return { ok: true }
    const why = short(x)
    if (GONE.test(said(x))) return { ok: true }
    console.warn(`The thread ${r.thread} on ${r.server} is not settled:`, why)
    return { ok: false, why }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    console.warn("Not settled:", why)
    return { ok: false, why }
  }
}

/** Brings a settled thread back in T3 Code. */
export async function unsettle(r: Pick<Run, "server" | "thread">): Promise<Settled> {
  try {
    const x = await cli(at(r), `"$T3" thread unsettle "$ID"`, { ID: r.thread }, "", 30_000)
    if (x.ok) return { ok: true }
    const why = short(x)
    console.warn(`The thread ${r.thread} on ${r.server} was not unsettled:`, why)
    return { ok: false, why }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    console.warn("Not unsettled:", why)
    return { ok: false, why }
  }
}

const STOP = "Stop now. The work was stopped by its owner. Do not go on with it, start nothing new, push nothing, and answer with one short sentence."
/** Timings for waiting on a stopped thread to settle; replaceable in trials. */
export const stopTiming = { pollMs: 10_000, waitMs: 30 * 60_000 }
/**
 * T3 Code's command line cannot end a running turn, and cannot settle a running thread. So the thread is told to
 * stop, which it reads when its present turn ends, and it is settled once it is quiet.
 */
export async function stop(r: Run, onSettled?: (res: Settled) => void): Promise<void> {
  try {
    const first = await look(r)
    if (first.state === "unknown") {
      onSettled?.({ ok: false, why: first.why ?? "The server did not answer." })
      return
    }
    if (first.state !== "busy") {
      const res = await settle(r)
      onSettled?.(res)
      return
    }
    await send(r, STOP)
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    if (GONE.test(why)) {
      onSettled?.({ ok: true })
      return
    }
    console.warn("Not stopped:", why)
    onSettled?.({ ok: false, why })
    return
  }
  void (async () => {
    try {
      for (const end = Date.now() + stopTiming.waitMs; Date.now() < end;) {
        await Bun.sleep(stopTiming.pollMs)
        const l = await look(r)
        if (l.state === "done" || l.state === "failed") {
          const res = await settle(r)
          onSettled?.(res)
          return
        }
      }
      onSettled?.({ ok: false, why: "The thread did not stop in time." })
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      console.warn("Not settled after the stop:", why)
      onSettled?.({ ok: false, why })
    }
  })()
}

/** What looks like a key. A parked commit goes to the repository, where a key must never land. */
const KEYS = "-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40}|(^|[^A-Za-z0-9_-])sk[-_](ant-|proj-|live_|svcacct-)?[A-Za-z0-9_-]{32}|xox[abpr]-[A-Za-z0-9-]{20}|AIza[0-9A-Za-z_-]{35}|tskey-[a-z]+-[A-Za-z0-9-]{16}|_authToken=[A-Za-z0-9+/=_-]{20}"

const PARKED_PREFIX = "refs/ichor/parked/"

const PARK = `export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=Ichor GIT_AUTHOR_EMAIL=ichor@localhost GIT_COMMITTER_NAME=Ichor GIT_COMMITTER_EMAIL=ichor@localhost
no() { echo "@no \${w##*/}: $1"; }
# With a pass of Ichor's relay, that one is the password, and the stored one of the machine is left alone.
helper='!f() { [ "$1" != get ] || printf "username=ichor\\npassword=%s\\n" "$PARK_TOKEN"; }; f'
upload() {
  [ -n "$PARK_TOKEN" ] || { git push "$@"; return; }
  git -c "credential.$ICHOR_ORIGIN.helper=" -c "credential.$ICHOR_ORIGIN.helper=$helper" push "$@"
}
park() {
  cd "$w" 2>/dev/null || return 0
  b=$(git symbolic-ref -q --short HEAD || git rev-parse --short HEAD)
  [ -z "$ONLY" ] || [ "$b" = "$ONLY" ] || return 0
  lost=$(git ls-files -o -i --exclude-standard -- ':(glob)**/.env*' ':(exclude,glob)**/node_modules/**' | while IFS= read -r f; do
    case "$f" in *.example|*.sample|*.template) continue ;; esac
    [ -s "$f" ] && ! cmp -s "$f" "$d/$f" && printf '%s ' "$f"
  done)
  [ -z "$lost" ] || { no "Git ignores \${lost}and it exists nowhere else"; return; }
  status=$(git status --porcelain) || { no "Git cannot read it"; return; }
  [ -n "$status" ] || [ -n "$(git rev-list -n 1 HEAD --not --remotes)" ] || return 0
  # An own index, so that neither the folder nor what is staged changes.
  t=$(mktemp -d)
  cp "$(git rev-parse --git-path index)" "$t/index" 2>/dev/null
  tree=$(GIT_INDEX_FILE="$t/index" git add -A && GIT_INDEX_FILE="$t/index" git write-tree)
  rm -f "$t/index" "$t/index.lock"; rmdir "$t" 2>/dev/null || true
  [ -n "$tree" ] || { no "Git could not put its files together"; return; }
  c=$(git rev-parse HEAD)
  [ "$tree" = "$(git rev-parse 'HEAD^{tree}')" ] || c=$(git commit-tree "$tree" -p HEAD -m "Parked by Ichor") || { no "Git could not commit"; return; }
  # Everything that the repository does not have yet, also from commits in between.
  bad=$(git -c core.quotePath=false rev-list --objects "$c" --not --remotes | while read -r oid path; do
    [ -n "$path" ] && [ "$(git cat-file -t "$oid")" = blob ] || continue
    case "\${path##*/}" in
      *.example|*.sample|*.template) ;;
      .env|.env.*|*.pem|*.key|*.p12|*.pfx|id_rsa|id_ed25519|.netrc|credentials.json) printf '%s ' "$path"; continue ;;
    esac
    git cat-file blob "$oid" | grep -aqE -e "$KEYS" && printf '%s ' "$path"
  done)
  [ -z "$bad" ] || { no "\${bad}looks like it holds a key"; return; }
  ref=$(printf '%s\\n' "$BRANCHES" | awk -v b="$b" '$1 == b { print $2; exit }')
  [ -n "$ref" ] || ref="${PARKED_PREFIX}$(printf %s "$b" | tr -c 'A-Za-z0-9_-' -)"
  out=$(upload -q -f origin "$c:$ref" 2>&1) || no "it could not be pushed: $(printf %s "$out" | tail -n 2 | tr '\\n' ' ')"
}
for d in "$HOME"/ichor/projects/*/; do
  d=\${d%/}
  [ -d "$d/.git" ] || continue
  exec 9>"$d.lock"; flock -w 60 9 || { echo "@no \${d##*/}: it is busy"; continue; }
  while IFS= read -r w; do
    [ "$w" = "$d" ] || (park) 9>&-
  done < <(git -C "$d" worktree list --porcelain | sed -n 's/^worktree //p')
  flock -u 9
done
echo @done`

/** A thread's id as a part of a ref name, where no colon may stand. */
const refName = (thread: string) => thread.replace(/[^A-Za-z0-9_-]/g, "-")
/** The Git ref where unfinished work of a run is parked. */
export const parkedRef = (r: Pick<Run, "thread">) => `${PARKED_PREFIX}${refName(r.thread)}`

type Pass = { origin: string; token: string }
/** Saves the uncommitted and unpushed work of every ichor worktree of a server, or only `only`'s, to refs/ichor/parked/<thread>. */
export async function park(s: Server, onlyOrPass?: Run | Pass, maybePass?: Pass): Promise<{ ok: boolean; why?: string }> {
  const only = onlyOrPass && "thread" in onlyOrPass ? onlyOrPass : undefined
  const pass = onlyOrPass && "token" in onlyOrPass ? onlyOrPass : maybePass
  if (only && !only.branch) return { ok: true }
  const runs = only
    ? [only]
    : [
        ...all("task").flatMap(t => [t.run, t.check]),
        ...all("quest").flatMap(q => [q.leader, q.judge]),
        ...all("project").flatMap(p => [p.god, p.memberGod]),
        ...all("routine").map(r => r.run),
      ]
  const branches = runs.filter((r): r is Run => !!r?.branch && (!!only || r.server === s.id)).sort((a, b) => b.started - a.started)
    .map(r => `${r.branch} ${parkedRef(r)}`).join("\n")
  const r = await run(s, PARK, { BRANCHES: branches.slice(0, 60_000), KEYS, ONLY: only?.branch ?? "", ICHOR_ORIGIN: pass?.origin ?? "", PARK_TOKEN: pass?.token ?? "" }, "", 300_000).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))
  const refused = r.out.split("\n").filter(l => l.startsWith("@no ")).map(l => l.slice(4))
  if (!/^@done$/m.test(r.out)) refused.push(`The server ${s.id} did not finish: ${short(r)}`)
  return refused.length ? { ok: false, why: refused.join("; ").slice(0, 600) } : { ok: true }
}

/**
 * Runs behind GIT in git() of quests.ts: finds unfinished work of an earlier try (PARKED ref and/or origin/OLD)
 * and pushes it to refs/heads/NEW. Prints `@from <commit>` or `@none`; on a merge conflict parked wins and OLD is named.
 */
export const PICKUP = `: "\${B:?}" "\${NEW:?}"
has_parked() {
  [ -n "\${PARKED:-}" ] || return 1
  printf '%s\\n' "$parked_ls" | awk -v r="$PARKED" '$2 == r { found=1 } END { exit !found }'
}
del_parked() {
  has_parked || return 0
  if ! git push -q origin --delete "$PARKED" 2>/dev/null; then
    parked_ls=$(git ls-remote origin -- "$PARKED")
    if has_parked; then
      echo "Could not remove $PARKED." >&2
      exit 1
    fi
  fi
}
parked_ls=
if [ -n "\${PARKED:-}" ]; then
  parked_ls=$(git ls-remote origin -- "$PARKED")
fi
old=
if [ -n "\${OLD:-}" ]; then
  old=$(git rev-parse -q --verify "refs/remotes/origin/$OLD" 2>/dev/null) || old=
fi
if commit=$(git rev-parse -q --verify "refs/remotes/origin/$NEW" 2>/dev/null); then
  del_parked
  if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$commit"; then
    echo "@conflict $OLD"
  fi
  echo "@from $commit"
  exit 0
fi
parked=
if has_parked; then
  git fetch -q origin "$PARKED"
  parked=$(git rev-parse FETCH_HEAD)
fi
if [ -n "$parked" ]; then
  if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$parked"; then
    git checkout -q --detach "$parked"
    if git merge -q --no-edit -m "Combine parked work with $OLD" "$old" >/dev/null 2>&1; then
      commit=$(git rev-parse HEAD)
    else
      git merge --abort 2>/dev/null || true
      commit="$parked"
      echo "@conflict $OLD"
    fi
  else
    commit="$parked"
  fi
elif [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "refs/remotes/origin/$B"; then
  commit="$old"
else
  echo "@none"
  exit 0
fi
git push -q origin "$commit:refs/heads/$NEW"
del_parked
echo "@from $commit"`

const PARKED_RE = PARKED_PREFIX.replaceAll("/", "\\/")
/** Script part for the end of a quest: deletes parked refs named in PARKED (whitespace-separated), ignoring missing ones. */
export const DROP_PARKED = `parked_want=$(printf '%s\\n' "\${PARKED:-}" | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^${PARKED_RE}[A-Za-z0-9_-]+$/ && !seen[$i]++) print $i }')
if [ -n "$parked_want" ]; then
  parked_have=$(git ls-remote origin -- $parked_want | awk -v want="$parked_want" 'BEGIN { n = split(want, a, /\\n/); for (i = 1; i <= n; i++) if (a[i] != "") ok[a[i]] = 1 } ok[$2] && !seen[$2]++ { print $2 }')
  [ -z "$parked_have" ] || git push -q origin --delete $parked_have
fi`

/** The JSON that a command printed, also when the login shell said something before it. */
function read(text: string, open = "{"): any {
  try { return JSON.parse(text) } catch {}
  const from = text.indexOf(`\n${open}`)
  try { return from < 0 ? undefined : JSON.parse(text.slice(from + 1)) } catch { return undefined }
}

/**
 * The last JSON object in an answer. Agents also show diffs and output in fences, and their JSON can hold fences in its
 * texts, so each place where an object can begin is tried from the end, up to each place where it can end.
 */
export function answer<T>(text: string): T | undefined {
  const object = (s: string) => { try { const v = JSON.parse(s); if (v && typeof v === "object" && !Array.isArray(v)) return v as T } catch {} }
  const whole = object(text.trim())
  if (whole) return whole
  // First what stands in a fence for JSON, then any line that begins with a brace.
  for (const begin of [/^[ \t]*```json[ \t]*\r?\n/gim, /^[ \t]*```[ \t]*\r?\n(?=\s*\{)/gm, /^(?=\{)/gm]) {
    const starts = [...text.matchAll(begin)].map(m => m.index + m[0].length).slice(-20).reverse()
    for (const from of starts) {
      const rest = text.slice(from), ends = [...rest.matchAll(/\}(?=\s*(```|$))/g)].map(m => m.index + 1).slice(0, 50)
      for (const to of ends) { const v = object(rest.slice(0, to)); if (v) return v }
    }
  }
  const from = text.indexOf("{")
  return from < 0 ? undefined : object(text.slice(from, text.lastIndexOf("}") + 1))
}
