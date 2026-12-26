/** Threads of T3 Code, on any server, over its own command line. */
import { forGods, worker } from "./server-role.ts"
import { isApprovalRequest } from "./pending.ts"
import { groupLine } from "./groups.ts"
import * as hear from "./hear.ts"
import { optionFor } from "./catalog.ts"
import { disabledForProject, LIMIT } from "./models.ts"
export { disabledForProject } from "./models.ts"
import { pickLevel, splitModel } from "./model-list.ts"
import { reserve, run, wave, type Ran } from "./servers.ts"
import { all } from "./store.ts"
import { tellShape } from "./shapes.ts"
import { STRUCTURE } from "./structure.ts"
import type { Leader, Project, Quest, Run, Server, Task } from "./types.ts"
import { rentedName } from "./rent-models.ts"

/**
 * After T3 Code updates itself, the `t3` of the PATH can be older than the running server and then refuses to work.
 * So the program of the running version is used, when it is there.
 */
export { DROP_PARKED, park, parkedRef, PICKUP } from "./park.ts"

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
function formatCliError(rawText: string, actual: string, selected: string) {
  const raw = rawText.trim()
  const display = raw.slice(0, 300) || "no word from it"
  if (disabledForProject.test(raw) && !disabledForProject.test(display)) return raw.slice(0, 300)
  if (actual === selected && raw.length <= 300) return display
  const limited = LIMIT.test(raw, actual)
  if (limited === LIMIT.test(display, selected)) return display
  return limited ? `${splitModel(selected).provider} usage limit reached` : `CLI error: ${display.slice(0, 289)}`
}

function cliError(r: Ran, actual: string, selected: string) {
  return formatCliError(r.err || r.out, actual, selected)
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
export async function ready(s: Server, p: Project, register = false) {
  const key = `${s.id} ${p.id}`
  if (register) known.delete(key)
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
const MULTI_QUESTION_REFUSAL_RE = /\bwaiting on (\d+) questions?\b/i
const SINGLE_QUESTION_REFUSAL_RE = /\bwaiting on a question\b/i

export type GoneKind = "agent" | "server"
export type RefusalKind = "approval" | "questions"

/** Structured failure from agent transport, lookup, or send boundaries. Absence of `gone` means disappearance was not established. */
export class AgentFailure extends Error {
  readonly gone?: GoneKind
  readonly refusal?: RefusalKind
  readonly questionCount?: number
  readonly diagnostic?: string
  constructor(
    message: string,
    opts?: { gone?: GoneKind; refusal?: RefusalKind; questionCount?: number; diagnostic?: string },
  ) {
    super(message)
    this.name = "AgentFailure"
    if (opts?.gone) this.gone = opts.gone
    if (opts?.refusal) this.refusal = opts.refusal
    if (typeof opts?.questionCount === "number" && Number.isFinite(opts.questionCount) && opts.questionCount > 0) {
      this.questionCount = Math.floor(opts.questionCount)
    }
    if (opts?.diagnostic) this.diagnostic = opts.diagnostic
  }
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err
  if (err instanceof Error) return err.message
  if (err && typeof err === "object") {
    try { return JSON.stringify(err) } catch {}
  }
  return err === undefined || err === null ? "" : String(err)
}

function classifySendError(raw: string, serverId: string): AgentFailure | undefined {
  if (!raw) return undefined
  if (GONE.test(raw)) return new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: raw.slice(0, 300) })
  if (isApprovalRefusal(raw)) {
    return new AgentFailure("The agent waits for a permission that Ichor cannot give.", {
      refusal: "approval",
      diagnostic: raw.slice(0, 300),
    })
  }
  const multi = MULTI_QUESTION_REFUSAL_RE.exec(raw)
  if (multi) {
    const count = Number(multi[1])
    if (Number.isFinite(count) && count > 1) {
      return new AgentFailure(`The agent waits on ${count} questions that Ichor cannot read.`, {
        refusal: "questions",
        questionCount: count,
        diagnostic: raw.slice(0, 300),
      })
    }
    return new AgentFailure("The agent waits for an answer that Ichor cannot read.", {
      refusal: "questions",
      questionCount: Number.isFinite(count) && count > 0 ? count : 1,
      diagnostic: raw.slice(0, 300),
    })
  }
  if (SINGLE_QUESTION_REFUSAL_RE.test(raw)) {
    return new AgentFailure("The agent waits for an answer that Ichor cannot read.", {
      refusal: "questions",
      questionCount: 1,
      diagnostic: raw.slice(0, 300),
    })
  }
  void serverId
  return undefined
}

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
  pendingQuestionRequestIds?: string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: string[] | null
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

function cleanErr(s, fallback) {
  const t = String(s || "").replace(/Bearer\\s+\\S+/gi, "Bearer [redacted]").replace(/[\\x00-\\x1f\\x7f]+/g, " ").trim();
  return (t || fallback).slice(0, 2000);
}

function toolResult(raw) {
  const rpc = parseMcp(raw);
  if (!rpc || typeof rpc !== "object") return [null, "bad_rpc", "ambiguous"];
  if (rpc.error != null) {
    const code = typeof rpc.error === "object" ? rpc.error.code : undefined;
    const kind = code === -32700 || code === -32600 || code === -32601 || code === -32602 ? "rejected" : "ambiguous";
    const msg = typeof rpc.error === "object" ? (rpc.error.message || JSON.stringify(rpc.error)) : String(rpc.error);
    return [null, cleanErr(msg, "rpc_error"), kind];
  }
  const res = rpc.result;
  if (!res || typeof res !== "object") return [null, "no_result", "ambiguous"];
  if (res.isError === true) {
    let txt = "";
    for (const item of Array.isArray(res.content) ? res.content : []) {
      if (item && typeof item === "object" && typeof item.text === "string") txt += item.text + " ";
    }
    return [null, cleanErr(txt, "tool_error"), "ambiguous"];
  }
  if (Array.isArray(res.content)) {
    for (const item of res.content) {
      if (item && typeof item === "object" && typeof item.text === "string") {
        try {
          const parsed = JSON.parse(item.text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return [parsed, null, null];
        } catch {}
      }
    }
  }
  return [res, null, null];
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
if (cmd === "final_err") {
  const f = path.join(tmp, "res.out");
  if (!fs.existsSync(f)) process.exit(0);
  const raw = fs.readFileSync(f, "utf8");
  const rpc = parseMcp(raw);
  if (rpc && rpc.error != null) {
    const msg = typeof rpc.error === "object" ? (rpc.error.message || JSON.stringify(rpc.error)) : String(rpc.error);
    console.log(cleanErr(msg, ""));
    process.exit(0);
  }
  console.log(cleanErr(raw, ""));
  process.exit(0);
}
if (cmd === "final_parse") {
  const req = readJson("req.json");
  const [data, err, kind] = toolResult(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
  if (err || !data) { console.log((kind === "rejected" ? "REJECTED " : "AMBIGUOUS ") + (err || "failed")); process.exit(1); }
  if (req.mode === "launch") {
    const th = data.thread && typeof data.thread === "object" ? data.thread : {};
    const tid = data.threadId || th.threadId || th.id || data.id || "";
    const link = data.link || th.link || "";
    if (!tid) { console.log("AMBIGUOUS no_thread_id"); process.exit(1); }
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
import json, os, re, sys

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

def clean_err(s, fallback=""):
    t = re.sub(r"Bearer\\s+\\S+", "Bearer [redacted]", str(s or ""), flags=re.I)
    t = re.sub(r"[\\x00-\\x1f\\x7f]+", " ", t).strip()
    return (t or fallback)[:2000]

def tool_result(raw):
    rpc = parse_mcp(raw)
    if not isinstance(rpc, dict):
        return None, "bad_rpc", "ambiguous"
    if "error" in rpc and rpc["error"] is not None:
        err = rpc["error"]
        code = err.get("code") if isinstance(err, dict) else None
        kind = "rejected" if code in (-32700, -32600, -32601, -32602) else "ambiguous"
        msg = (err.get("message") or json.dumps(err)) if isinstance(err, dict) else str(err)
        return None, clean_err(msg, "rpc_error"), kind
    res = rpc.get("result")
    if not isinstance(res, dict):
        return None, "no_result", "ambiguous"
    if res.get("isError") is True:
        txt = ""
        for item in res.get("content") or []:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                txt += item["text"] + " "
        return None, clean_err(txt, "tool_error"), "ambiguous"
    content = res.get("content")
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                try:
                    parsed = json.loads(item["text"])
                    if isinstance(parsed, dict):
                        return parsed, None, None
                except Exception:
                    pass
    return res, None, None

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

if cmd == "final_err":
    f = os.path.join(tmp, "res.out")
    if not os.path.exists(f):
        sys.exit(0)
    raw = open(f).read()
    rpc = parse_mcp(raw)
    if isinstance(rpc, dict) and rpc.get("error") is not None:
        err = rpc["error"]
        msg = (err.get("message") or json.dumps(err)) if isinstance(err, dict) else str(err)
        print(clean_err(msg, ""))
        sys.exit(0)
    print(clean_err(raw, ""))
    sys.exit(0)

if cmd == "final_parse":
    req = json.load(open(os.path.join(tmp, "req.json")))
    data, err, kind = tool_result(open(os.path.join(tmp, "res.out")).read())
    if err or not isinstance(data, dict):
        prefix = "REJECTED " if kind == "rejected" else "AMBIGUOUS "
        print(prefix + str(err or "failed"))
        sys.exit(1)
    if req["mode"] == "launch":
        th = data.get("thread") if isinstance(data.get("thread"), dict) else {}
        tid = data.get("threadId") or th.get("threadId") or th.get("id") or data.get("id") or ""
        link = data.get("link") or th.get("link") or ""
        if not tid:
            print("AMBIGUOUS no_thread_id")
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
  rm -f "$tmp/res.out" "$tmp/res.hdr" "$tmp/res.code"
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

helper final_req "$tmp" "$project_id" || { echo "@err req"; exit 1; }
if ! mcp_post "$tmp/body.json"; then
  code=$(cat "$tmp/res.code" 2>/dev/null || echo "")
  detail=$(helper final_err "$tmp" 2>/dev/null || true)
  case "$code" in
    400|401|403|404|405|413|415|422)
      printf '@err rejected http=%s %s\\n' "$code" "$detail" ;;
    *)
      printf '@err ambiguous http=%s %s\\n' "\${code:-0}" "$detail" ;;
  esac
  exit 1
fi
if ! final_out=$(helper final_parse "$tmp"); then
  case "$final_out" in
    "REJECTED "*) printf '@err rejected %s\\n' "\${final_out#REJECTED }" ;;
    "AMBIGUOUS "*) printf '@err ambiguous %s\\n' "\${final_out#AMBIGUOUS }" ;;
    *) echo "@err ambiguous $mode" ;;
  esac
  exit 1
fi
printf '@ichor-mcp-ok %s\\n' "$final_out"
`

const PRE_SEND_ERRS = new Set(["tmp", "nort", "auth", "url", "init", "noproject", "missing", "prepare", "upload", "req"])

type McpSoundResult =
  | { ok: true; threadId?: string; link?: string }
  | { ok: false; err: string; rawErr: string; preSend: boolean; rejected: boolean; noProject?: boolean }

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
  const preSend = PRE_SEND_ERRS.has(errTag)
  const rejected = errTag === "rejected"
  let rawErr = errLine ? `sound ${errLine}` : short(r)
  let err = rawErr
  if (errLine && (rejected || errTag === "ambiguous")) {
    const rest = errLine.slice(errTag.length).trim()
    const httpMatch = /^http=(\d{1,3})(?:\s+(.*))?$/.exec(rest)
    if (httpMatch) {
      const code = httpMatch[1]!
      const body = (httpMatch[2] ?? "").trim()
      rawErr = body || `HTTP ${code}`
      err = body || `sound HTTP ${code}`
    } else {
      rawErr = rest || `sound ${errTag}`
      err = rawErr
    }
  }
  return {
    ok: false,
    err,
    rawErr,
    preSend,
    rejected,
    noProject: errTag === "noproject",
  }
}

const options = `set --; [ -z "$OPT_VAL" ] || set -- --option "$OPT_ID=$OPT_VAL"`

export async function start(s: Server, p: Project, x: { title: string; message: string; model: string; base: string; branch: string; sound?: SoundSendOptions }): Promise<Run> {
  const review = /^\[Q\d+\]\[ANGEL R\d+\]/.test(x.title)
  if ((x.title.startsWith("[GOD] ") || review) ? !forGods(s) : !worker(s)) throw new Error(`This thread cannot run on ${s.id}.`)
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
          try {
            const suffix = fresh ? "" : OLD_COPY
            const soundOpt = x.sound?.attachments.length
              ? {
                  ...x.sound,
                  ...(x.sound.fallbackMessage !== undefined && { fallbackMessage: x.sound.fallbackMessage + suffix }),
                  ...(x.sound.buildFallback && { buildFallback: async () => (await x.sound!.buildFallback!()) + suffix }),
                }
              : undefined
            await send(run, x.message + suffix, { god: true }, soundOpt)
            const d = await show(s, old.threadId)
            return { ...run, branch: ("thread" in d && d.thread.branch) || x.branch }
          } catch (e) {
            if (e instanceof Asking) {
              void stop(run).catch(() => {})
              replaceOld = old
            } else throw e
          }
        } else {
          console.warn("The God starts a new thread for its new model:", c.ok ? "configure did not take effect" : short(c))
          replaceOld = old
        }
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
      const err = cliError(r, there, x.model)
      return { err, retryable: !disabledForProject.test(said(r)) && !LIMIT.test(err, x.model) && passing.test(said(r)), noProject: /no t3 code project/i.test(said(r)) }
    }

    const actualModel = there
    const hasSound = !!x.sound?.attachments.length
    let fallback: string | undefined
    let ambiguous = false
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
      if (there === null && !ambiguous) {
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
          if (res.ok) {
            why = "sound launch returned no thread"
            ambiguous = true
          } else {
            why = res.preSend ? res.err : formatCliError(res.rawErr, actualModel, x.model)
          }
          if (!res.ok && res.noProject) {
            known.delete(`${s.id} ${p.id}`)
            await ready(s, p)
          } else {
            if (!res.ok && !res.preSend && !res.rejected) ambiguous = true
            // Confirm the message did NOT arrive before ever falling back to words.
            const after = await started(s, p, x.title, x.branch, replaceOld?.threadId)
            if (after) return finish(made(after.thread, after.link))
            if (disabledForProject.test(res.ok ? why : res.rawErr) || LIMIT.test(why, x.model)) break
            if (after === null && !ambiguous) {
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
  if (!worker(s)) throw new Error("Hearing probes need a worker.")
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

const serverOf = (r: Pick<Run, "server">) => all("server").find(s => s.id === r.server)
const at = (r: Pick<Run, "server">) => {
  const s = serverOf(r)
  if (!s) throw new AgentFailure(`The server ${r.server} is gone.`, { gone: "server" })
  return s
}

const APPROVAL_REFUSAL_RE = /\b(?:permission\s+approval|waiting on a permission|approval\s+request|permission\s+request)\b/i

export type PendingMeta = {
  pendingRequestCount?: number
  pendingQuestionRequestIds?: readonly string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: readonly string[] | null
  pendingRequests?: readonly unknown[]
  approval?: boolean
}

/**
 * True only when thread metadata positively confirms a permission approval (not merely missing question IDs).
 * Confirmed by: explicit approval flag/count/IDs, a pendingRequests entry matching isApprovalRequest,
 * or non-empty pendingQuestionRequestIds that account for fewer requests than pendingRequestCount.
 */
export function isConfirmedApproval(meta: PendingMeta): boolean {
  if (meta.approval === true) return true
  if (typeof meta.pendingApprovalCount === "number" && meta.pendingApprovalCount > 0) return true
  if (Array.isArray(meta.pendingApprovalRequestIds) && meta.pendingApprovalRequestIds.some(x => typeof x === "string" && x.trim().length > 0)) return true
  if (Array.isArray(meta.pendingRequests) && meta.pendingRequests.some(isApprovalRequest)) return true
  const qIds = Array.isArray(meta.pendingQuestionRequestIds)
    ? meta.pendingQuestionRequestIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : []
  return qIds.length > 0 && (meta.pendingRequestCount ?? 0) > qIds.length
}

/** True when a `t3 thread send` error message says the thread waits on a permission approval. */
export function isApprovalRefusal(err: string): boolean {
  return APPROVAL_REFUSAL_RE.test(err)
}

/** Thrown by send() when the target thread has a pending request and the caller did not opt in with answers: true. */
export class Asking extends Error {
  readonly pendingRequestCount: number
  readonly pendingQuestionRequestIds: string[]
  readonly pendingRequests?: unknown[]
  readonly approval?: boolean
  constructor(pendingRequestCount: number, pendingQuestionRequestIds: string[] = [], pendingRequests?: unknown[], approval?: boolean) {
    super("The thread waits for an answer to a question.")
    this.name = "Asking"
    this.pendingRequestCount = pendingRequestCount
    this.pendingQuestionRequestIds = pendingQuestionRequestIds
    if (pendingRequests?.length) this.pendingRequests = pendingRequests
    if (approval) this.approval = true
  }
}

export class SendCancelled extends Error {
  constructor(message = "Send cancelled by guard.") {
    super(message)
    this.name = "SendCancelled"
  }
}

export type SendOpts = {
  god?: boolean
  /** Only callers that answer a pending question (answer delivery, ASK_TOOL, STOP) may pass true. */
  answers?: boolean
  /** Optional local-only guard invoked after show and before each MCP sound or CLI dispatch including retries, with fresh runCount when known. */
  guard?: (curCount?: number) => boolean | Promise<boolean>
}

function pendingInfo(t: ShownThread) {
  const curPending = t.pendingRequestCount ?? 0
  const curQIds = Array.isArray(t.pendingQuestionRequestIds)
    ? t.pendingQuestionRequestIds.filter((x): x is string => typeof x === "string")
    : []
  return { curPending, curQIds }
}

function didArrive(
  t: ShownThread,
  before: number | undefined,
  beforePending: number | undefined,
  beforeQIds: string[] | undefined,
): boolean {
  const curCount = t.runCount ?? 0
  // One more turn than before: the message of a try without an answer did arrive.
  if (before !== undefined && curCount > before) return true
  // A pending question disappeared after a failed try: do not send again (it would start a new turn).
  if (beforePending !== undefined && beforePending > 0) {
    const { curPending, curQIds } = pendingInfo(t)
    const idsGone = beforeQIds?.length ? beforeQIds.some(id => !curQIds.includes(id)) : false
    if (curPending < beforePending || idsGone) return true
  }
  return false
}

function throwIfAsking(t: ShownThread, answers: boolean) {
  const { curPending, curQIds } = pendingInfo(t)
  if (curPending > 0 && !answers) {
    const curReqs = Array.isArray(t.pendingRequests) && t.pendingRequests.length
      ? t.pendingRequests
      : undefined
    const curApproval = isConfirmedApproval({
      pendingRequestCount: curPending,
      pendingQuestionRequestIds: curQIds,
      pendingApprovalCount: t.pendingApprovalCount,
      pendingApprovalRequestIds: t.pendingApprovalRequestIds,
      pendingRequests: curReqs,
    })
    throw new Asking(curPending, curQIds, curReqs, curApproval)
  }
}

function freshRunCount(t: ShownThread): number | undefined {
  return typeof t.runCount === "number" && Number.isFinite(t.runCount) ? t.runCount : undefined
}

function sendLimitFailure(r: Run, diag: string): AgentFailure {
  // Only surface the normalized limit signal. Provider details stay private.
  if (diag && LIMIT.test(diag, r.model)) {
    return new AgentFailure(`The server ${r.server} did not take the message: ${splitModel(r.model).provider} usage limit reached`, { diagnostic: diag })
  }
  return new AgentFailure(`The server ${r.server} did not take the message.`, { diagnostic: diag })
}

async function sendCli(
  r: Run,
  text: string,
  s: Server,
  answers: boolean,
  initialBefore?: number,
  guard?: (curCount?: number) => boolean | Promise<boolean>,
  initialPending?: number,
  initialQIds?: string[],
) {
  fits(text)
  let before = initialBefore
  let beforePending = initialPending
  let beforeQIds = initialQIds
  let diag = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread)
    if ("thread" in d) {
      if (didArrive(d.thread, before, beforePending, beforeQIds)) return hear.unsure(r)
      throwIfAsking(d.thread, answers)
      if (guard && !(await guard(freshRunCount(d.thread)))) throw new SendCancelled()
      const { curPending, curQIds } = pendingInfo(d.thread)
      before ??= d.thread.runCount ?? 0
      beforePending ??= curPending
      beforeQIds ??= curQIds
      const x = await cli(s, `"$T3" thread send "$ID" - --json`, { ID: r.thread }, text)
      if (x.ok) return hear.unsure(r)
      const raw = said(x)
      const typed = classifySendError(raw, r.server)
      if (typed) throw typed
      diag = cliError(x, serverModel(s, r.model), r.model)
      if (disabledForProject.test(raw) || LIMIT.test(diag, r.model) || !passing.test(raw)) break
    } else {
      const raw = said(d)
      if (GONE.test(raw)) throw new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: raw.slice(0, 300) })
      diag = short(d)
      if (!passing.test(raw)) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  throw sendLimitFailure(r, diag)
}

export type Look = {
  providerLimited?: boolean
  state: "busy" | "done" | "failed" | "unknown" | "asks"
  text: string
  link: string
  why?: string
  /** Raw provider error/limit detail kept for internal limit/reset checks; never shown directly to owners. */
  diagnostic?: string
  runCount?: number
  updatedAt?: string
  pendingRequestCount?: number
  pendingQuestionRequestIds?: string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: string[] | null
  pendingRequests?: unknown[]
  approval?: boolean
  gone?: GoneKind
}
/** Gives a thread its next message. A busy thread gets it as its next turn. Carries sound attachments over MCP when given, falling back to words over CLI only after confirming the message did not arrive. */
export async function send(r: Run, text: string, sOrOpts?: Server | SendOpts, extra?: SoundSendOptions | SendOpts) {
  const s = sOrOpts && "id" in sOrOpts ? sOrOpts : at(r)
  const opts = sOrOpts && !("id" in sOrOpts) ? sOrOpts : extra && !("attachments" in extra) ? extra : undefined
  const sound = extra && "attachments" in extra ? extra : undefined
  const review = /^ichor\/q\d+-judge-\d+$/.test(r.branch ?? "")
  if (text !== STOP && ((opts?.god || review) ? !forGods(s) : !worker(s))) {
    throw new Error(`This conversation cannot continue on ${s.id}.`)
  }
  const plain = text
  text = tellShape(text)
  if (!sound?.attachments.length) return sendCli(r, text, s, !!opts?.answers, undefined, opts?.guard)
  fits(text)
  const answers = !!opts?.answers
  const actual = serverModel(s, r.model)
  const clientRequestId = `ichor-send-${crypto.randomUUID()}`
  let before: number | undefined
  let beforePending: number | undefined
  let beforeQIds: string[] | undefined
  let ambiguous = false
  let diag = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread)
    if ("thread" in d) {
      if (didArrive(d.thread, before, beforePending, beforeQIds)) return hear.unsure(r)
      if (!ambiguous) {
        throwIfAsking(d.thread, answers)
        if (opts?.guard && !(await opts.guard(freshRunCount(d.thread)))) throw new SendCancelled()
        const { curPending, curQIds } = pendingInfo(d.thread)
        before ??= d.thread.runCount ?? 0
        beforePending ??= curPending
        beforeQIds ??= curQIds
        const res = await runMcpSound(s, {}, {
          mode: "send",
          threadId: r.thread,
          message: text,
          clientRequestId,
          attachments: sanitizeAttachments(sound.attachments),
        }, 180_000)
        if (res.ok) return hear.unsure(r)
        const typedRes = classifySendError(res.rawErr, r.server)
        diag = formatCliError(res.rawErr, actual, r.model)
        const blocked = disabledForProject.test(res.rawErr) || LIMIT.test(diag, r.model)
        if (!res.preSend && !res.rejected) ambiguous = true
        // Before falling back or reporting failure, check whether the message arrived on T3.
        const check = await show(s, r.thread)
        if ("thread" in check) {
          if (didArrive(check.thread, before, beforePending, beforeQIds)) return hear.unsure(r)
          if (typedRes) throw typedRes
          if (blocked) break
          if (res.preSend || res.rejected) {
            // Confirmed not arrived: fall back to sending words via the old CLI route.
            const fb = tellShape(sound.buildFallback ? await sound.buildFallback() : (sound.fallbackMessage ?? plain))
            sound.onFallback?.("Could not send sound; sent words instead")
            return sendCli(r, fb, s, answers, before, opts?.guard, beforePending, beforeQIds)
          }
        } else {
          const rawCheck = said(check)
          if (GONE.test(rawCheck)) throw new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: rawCheck.slice(0, 300) })
          if (typedRes) throw typedRes
          if (blocked) break
          // Cannot confirm whether the message arrived; retry checking rather than sending twice.
          if (!ambiguous) diag = short(check)
          if (!passing.test(rawCheck)) break
        }
      }
    } else {
      const raw = said(d)
      if (GONE.test(raw)) throw new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: raw.slice(0, 300) })
      if (!ambiguous) diag = short(d)
      if (!passing.test(raw)) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  throw sendLimitFailure(r, diag)
}


/** What the server has said by itself, when it can be believed, else a real look at the thread. */
export async function look(r: Run, fresh = false): Promise<Look> {
  if (!serverOf(r)) return { state: "failed", text: "", link: r.link, gone: "server", why: `The server ${r.server} is gone.` }
  const h = !fresh && r.link ? hear.heard(r) : undefined
  if (h) return { state: h.state as "busy" | "done", text: h.state === "done" ? h.text! : "", link: r.link, runCount: h.runs }
  const before = hear.word(r), real = await reallyLook(r)
  hear.compare(r, before, real)
  return real
}

async function reallyLook(r: Run): Promise<Look> {
  const s = serverOf(r)
  if (!s) return { state: "failed", text: "", link: r.link, gone: "server", why: `The server ${r.server} is gone.` }
  const d = await show(s, r.thread, 1)
  if (!("thread" in d)) {
    const raw = said(d)
    const gone = GONE.test(raw)
    return gone
      ? { state: "failed", text: "", link: r.link, gone: "agent", why: "The agent is gone.", diagnostic: raw.slice(0, 300) }
      : { state: "unknown", text: "", link: r.link, why: `The server ${r.server} did not answer.`, diagnostic: short(d) }
  }
  const { status, link, updatedAt, pendingRequestCount, pendingQuestionRequestIds, pendingRequests, runCount } = d.thread
  const last = d.messages?.at(-1)
  const text = last?.role === "assistant" ? last.text : ""
  if (pendingRequestCount) {
    const qIds = Array.isArray(pendingQuestionRequestIds) ? pendingQuestionRequestIds.filter((x): x is string => typeof x === "string") : []
    const approval = isConfirmedApproval({
      pendingRequestCount,
      pendingQuestionRequestIds: qIds,
      pendingApprovalCount: d.thread.pendingApprovalCount,
      pendingApprovalRequestIds: d.thread.pendingApprovalRequestIds,
      pendingRequests,
    })
    return {
      state: "asks",
      text,
      link,
      runCount,
      updatedAt,
      pendingRequestCount,
      pendingQuestionRequestIds: qIds,
      ...(Array.isArray(pendingRequests) && pendingRequests.length ? { pendingRequests } : {}),
      ...(approval ? { approval: true } : {}),
      why: approval
        ? "The agent waits for a permission that Ichor cannot give."
        : "The agent waits for an answer that Ichor cannot read.",
    }
  }
  // Without a question, "waiting" is a turn that waits for its own background work and goes on by itself.
  if (["running", "starting", "queued", "preparing", "waiting"].includes(status)) return { state: "busy", text, link, runCount, updatedAt }
  if (status !== "completed" && status !== "idle") {
    const rawErr = errorText(d.error)
    if (GONE.test(rawErr)) {
      return { state: "failed", text, link, runCount, updatedAt, gone: "agent", why: "The agent is gone.", diagnostic: rawErr.slice(0, 300) }
    }
    const diag = rawErr ? rawErr.slice(0, 300) : undefined
    const providerLimited = LIMIT.test(rawErr, serverModel(s, r.model))
    const why = providerLimited
      ? "The model reached its limit."
      : rawErr
        ? "The agent failed."
        : `The agent ended with "${status}".`
    return { state: "failed", text, link, runCount, updatedAt, providerLimited, why, ...(diag && { diagnostic: diag }) }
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
    const canSend = first.state === "busy"
      || (first.state === "asks" && first.pendingRequestCount === 1 && !first.approval)
    if (!canSend) {
      const res = await settle(r)
      onSettled?.(res)
      return
    }
    await send(r, STOP, { answers: true })
  } catch (e) {
    if (e instanceof AgentFailure && e.gone === "agent") {
      onSettled?.({ ok: true })
      return
    }
    const why = e instanceof Error ? e.message : String(e)
    console.warn("Not stopped:", why)
    onSettled?.({ ok: false, why })
    return
  }
  void (async () => {
    try {
      for (const end = Date.now() + stopTiming.waitMs; Date.now() < end;) {
        await Bun.sleep(stopTiming.pollMs)
        const l = await look(r)
        if (l.state === "done" || l.state === "failed" || l.state === "asks") {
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
