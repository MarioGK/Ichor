/**
 * End-to-end and unit tests for Quest 38 (voice messages sent as sound where the model hears it,
 * words otherwise):
 * - Maker table, T3 cache reading (slug + supportsAudioInput only), real probe with committed WAV
 * - Pure routing (heard, not heard, T3 true + real not, too large, wrong type, per-message caps)
 * - Exact bytes (SHA-256) + machine transcript reaching a hearing model over MCP/upload
 * - Words-only CLI route for non-hearing models and T3-true/probe-failed models
 * - Failing upload falls back with exactly ONE message delivered (start & send) and recording kept
 * - Lost response after send/launch does NOT send twice
 * - Wait for late words (Media.hearing) and its timeout end
 * - 30 MB WAV cut into <24 MB pieces at quiet places, transcribed in order and joined with seam.ts
 * - POST /media/<id>/words piece upload (auth, sender-only, retryable failed piece, ordered join)
 * - Media metadata (seconds, peaks, voice, words, hearing), Message.went, search over Media.words,
 *   member/guest scoping (only their Gods, no server names or raw errors, owner-only model.hear)
 * - Every MCP token revoked and absent from curl argv, hearing.json, and logs.
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"
import { started } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex")

// Re-exec in an isolated child process with throwaway HOME, ICHOR_HOME, T3CODE_HOME and wrapped curl/t3.
const root = process.env.ICHOR_SOUND_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-sound-test-")
  const binDir = `${tmp}/bin`
  mkdirSync(binDir, { recursive: true })
  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: `${binDir}:${process.env.PATH!}`,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor-home`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      ICHOR_SOUND_TEST_ROOT: tmp,
      ICHOR_MCP_SOUND_PROOF: process.env.ICHOR_MCP_SOUND_PROOF ?? "",
      __NIXOS_SET_ENVIRONMENT_DONE: "1",
      ...(process.env.USER ? { USER: process.env.USER } : {}),
    },
  })
  let code = 1
  try { code = await child.exited } finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  process.exit(code)
}

const binDir = `${root}/bin`
const ichorHome = process.env.ICHOR_HOME!
const t3Home = process.env.T3CODE_HOME!
mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
mkdirSync(`${t3Home}/userdata`, { recursive: true, mode: 0o700 })
mkdirSync(`${t3Home}/caches`, { recursive: true, mode: 0o700 })

const curlArgsLog = `${root}/curl-argv.log`
const TOKEN_PREFIX = "secret-sound-tok-"
const STT_SECRET = "stt-secret-key-999-xyz"

// Wrap real curl so we prove no bearer token ever enters argv.
const cleanPath = process.env.PATH!.split(":").filter(p => p !== binDir).join(":")
const realCurl = Bun.spawnSync(["bash", "-c", `PATH="${cleanPath}" command -v curl`], { stdout: "pipe" }).stdout.toString().trim()
need(realCurl, "curl must be available on PATH.")
writeFileSync(`${binDir}/curl`, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${curlArgsLog}"
for arg in "$@"; do
  if [[ "$arg" == @*/body.json ]] && grep -q '"id":500' "\${arg#@}"; then
    if [[ "$FAULT" == timeout ]]; then exec "${realCurl}" "$@" -m 0.5; fi
    if [[ "$FAULT" == interrupt ]]; then
      "${realCurl}" "$@" >/dev/null || exit 1
      kill -TERM "$SOUND_PID"
      exit 1
    fi
  fi
done
exec "${realCurl}" "$@"
`)
chmodSync(`${binDir}/curl`, 0o755)
writeFileSync(`${binDir}/bun`, `#!/usr/bin/env bash\nexec "${process.execPath}" "$@"\n`)
chmodSync(`${binDir}/bun`, 0o755)
writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Sound Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")

// Seed T3 server runtime version and provider caches (including antigravity/claude with supportsAudioInput: true!).
writeFileSync(`${t3Home}/userdata/server-runtime.json`, JSON.stringify({ serverVersion: "0.1.18-test.1" }))
writeFileSync(`${t3Home}/caches/antigravity.json`, JSON.stringify({
  instanceId: "antigravity",
  auth: { email: "private-must-not-leak@example.invalid" },
  models: [
    { slug: "gemini-4-neon", name: "Gemini Neon", supportsAudioInput: true },
    { slug: "claude-opus-5-5", name: "Claude Opus 5.5", supportsAudioInput: true },
  ],
}))
writeFileSync(`${t3Home}/caches/claudeAgent.json`, JSON.stringify({
  instanceId: "claudeAgent",
  auth: { email: "private-must-not-leak@example.invalid" },
  models: [
    { slug: "claude-opus-5-6", name: "Claude Opus 5.6" },
  ],
}))

// --- Fake T3 control + MCP + Upload HTTP server ---

type FakeThread = {
  threadId: string
  projectId: string
  title: string
  branch: string
  model: string
  provider: string
  status: string
  error?: string
  link: string
  runCount: number
  settled: boolean
  messages: { role: string; text: string; attachments?: { id: string; name: string; mimeType: string; sizeBytes: number }[] }[]
}

const focused = process.env.ICHOR_MCP_SOUND_PROOF === "1"
const fault = {
  kind: "", hidden: "", remaining: 0, reads: 0, leaks: 0, timeouts: 0,
  requests: [] as string[], scopes: [] as string[][],
}
function hideAccepted(id: string) {
  fault.hidden = id
  fault.remaining = fault.kind === "unknown" ? 100 : 2
  fault.reads = 0
}
function stale(id: string) {
  if (fault.hidden !== id) return false
  fault.reads++
  return fault.remaining-- > 0
}

const t3State = {
  sessions: new Map<string, string>(), // sessionId -> token
  issuedTokens: [] as string[],
  revokedSessions: [] as string[],
  projects: new Map<string, { id: string; title: string; workspaceRoot: string }>(),
  threads: new Map<string, FakeThread>(),
  uploads: new Map<string, { name: string; mimeType: string; sizeBytes: number; bytes?: Uint8Array; sha256?: string }>(),
  settledIds: [] as string[],
  failUpload: false,
  failFirstWordsStart: false,
  dropSendResponseAfterAccept: false,
  dropLaunchResponseAfterAccept: false,
  probeReplyForModel: new Map<string, { status?: string; text: string; error?: string }>(),
  cliError: "",
  cliStarts: 0,
  cliSends: 0,
  mcpLaunches: 0,
  mcpSends: 0,
  nextId: 1,
}

const controlServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(r) {
    const url = new URL(r.url)
    const p = url.pathname

    if (p === "/session/issue") {
      fault.scopes.push((await r.json() as { args: string[] }).args)
      const sid = `ses-${t3State.nextId++}`
      const tok = `${TOKEN_PREFIX}${crypto.randomUUID()}`
      t3State.sessions.set(sid, tok)
      t3State.issuedTokens.push(tok)
      return Response.json({ sessionId: sid, token: tok })
    }
    if (p === "/session/revoke") {
      const body = await r.json() as { sessionId?: string }
      if (body.sessionId) {
        t3State.sessions.delete(body.sessionId)
        t3State.revokedSessions.push(body.sessionId)
      }
      return Response.json({ ok: true })
    }
    if (p === "/project/add") {
      const body = await r.json() as { path: string; title: string }
      for (const existing of t3State.projects.values()) {
        if (existing.workspaceRoot === body.path) return new Response("ProjectAlreadyExists", { status: 409 })
      }
      const id = `proj-${t3State.nextId++}`
      t3State.projects.set(id, { id, title: body.title, workspaceRoot: body.path })
      return Response.json({ id })
    }
    if (p === "/thread/list") {
      const body = await r.json() as { path: string }
      const proj = [...t3State.projects.values()].find(x => x.workspaceRoot === body.path)
      const list = [...t3State.threads.values()]
        .filter(t => proj && t.projectId === proj.id && !stale(t.threadId))
        .map(t => ({ threadId: t.threadId, title: t.title, status: t.status, link: t.link, updatedAt: new Date().toISOString(), settled: t.settled }))
      return Response.json(list)
    }
    if (p === "/thread/show") {
      const body = await r.json() as { id: string; messages?: number }
      const th = t3State.threads.get(body.id)
      if (!th) return new Response("thread was not found", { status: 404 })
      const delayed = !!body.messages && stale(body.id)
      if (delayed && fault.reads === 1) return new Response("connection reset", { status: 503 })
      const visible = delayed ? th.messages.slice(0, -2) : th.messages
      const msgs = body.messages ? visible.slice(-body.messages) : []
      return Response.json({
        thread: {
          status: th.status,
          link: th.link,
          branch: th.branch,
          updatedAt: new Date().toISOString(),
          runCount: th.runCount - Number(delayed),
        },
        messages: msgs,
        error: th.error,
      })
    }
    if (p === "/thread/start") {
      const body = await r.json() as { path: string; title: string; provider: string; model: string; branch: string; message: string }
      t3State.cliStarts++
      if (t3State.cliError) return new Response(t3State.cliError, { status: 429 })
      if (t3State.failFirstWordsStart) {
        t3State.failFirstWordsStart = false
        t3State.failUpload = false
        return new Response("No T3 Code project for path", { status: 404 })
      }
      const proj = [...t3State.projects.values()].find(x => x.workspaceRoot === body.path)
      if (!proj) return new Response("No T3 Code project for path", { status: 404 })
      const threadId = `th-cli-${t3State.nextId++}`
      const th: FakeThread = {
        threadId,
        projectId: proj.id,
        title: body.title,
        branch: body.branch,
        provider: body.provider,
        model: body.model,
        status: "completed",
        link: `http://127.0.0.1/threads/${threadId}`,
        runCount: 1,
        settled: false,
        messages: [{ role: "user", text: body.message }, { role: "assistant", text: "ok" }],
      }
      t3State.threads.set(threadId, th)
      if (fault.kind === "words-drop") {
        hideAccepted(threadId)
        return new Response("connection reset", { status: 502 })
      }
      return Response.json({ threadId })
    }
    if (p === "/thread/send") {
      const body = await r.json() as { id: string; message: string }
      t3State.cliSends++
      if (t3State.cliError) return new Response(t3State.cliError, { status: 429 })
      const th = t3State.threads.get(body.id)
      if (!th) return new Response("thread was not found", { status: 404 })
      th.runCount++
      th.messages.push({ role: "user", text: body.message }, { role: "assistant", text: "ok" })
      if (fault.kind === "words-drop") {
        hideAccepted(th.threadId)
        return new Response("connection reset", { status: 502 })
      }
      return Response.json({ ok: true })
    }
    if (p === "/thread/configure") {
      const body = await r.json() as { id: string; provider?: string; model?: string }
      const th = t3State.threads.get(body.id)
      if (!th) return new Response("thread was not found", { status: 404 })
      if (body.provider) th.provider = body.provider
      if (body.model) th.model = body.model
      return Response.json({ instanceId: th.provider, model: th.model, options: [] })
    }
    if (p === "/thread/settle") {
      const body = await r.json() as { id: string }
      const th = t3State.threads.get(body.id)
      if (th) th.settled = true
      t3State.settledIds.push(body.id)
      return Response.json({ ok: true })
    }

    // Authenticated upload endpoint
    if (p.startsWith("/upload/")) {
      const auth = r.headers.get("authorization") ?? ""
      const validTok = [...t3State.sessions.values()].some(tok => auth === `Bearer ${tok}`)
      if (!validTok) return new Response("unauthorized", { status: 401 })
      if (fault.kind === "redirect") return Response.redirect(process.env.SOUND_SINK!, 307)
      if (t3State.failUpload) return new Response("upload failed", { status: 500 })
      const aid = p.slice("/upload/".length)
      const slot = t3State.uploads.get(aid)
      if (!slot) return new Response("missing upload", { status: 404 })
      const bytes = new Uint8Array(await r.arrayBuffer())
      slot.bytes = bytes
      slot.sha256 = sha256(bytes)
      return Response.json({ ok: true, id: aid, sizeBytes: bytes.byteLength })
    }

    // Authenticated MCP endpoint
    if (p === "/mcp") {
      const auth = r.headers.get("authorization") ?? ""
      const validTok = [...t3State.sessions.values()].some(tok => auth === `Bearer ${tok}`)
      if (!validTok) return new Response("unauthorized", { status: 401 })
      const rpc = await r.json() as { id?: number; method?: string; params?: Record<string, unknown> }
      if (rpc.method === "initialize") {
        if (fault.kind === "bad-init") return Response.json({ jsonrpc: "2.0", id: 2, result: { protocolVersion: "2025-06-18", capabilities: {} } })
        return Response.json(
          { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: {} } },
          { headers: { "mcp-session-id": "mcp-ses-1" } },
        )
      }
      if (rpc.method === "notifications/initialized") return new Response("", { status: 202 })
      if (rpc.method === "tools/call") {
        if (r.headers.get("mcp-session-id") !== "mcp-ses-1") return new Response("", { status: 401 })
        const name = String(rpc.params?.name ?? "")
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>
        const wrap = (obj: unknown) => {
          if (fault.kind === "sse") {
            const other = 'data: {"jsonrpc":"2.0","id":999,"result":{"structuredContent":{"threadId":"wrong"}}}'
            const reply = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: obj } })
            return new Response([other, "data: " + reply.replace(",", ",\ndata: "), other, ""].join("\n\n"), { headers: { "content-type": "text/event-stream" } })
          }
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify(obj) }] },
          })
        }

        if (name === "t3_project_list") {
          if (focused && !args.cursor) return wrap({ projects: [], nextCursor: 50 })
          return wrap({ projects: [...t3State.projects.values()] })
        }
        if (name === "t3_attachment_prepare_upload") {
          const up = args.upload as { name: string; mimeType: string; sizeBytes: number }
          const attachmentId = `att-${t3State.nextId++}`
          t3State.uploads.set(attachmentId, { name: up.name, mimeType: up.mimeType, sizeBytes: up.sizeBytes })
          if (fault.kind === "origin") return wrap({ attachmentId, uploadUrl: process.env.SOUND_SINK })
          if (fault.kind === "sse") return wrap({ attachmentId, uploadUrl: url.origin + "/upload/" + attachmentId })
          return wrap({ attachmentId, relativeUrl: `/upload/${attachmentId}` })
        }
        if (name === "t3_thread_launch") {
          t3State.mcpLaunches++
          fault.requests.push(String(args.clientRequestId))
          const ms = args.modelSelection as { instanceId: string; model: string }
          const ws = args.workspaceStrategy as { branch?: string } | undefined
          const atts = (args.attachments ?? []) as { id: string; name: string; mimeType: string; sizeBytes: number }[]
          const key = `${ms.instanceId}/${ms.model}`
          const threadId = `th-mcp-${t3State.nextId++}`
          const probe = t3State.probeReplyForModel.get(key)
          const th: FakeThread = {
            threadId,
            projectId: String(args.projectId ?? "scratch"),
            title: String(args.title ?? ""),
            branch: ws?.branch ?? "",
            provider: ms.instanceId,
            model: ms.model,
            status: probe?.status ?? "completed",
            error: probe?.error,
            link: `http://127.0.0.1/threads/${threadId}`,
            runCount: 1,
            settled: false,
            messages: [
              { role: "user", text: String(args.message ?? ""), attachments: atts },
              { role: "assistant", text: probe?.text ?? "received audio" },
            ],
          }
          t3State.threads.set(threadId, th)
          if (fault.kind === "drop" || fault.kind === "unknown") {
            hideAccepted(threadId)
            return new Response("lost", { status: 502 })
          }
          if (t3State.dropLaunchResponseAfterAccept) {
            return new Response("gateway dropped after launch", { status: 502 })
          }
          return wrap({ threadId, link: th.link })
        }
        if (name === "t3_thread_send_attachments") {
          t3State.mcpSends++
          fault.requests.push(String(args.clientRequestId))
          if (fault.kind === "wrong-id") return Response.json({ jsonrpc: "2.0", id: 501, result: { structuredContent: { ok: true } } })
          if (fault.kind === "malformed") return wrap({})
          if (fault.kind === "rpc") return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -1, message: auth } })
          if (fault.kind === "tool") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, structuredContent: { ok: true }, content: [{ type: "text", text: auth }] } })
          const th = t3State.threads.get(String(args.threadId ?? ""))
          if (!th) return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "not found" }] } })
          const atts = (args.attachments ?? []) as { id: string; name: string; mimeType: string; sizeBytes: number }[]
          th.runCount++
          th.messages.push(
            { role: "user", text: String(args.message ?? ""), attachments: atts },
            { role: "assistant", text: "received attachment" },
          )
          if (["drop", "interrupt", "timeout", "unknown"].includes(fault.kind)) {
            hideAccepted(th.threadId)
            if (fault.kind === "timeout") {
              fault.timeouts++
              await Bun.sleep(1_500)
            } else if (fault.kind !== "interrupt") return new Response("lost", { status: 502 })
          }
          if (t3State.dropSendResponseAfterAccept) {
            return new Response("gateway dropped after send", { status: 502 })
          }
          return wrap({ threadId: th.threadId, messageId: "message-1", runId: "run-1", status: "running" })
        }
      }
      return new Response("unknown mcp call", { status: 400 })
    }

    return new Response("not found", { status: 404 })
  },
})

const controlUrl = `http://127.0.0.1:${controlServer.port}`

// Fake `t3` binary written in TypeScript (run via Bun, no python3 needed) and installed under
// `${t3Home}/runtime/versions/0.1.18-test.1/t3` (plus `${binDir}/t3`) so `T3` in src/t3.ts always picks it even after login-shell PATH changes.
const vDir = `${t3Home}/runtime/versions/0.1.18-test.1`
mkdirSync(vDir, { recursive: true, mode: 0o700 })
const fakeT3Ts = `const BASE = ${JSON.stringify(controlUrl)}
const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
async function post(path: string, payload: unknown) {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  return { code: r.status, out: await r.text() }
}
const readStdin = () => new Response(Bun.stdin.stream()).text()

if (args.length === 1 && args[0] === "--version") { console.log("0.1.18-test.1"); process.exit(0) }
if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  const { code, out } = await post("/session/issue", { args })
  console.log(out); process.exit(code === 200 ? 0 : 1)
}
if (args[0] === "auth" && args[1] === "session" && args[2] === "revoke") {
  await post("/session/revoke", { sessionId: args[3] ?? "" }); process.exit(0)
}
if (args[0] === "mcp" && args[1] === "url") {
  console.log(JSON.stringify({ url: BASE + "/mcp" })); process.exit(0)
}
if (args[0] === "project" && args[1] === "add") {
  const { code, out } = await post("/project/add", { path: args[2] ?? "", title: flag("--title") ?? "Project" })
  if (code === 409) { console.error("ProjectAlreadyExists"); process.exit(1) }
  console.log(out); process.exit(code === 200 ? 0 : 1)
}
if (args[0] === "thread" && args[1] === "list") {
  const { code, out } = await post("/thread/list", { path: flag("--project") ?? "" })
  console.log(out); process.exit(code === 200 ? 0 : 1)
}
if (args[0] === "thread" && args[1] === "show") {
  const { code, out } = await post("/thread/show", { id: args[2] ?? "", messages: Number(flag("--messages") ?? "0") })
  if (code !== 200) { console.error(out); process.exit(1) }
  console.log(out); process.exit(0)
}
if (args[0] === "thread" && args[1] === "start") {
  const msg = await readStdin()
  const { code, out } = await post("/thread/start", { path: args[2] ?? "", title: flag("--title") ?? "", provider: flag("--provider") ?? "", model: flag("--model") ?? "", branch: flag("--branch") ?? "", message: msg })
  if (code !== 200) { console.error(out); process.exit(1) }
  console.log(out); process.exit(0)
}
if (args[0] === "thread" && args[1] === "send") {
  const msg = await readStdin()
  const { code, out } = await post("/thread/send", { id: args[2] ?? "", message: msg })
  if (code !== 200) { console.error(out); process.exit(1) }
  console.log(out); process.exit(0)
}
if (args[0] === "thread" && args[1] === "configure") {
  const { code, out } = await post("/thread/configure", { id: args[2] ?? "", provider: flag("--provider"), model: flag("--model") })
  console.log(out); process.exit(code === 200 ? 0 : 1)
}
if (args[0] === "thread" && args[1] === "settle") {
  const { code } = await post("/thread/settle", { id: args[2] ?? "" })
  process.exit(code === 200 ? 0 : 1)
}
console.error("Unsupported fake t3 args:", args)
process.exit(1)
`
writeFileSync(`${vDir}/t3.ts`, fakeT3Ts)
const fakeT3Sh = `#!/usr/bin/env bash\nexec "${process.execPath}" "${vDir}/t3.ts" "$@"\n`
writeFileSync(`${vDir}/t3`, fakeT3Sh)
chmodSync(`${vDir}/t3`, 0o755)
writeFileSync(`${binDir}/t3`, fakeT3Sh)
chmodSync(`${binDir}/t3`, 0o755)

// --- Fake STT proxy ---

const sttCalls: { name: string; size: number }[] = []
const reportText = "The lantern by the river. ".repeat(900) + "Last instruction: open the western gate."
let failMediaPieceOnce = true
const sttServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(r) {
    const auth = r.headers.get("authorization") ?? ""
    if (new URL(r.url).pathname === "/sink") fault.leaks++
    if (auth !== `Bearer ${STT_SECRET}`) return new Response("bad key", { status: 401 })
    const form = await r.formData()
    const file = form.get("file") as File | null
    if (!file) return new Response("missing file", { status: 400 })
    if (file.size > 25 * 1024 * 1024) return new Response("file exceeds 25 MB proxy limit", { status: 413 })
    sttCalls.push({ name: file.name, size: file.size })

    // Support retryable failure on piece 1 of browser multi-piece upload
    if (file.name === "media-piece-1.wav" && failMediaPieceOnce) {
      failMediaPieceOnce = false
      return new Response("temporary error", { status: 503 })
    }
    if (file.name === "long-report.wav") return Response.json({ text: reportText })
    if (file.name === "media-piece-0.wav") return Response.json({ text: "Browser part one", language: "en" })
    if (file.name === "media-piece-1.wav") return Response.json({ text: "one Browser part two", language: "en" })
    if (file.name === "piece-0.wav") return Response.json({ text: "First big half alpha beta" })
    if (file.name === "piece-1.wav") return Response.json({ text: "alpha beta second big half" })
    return Response.json({ text: `Heard ${file.name}`, language: "en" })
  },
})

process.env.SOUND_SINK = `http://127.0.0.1:${sttServer.port}/sink`
process.env.SPEECH = JSON.stringify({ url: `http://127.0.0.1:${sttServer.port}`, token: STT_SECRET })

// Now import Ichor modules (after ICHOR_HOME, T3CODE_HOME, PATH and SPEECH are set!).
const { openStore, save, get, all } = await import("../../src/store.ts")
const { encodeWav, SAMPLE_RATE } = await import("../../src/web/voice/wav.ts")
const { decideSound, decideSounds, MiB } = await import("../../src/sound.ts")
const { getHearing, heardProbe, MAKER_HEARING, makerHearing, probeModel, PROBE_PROMPT, readServerHearing, scheduleProbe } = await import("../../src/hearing.ts")
const { keep, wavMetrics } = await import("../../src/media.ts")
const { bringFilesWithSound } = await import("../../src/files.ts")
const directSound = { decideSound, getHearing, scheduleProbe }
const { cutWavUnder, transcribe } = await import("../../src/speech.ts")
const t3 = await import("../../src/t3.ts")

await openStore()

function makeToneWav(seconds: number, amp = 0.25): Uint8Array {
  const n = Math.round(SAMPLE_RATE * seconds)
  const samples = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * amp * 32767)
  }
  return encodeWav(samples, SAMPLE_RATE)
}

try {
  // Create a local throwaway bare + clone git repo for t3.start()
  const bareRepo = `${root}/bare.git`
  const seedRepo = `${root}/seed`
  const gitInit = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `
    git init -q --bare "${bareRepo}"
    git init -q "${seedRepo}"
    git -C "${seedRepo}" checkout -q -b main
    echo "hello" > "${seedRepo}/README.md"
    git -C "${seedRepo}" add README.md
    git -C "${seedRepo}" commit -q -m init
    git -C "${seedRepo}" remote add origin "${bareRepo}"
    git -C "${seedRepo}" push -q origin main
  `], { stdout: "pipe", stderr: "pipe" })
  need(gitInit.exitCode === 0, `git init failed: ${gitInit.stderr.toString()}`)

  const localServer = save("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 50 },
  })
  const proj = save("project", {
    id: "proj1",
    name: "Lantern",
    url: bareRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "antigravity/gemini-4-neon:high",
      leader: "antigravity/gemini-4-neon:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "antigravity/claude-opus-5-5:high",
      helper: "claudeAgent/claude-opus-5-6:low",
    },
  })

  if (focused) {
    const { byAgent } = await import("../../src/servers.ts")
    const tmp = `${root}/sound-tmp`
    mkdirSync(tmp)
    const bytes = Buffer.from("recording-private-marker\0\r\n")
    const path = `${root}/voice sample.wav`
    writeFileSync(path, bytes)
    const attachments = [{ path, name: "voice.wav", mimeType: "audio/wav", sizeBytes: bytes.length }]
    let fallbacks = 0
    const sound = { attachments, buildFallback: async () => { fallbacks++; return `confirmed words ${fault.kind}` } }
    let python = false
    let helperOutput = ""
    let helperStdout = ""
    // Use the real target script. Supply only its process environment and
    // a cancellable shell, as a connected machine agent would.
    byAgent.run = async (_server, script, env, input) => {
      if (!script.includes("ichor-sound")) return
      const prelude = python ? "bun() { return 1; }; node() { return 1; };" : ""
      const proc = Bun.spawn(["bash", "-c", `${prelude} export SOUND_PID=$$;\n${script}`], {
        env: { ...process.env, ...env, ICHOR_RT: python ? "" : process.execPath, TMPDIR: tmp, FAULT: fault.kind },
        stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe",
      })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      helperStdout = out
      helperOutput = out + err
      return { ok: code === 0, out, err }
    }
    const delivered = () => [...t3State.threads.values()].reduce((n, t) => n + t.messages.filter(m => m.role === "user").length, 0)
    const start = (name: string) => t3.start(localServer, proj, {
      title: `Sound ${name}`, message: `Launch ${name}`, model: "antigravity/gemini-4-neon:high",
      base: "origin/main", branch: `ichor/${name}`, sound,
    })
    const clean = () => {
      need(t3State.sessions.size === 0 && t3State.revokedSessions.length === t3State.issuedTokens.length, "session leaked")
      need(!readdirSync(tmp).length, "temporary files remain")
      need(!fault.leaks, "a foreign origin received an upload or redirect")
      const output = helperOutput + readFileSync(curlArgsLog, "utf8")
      need(!output.includes(TOKEN_PREFIX) && !output.includes("recording-private-marker") && !output.includes("/upload/att-"), "private data leaked")
    }
    const exercise = async (kind: string, launch: boolean, action: () => Promise<unknown>) => {
      fault.kind = kind
      fault.hidden = ""
      fault.reads = 0
      t3State.failUpload = kind === "upload" || kind === "words-drop"
      const before = { messages: delivered(), calls: fault.requests.length, uploads: t3State.uploads.size,
        starts: t3State.cliStarts, sends: t3State.cliSends, fallbacks, tokens: t3State.issuedTokens.length }
      const fallback = ["origin", "redirect", "upload", "words-drop", "bad-init"].includes(kind)
      const rejected = ["wrong-id", "rpc", "tool", "malformed"].includes(kind)
      const unknown = rejected || kind === "unknown"
      const began = performance.now()
      let error: unknown
      try { await action() } catch (e) { error = e }
      const mutations = fault.requests.length - before.calls
      const words = t3State.cliStarts - before.starts + t3State.cliSends - before.sends
      const messages = delivered() - before.messages
      need(unknown ? error instanceof t3.SoundDeliveryUnknown : !error, `${kind} unexpected outcome: ${error instanceof t3.SoundDeliveryUnknown ? "unknown" : typeof error}`)
      if (error instanceof t3.SoundDeliveryUnknown) {
        need(error.clientRequestId === fault.requests.at(-1) && error.message.includes("unknown"), "lost request identity")
        need(!error.message.includes(TOKEN_PREFIX), "secret in error")
      }
      need(mutations === Number(!fallback) && messages === Number(!rejected), `${kind} mutations=${mutations} delivered=${messages}`)
      need(t3State.issuedTokens.length === before.tokens + 1, "duplicate MCP session")
      need(t3State.uploads.size === before.uploads + Number(kind !== "bad-init"), "unexpected preparation count")
      need(t3State.cliStarts - before.starts === Number(fallback && launch) && t3State.cliSends - before.sends === Number(fallback && !launch), "unexpected CLI mutation")
      need(fallbacks - before.fallbacks === Number(fallback), "unexpected words builder")
      if (!fallback) {
        need(fault.requests.at(-1)?.startsWith(launch ? "ichor-start-" : "ichor-send-"), "missing request ID")
        need([...t3State.uploads.values()].at(-1)?.sha256 === sha256(bytes), "upload changed bytes")
      }
      if (kind === "interrupt") need(!helperStdout.trim(), "interruption must produce no reply")
      if (kind === "timeout") need(fault.timeouts > 0 && helperOutput.includes("@err send"), "curl did not time out")
      if (fault.hidden) need(fault.reads === (unknown ? 4 : 3), `${kind} reconciliation reads=${fault.reads}`)
      if (kind === "sse") need(helperOutput.includes("@ichor-mcp-ok "), "SSE reply did not correlate")
      clean()
      console.log(`PASS ${python ? "python" : "js"} ${launch ? "launch" : "send"} ${kind} MCP=${mutations} CLI=${words} delivered=${messages} reads=${fault.reads} ms=${Math.round(performance.now() - began)}`)
    }
    let thread = ""
    await exercise("drop", true, async () => {
      const run = await start("drop")
      thread = run.thread
      need(t3State.threads.get(thread)?.branch === run.branch, "recovered another branch")
    })
    const target = { server: localServer.id, thread, link: "", started: Date.now(), model: "antigravity/gemini-4-neon:high" }
    const send = (kind: string) => exercise(kind, false, () => t3.send(target, `Voice ${kind} ${python}`, localServer, sound))
    for (const kind of ["drop", "timeout", "interrupt", "unknown", "wrong-id", "malformed", "rpc", "tool", "upload", "words-drop", "origin", "redirect", "bad-init", "sse"]) await send(kind)
    await exercise("unknown", true, () => start("unknown"))
    await exercise("upload", true, () => start("words"))
    await exercise("words-drop", true, () => start("words-drop"))
    python = true
    await exercise("sse", true, () => start("sse"))
    for (const kind of ["sse", "drop", "origin", "tool"]) await send(kind)
    need(fault.scopes.every(args => args.join(" ").includes("--scope orchestration:read --scope orchestration:operate --subject mcp-client --ttl 5m") && args.filter(a => a === "--scope").length === 2), "scope or TTL changed")
    need(new Set(fault.requests).size === fault.requests.length, "repeated request")
    need(sha256(readFileSync(path)) === sha256(bytes), "recording lost")
    console.log("PASS sound sessions revoked, temporary files removed, recording retained, secrets redacted")
    controlServer.stop(true)
    sttServer.stop(true)
    process.exit(0)
  }

  // =========================================================================
  // 1. Maker table, T3 cache reading, and Real Probe with committed WAV
  // =========================================================================
  need(MAKER_HEARING.length >= 4 && MAKER_HEARING.every(e => e.url.startsWith("https://") && /^\d{4}-\d{2}-\d{2}$/.test(e.date)), "Maker hearing table must include verified URLs and dates")
  need(makerHearing("antigravity/gemini-4-neon")?.yes === true, "Gemini maker hearing should be true")
  need(makerHearing("claudeAgent/claude-opus-5-6")?.yes === false, "Claude maker hearing should be false")
  need(makerHearing("antigravity/claude-opus-5-5")?.yes === false, "Claude on Antigravity maker hearing should be false")

  const probeWavPath = new URL("../../src/hearing-probe.wav", import.meta.url)
  const probeWavBytes = new Uint8Array(readFileSync(probeWavPath))
  need(probeWavBytes.byteLength > 1000 && probeWavBytes.byteLength < 200 * 1024, `Probe WAV must be under 200 KB, got ${probeWavBytes.byteLength}`)
  const probeWavSha = sha256(probeWavBytes)
  for (const forbidden of ["copper", "pelican", "juggle", "seven", "velvet", "compass"]) {
    need(!PROBE_PROMPT.toLowerCase().includes(forbidden), `PROBE_PROMPT must not contain spoken word "${forbidden}"`)
  }
  need(heardProbe("Copper pelicans juggle seven velvet compasses."), "heardProbe should accept exact sentence")
  need(!heardProbe("I cannot hear audio files."), "heardProbe should reject non-hearing answer")

  const cacheRead = await readServerHearing(localServer)
  need(cacheRead.t3Version === "0.1.18-test.1", `Unexpected t3Version: ${cacheRead.t3Version}`)
  need(getHearing("local", "antigravity/gemini-4-neon")?.t3 === true, `Gemini t3 flag should be true (got flags=${JSON.stringify([...cacheRead.flags.entries()])}, rec=${JSON.stringify(getHearing("local", "antigravity/gemini-4-neon"))})`)
  need(getHearing("local", "antigravity/claude-opus-5-5")?.t3 === true, "Antigravity Claude t3 flag should be true")
  need(getHearing("local", "claudeAgent/claude-opus-5-6")?.t3 === false, "ClaudeAgent t3 flag should be false")

  // Configure fake probe responses
  t3State.probeReplyForModel.set("antigravity/gemini-4-neon", { text: "Copper pelicans juggle seven velvet compasses." })
  t3State.probeReplyForModel.set("antigravity/claude-opus-5-5", { text: "I do not have audio input capability." })
  t3State.probeReplyForModel.set("claudeAgent/claude-opus-5-6", { status: "failed", text: "", error: "Claude API rate limit exceeded: 429 too many requests" })

  // Probe Gemini -> heard!
  const rGemini = await probeModel(localServer, "antigravity/gemini-4-neon", { pollMs: 10 })
  need(rGemini.real === "heard" && typeof rGemini.ms === "number" && rGemini.t3 === true && rGemini.maker === true, `Expected Gemini heard, got ${JSON.stringify(rGemini)}`)
  const probeThread = [...t3State.threads.values()].find(t => t.model === "gemini-4-neon" && t.title.startsWith("[HEAR]"))
  need(probeThread && probeThread.settled, "Probe thread must be settled afterwards")
  need(!probeThread.messages[0]!.text.includes("/ichor/media"), "Probe prompt must not give model a file path")
  const probeAttId = probeThread.messages[0]!.attachments?.[0]?.id
  need(probeAttId && t3State.uploads.get(probeAttId)?.sha256 === probeWavSha, "Probe upload bytes SHA-256 mismatch")

  // Probe Antigravity Claude (T3 flag is TRUE, but real try fails!) -> real === "not"
  const rAntiClaude = await probeModel(localServer, "antigravity/claude-opus-5-5", { pollMs: 10 })
  need(rAntiClaude.real === "not" && rAntiClaude.t3 === true, `Expected Antigravity Claude real=not with t3=true, got ${JSON.stringify(rAntiClaude)}`)

  // Probe ClaudeAgent with a limit error -> MUST stay "unknown" with >=30 min wait, NEVER "not"!
  const rLimit = await probeModel(localServer, "claudeAgent/claude-opus-5-6", { pollMs: 10 })
  need(rLimit.real === "unknown" && (rLimit.retryAfter ?? 0) >= Date.now() + 29 * 60_000, `Limit must leave real=unknown with >=30m retryAfter, got ${JSON.stringify(rLimit)}`)

  // Re-probe ClaudeAgent forced with non-hearing response -> real === "not"
  t3State.probeReplyForModel.set("claudeAgent/claude-opus-5-6", { status: "completed", text: "Cannot hear." })
  const rClaude = await probeModel(localServer, "claudeAgent/claude-opus-5-6", { force: true, pollMs: 10 })
  need(rClaude.real === "not", `Expected ClaudeAgent real=not, got ${JSON.stringify(rClaude)}`)

  // Verify hearing.json exists with mode 0600 and no leaked emails
  const hearingFile = `${ichorHome}/hearing.json`
  need(existsSync(hearingFile), "hearing.json was not written")
  need((statSync(hearingFile).mode & 0o777) === 0o600, `hearing.json mode must be 0600, got ${(statSync(hearingFile).mode & 0o777).toString(8)}`)
  need(!readFileSync(hearingFile, "utf8").includes("private-must-not-leak"), "hearing.json leaked cache PII")
  console.log("PASS 1: maker table, T3 cache flags, real probes, limit->unknown, 0600 hearing.json")

  // =========================================================================
  // 2. Pure routing decisions (heard, not, t3-true+not, too large, wrong type)
  // =========================================================================
  const dHeard = decideSound({ file: { name: "note.wav", type: "audio/wav", size: 50_000 }, model: "antigravity/gemini-4-neon", server: "local", hearing: rGemini })
  need(dHeard.way === "sound", `Expected sound for heard model, got ${JSON.stringify(dHeard)}`)

  const dT3TrueButNot = decideSound({ file: { name: "note.wav", type: "audio/wav", size: 50_000 }, model: "antigravity/claude-opus-5-5", server: "local", hearing: rAntiClaude })
  need(dT3TrueButNot.way === "words", `T3 flag true + real=not must give words, got ${JSON.stringify(dT3TrueButNot)}`)

  const dTooBig = decideSound({ file: { name: "big.wav", type: "audio/wav", size: 21 * MiB }, model: "antigravity/gemini-4-neon", server: "local", hearing: rGemini })
  need(dTooBig.way === "words", `>20 MiB on antigravity must give words, got ${JSON.stringify(dTooBig)}`)

  const dWrongType = decideSound({ file: { name: "note.amr", type: "audio/amr", size: 50_000 }, model: "antigravity/gemini-4-neon", server: "local", hearing: rGemini })
  need(dWrongType.way === "words", `Unsupported audio type must give words, got ${JSON.stringify(dWrongType)}`)

  const dOtherAcpWrongExt = decideSound({ file: { name: "note.ogg", type: "audio/ogg", size: 50_000 }, model: "otherAcp/some-model", server: "local", hearing: { real: "heard" } })
  need(dOtherAcpWrongExt.way === "words", `Other ACP provider .ogg must give words, got ${JSON.stringify(dOtherAcpWrongExt)}`)

  const dOtherAcpTooBig = decideSound({ file: { name: "big.wav", type: "audio/wav", size: 11 * MiB }, model: "otherAcp/some-model", server: "local", hearing: { real: "heard" } })
  need(dOtherAcpTooBig.way === "words", `Other ACP provider >10 MiB must give words, got ${JSON.stringify(dOtherAcpTooBig)}`)

  const dBatch = decideSounds([
    { name: "a.wav", type: "audio/wav", size: 16 * MiB },
    { name: "b.wav", type: "audio/wav", size: 16 * MiB },
  ], { model: "antigravity/gemini-4-neon", server: "local", hearing: rGemini })
  need(dBatch[0]!.way === "sound" && dBatch[1]!.way === "words", `30 MiB per-message cap failed: ${JSON.stringify(dBatch)}`)

  const dUntried = decideSound({ file: { name: "note.wav", type: "audio/wav", size: 50_000 }, model: "antigravity/new-model", server: "local", hearing: undefined })
  need(dUntried.way === "words" && dUntried.shouldTry === true, `Untried model must route to words and request background try`)
  console.log("PASS 2: pure sound routing decisions (heard, not, T3 true/failed, too large, wrong type, batch cap)")

  // =========================================================================
  // 3. Real bringWithSound + t3.start: exact bytes (SHA-256) & words vs words-only
  // =========================================================================
  const clipBytes = makeToneWav(1.2, 0.3)
  const clipSha = sha256(clipBytes)
  const directMetrics = wavMetrics(clipBytes)
  need(directMetrics && directMetrics.seconds > 1 && directMetrics.peaks.length === 64, `Expected wavMetrics peaks, got ${JSON.stringify(directMetrics)}`)
  const clipDoc = await keep(clipBytes, { name: "voice-note.wav", by: "owner", project: proj.id, type: "audio/wav", voiceDone: true })
  need(clipDoc.seconds && clipDoc.seconds > 1 && Array.isArray(clipDoc.peaks) && clipDoc.peaks.length === 64, `Expected server WAV metrics, got ${JSON.stringify(clipDoc)}`)
  save("media", { ...clipDoc, words: "Ship the lantern fix today." })

  // 3a. Hearing model gets exact bytes (SHA-256) + words
  const bSound = await bringFilesWithSound(localServer, [clipDoc.id], { model: "antigravity/gemini-4-neon:high", noteText: "", directSound })
  need(bSound.attachments.length === 1 && bSound.went[0]?.way === "sound", `Expected sound attachment, got ${JSON.stringify(bSound)}`)
  need(bSound.text.includes("sent as sound") && bSound.text.includes("Ship the lantern fix today.") && bSound.text.includes("machine transcript"), `Expected sound line + marked transcript, got ${bSound.text}`)
  // Does NOT repeat words already in noteText
  const bDedup = await bringFilesWithSound(localServer, [clipDoc.id], { model: "antigravity/gemini-4-neon:high", noteText: "Ship the lantern fix today.", directSound })
  need(!bDedup.text.includes("Ship the lantern fix today.") && bDedup.text.includes("words already in the message"), `Must not repeat words already in note: ${bDedup.text}`)

  const runSound = await t3.start(localServer, proj, {
    title: "[Q1][T1][BUILDER] Sound delivery",
    message: `Attached:\n${bSound.text}`,
    model: "antigravity/gemini-4-neon:high",
    base: "origin/main",
    branch: "ichor/sound-ok",
    sound: { attachments: bSound.attachments, buildFallback: async () => `Fallback:\n${await bSound.buildFallbackText()}` },
  })
  const deliveredThread = t3State.threads.get(runSound.thread)
  need(deliveredThread, "Sound thread not found")
  const deliveredAttId = deliveredThread.messages[0]?.attachments?.[0]?.id
  need(deliveredAttId && t3State.uploads.get(deliveredAttId)?.sha256 === clipSha, "Uploaded sound bytes SHA-256 did not match original file!")
  need(deliveredThread.messages[0]!.text.includes("Ship the lantern fix today."), "Hearing model should also receive the words when present")

  // 3b. Non-hearing model (and T3-true + probe-failed model) gets words only over CLI, no MCP upload
  const uploadsBefore = t3State.uploads.size
  const bWords = await bringFilesWithSound(localServer, [clipDoc.id], { model: "antigravity/claude-opus-5-5:high", noteText: "", directSound })
  need(bWords.attachments.length === 0 && bWords.went[0]?.way === "words", `Expected words-only for T3-true/probe-failed model, got ${JSON.stringify(bWords)}`)
  need(bWords.text.includes("words only") && bWords.text.includes("Ship the lantern fix today."), `Expected words-only line: ${bWords.text}`)
  const runWords = await t3.start(localServer, proj, {
    title: "[Q1][T2][BUILDER] Words only",
    message: `Attached:\n${bWords.text}`,
    model: "antigravity/claude-opus-5-5:high",
    base: "origin/main",
    branch: "ichor/words-only",
  })
  need(t3State.uploads.size === uploadsBefore, "Words-only route must not upload audio")
  need(t3State.threads.get(runWords.thread)?.messages[0]?.text.includes("Ship the lantern fix today."), "Words-only thread must receive transcript")
  // Exercise both CLI wrappers with the provider code beyond the display cut.
  const { LIMIT } = await import("../../src/models.ts")
  const launch = { title: "[Q1][T3][BUILDER] CLI limits", message: "Start", model: "codex/gpt-6.3-astra:medium", base: "origin/main", branch: "ichor/cli-limits" }
  const retry = await t3.start(localServer, proj, launch)
  try {
    for (const provider of ["codex", "anthropic"]) {
      t3State.cliError = JSON.stringify({ provider, message: "Try again later. ".repeat(36), code: "usage_limit_reached" })
      for (const attempt of [
        () => t3.start(localServer, proj, { ...launch, title: "Another launch", branch: "ichor/another-launch" }),
        () => t3.send(retry, "Retry", localServer),
      ]) {
        let why = ""
        try { await attempt() } catch (e) { why = e instanceof Error ? e.message : String(e) }
        need(why.startsWith("The server ") && why.length < 400 && LIMIT.test(why, launch.model) === (provider === "codex"), `Wrong CLI limit for ${provider}: ${why}`)
      }
    }
  } finally {
    t3State.cliError = ""
  }

  // A typed caption or a matching prefix is not the transcript. Exercise both routes
  // and the actual words-only agent turn, including the tail beyond 20,000 characters.
  const report = await keep(clipBytes, { name: "long-report.wav", type: "audio/wav", by: "owner", project: proj.id })
  const { recorded, deliverText } = await import("../../src/voice.ts")
  await recorded(report, { id: "owner", owner: true, session: "" }, proj.id, null)
  need(get("media", report.id)?.words === reportText, "The stored proxy transcript lost its ending")
  const { wish } = await import("../../src/god.ts")
  const original = wish(proj, { text: "Review the report", by: "owner", media: [report.id] })
  save("message", { ...original, note: "done" })
  deliverText(report.id, reportText)
  deliverText(report.id, reportText)
  const replies = all("message").filter(m => m.re?.message === original.id)
  need(replies.length === 1, "A long late note must refer back to the complete recording once")
  const reply = replies[0]!
  const { noteMedia } = await import("../../src/god/shared.ts")
  const ids = noteMedia(proj, [reply])
  need(ids.length === 1 && ids[0] === report.id && reply.by === original.by, "The God must receive the original recording once, from its author")
  save("message", { ...reply, note: "done" })
  const beforeReplay = all("message").length
  deliverText(report.id, reportText)
  need(all("message").length === beforeReplay, "Replaying a completed transcription created another note")
  const prefix = reportText.slice(0, 2_000)
  const direct = await bringFilesWithSound(localServer, [report.id], { model: runSound.model, noteText: prefix, directSound })
  need(direct.text.includes(reportText) && direct.attachments.length === 1, "A matching prefix hid the rest of the recording")
  const fallback = await direct.buildFallbackText()
  need(fallback.includes(reportText) && direct.went[0]?.way === "words", "Fallback lost the transcript tail")
  save("media", report) // Exercise the on-demand proxy path independently.
  const reportWords = await bringFilesWithSound(localServer, [report.id], { model: runWords.model, noteText: "Summarize this", directSound })
  await t3.send(runWords, reportWords.text, localServer)
  need(t3State.threads.get(runWords.thread)?.messages.at(-2)?.text.includes(reportText), "The agent did not receive the complete transcript")
  const oversized = reportText.repeat(6)
  save("media", { ...report, words: oversized })
  const large = await bringFilesWithSound(localServer, [report.id], { model: runWords.model, directSound })
  const path = large.text.match(/ at (\/[^\n]+?\/transcript\.txt)\)/)?.[1]
  need(path && large.text.length < 120_000 && large.went[0]?.way === "words", "Transcript exceeding the T3 limit needs a complete text file")
  need(readFileSync(path, "utf8") === oversized, "The transcript file did not contain every word")
  console.log("PASS 3: hearing model gets exact SHA-256 bytes + words; non-hearing & T3-true/failed get words only")

  // =========================================================================
  // 4. Failing upload falls back with EXACTLY ONE message; lost answer does NOT send twice
  // =========================================================================
  // 4a. Upload fails on send -> falls back to CLI words, exactly 1 new message arrives, recording kept
  t3State.failUpload = true
  let fbCalled = false
  const beforeMsgs = deliveredThread.messages.length
  const beforeRuns = deliveredThread.runCount
  await t3.send(runSound, "Sound send attempt", localServer, {
    attachments: bSound.attachments,
    buildFallback: async () => `Fallback words:\n${await bSound.buildFallbackText()}`,
    onFallback: () => { fbCalled = true },
  })
  t3State.failUpload = false
  need(fbCalled, "Expected onFallback to fire when upload failed")
  need(deliveredThread.runCount === beforeRuns + 1, `Expected exactly 1 new run on fallback, got delta=${deliveredThread.runCount - beforeRuns}`)
  need(deliveredThread.messages.length === beforeMsgs + 2, `Expected exactly 1 user+assistant turn on fallback`)
  need(deliveredThread.messages.at(-2)?.text.includes("Fallback words:"), "Fallback words text was not sent")
  need(existsSync(`${ichorHome}/media/${clipDoc.id}`), "Stored recording must never be deleted on fallback")

  // 4b. Upload fails on start -> falls back to CLI start, exactly 1 thread created for that branch
  t3State.failUpload = true
  t3State.failFirstWordsStart = true
  let startFbCalled = false
  const threadsBefore = t3State.threads.size
  const runFb = await t3.start(localServer, proj, {
    title: "[Q1][T3][BUILDER] Fallback start",
    message: "Sound start attempt",
    model: "antigravity/gemini-4-neon:high",
    base: "origin/main",
    branch: "ichor/sound-fb-start",
    sound: {
      attachments: bSound.attachments,
      fallbackMessage: "Fallback start with words",
      onFallback: () => { startFbCalled = true },
    },
  })
  t3State.failUpload = false
  need(startFbCalled, "Expected start onFallback to fire")
  need(t3State.threads.size === threadsBefore + 1, `Expected exactly 1 thread created on start fallback, got delta=${t3State.threads.size - threadsBefore}`)
  need(t3State.threads.get(runFb.thread)?.messages[0]?.text.includes("Fallback start with words"), "Fallback start message missing")

  // 4c. Lost answer AFTER send accepted -> must NOT send twice!
  t3State.dropSendResponseAfterAccept = true
  let lostFbCalled = false
  const runsBeforeLost = deliveredThread.runCount
  await t3.send(runSound, "Single sound send whose response drops", localServer, {
    attachments: bSound.attachments,
    fallbackMessage: "SHOULD NEVER BE SENT",
    onFallback: () => { lostFbCalled = true },
  })
  t3State.dropSendResponseAfterAccept = false
  need(!lostFbCalled, "Must not fall back when message already arrived")
  need(deliveredThread.runCount === runsBeforeLost + 1, `Lost response sent message twice! delta=${deliveredThread.runCount - runsBeforeLost}`)
  need(!deliveredThread.messages.some(m => m.text.includes("SHOULD NEVER BE SENT")), "Fallback message leaked after message already arrived")

  // 4d. Lost answer AFTER launch accepted -> must NOT launch twice!
  t3State.dropLaunchResponseAfterAccept = true
  let lostLaunchFb = false
  const threadsBeforeLost = t3State.threads.size
  const runLost = await t3.start(localServer, proj, {
    title: "[Q1][T4][BUILDER] Lost launch response",
    message: "Launch whose response drops",
    model: "antigravity/gemini-4-neon:high",
    base: "origin/main",
    branch: "ichor/sound-lost-launch",
    sound: {
      attachments: bSound.attachments,
      fallbackMessage: "SHOULD NEVER LAUNCH TWICE",
      onFallback: () => { lostLaunchFb = true },
    },
  })
  t3State.dropLaunchResponseAfterAccept = false
  need(!lostLaunchFb, "Must not fall back when launch thread already exists")
  need(t3State.threads.size === threadsBeforeLost + 1, `Lost launch response created duplicate thread! delta=${t3State.threads.size - threadsBeforeLost}`)
  need(runLost.thread.startsWith("th-mcp-"), `Expected recovered MCP thread, got ${runLost.thread}`)
  console.log("PASS 4: upload fallback delivers 1 message (recording kept); lost response never sends twice")

  // =========================================================================
  // 5. Wait for late words (Media.hearing) and its end
  // =========================================================================
  const lateDoc = await keep(makeToneWav(0.8), { name: "late.wav", by: "owner", project: proj.id, type: "audio/wav" })
  save("media", { ...lateDoc, hearing: Date.now() })
  setTimeout(() => {
    const cur = get("media", lateDoc.id)
    if (cur) save("media", { ...cur, words: "Arrived while waiting.", hearing: undefined })
  }, 120)
  const bLate = await bringFilesWithSound(localServer, [lateDoc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: "", waitMs: 3_000, directSound })
  need(bLate.text.includes("Arrived while waiting.") && bLate.went[0]?.way === "words", `Wait for late words failed: ${JSON.stringify(bLate)}`)

  const missingDoc = await keep(makeToneWav(0.8), { name: "stuck-late.wav", by: "owner", project: proj.id, type: "audio/wav" })
  save("media", { ...missingDoc, hearing: Date.now() })
  const tWait0 = Date.now()
  const bTimeout = await bringFilesWithSound(localServer, [missingDoc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: "", waitMs: 150, directSound })
  const waitElapsed = Date.now() - tWait0
  need(waitElapsed >= 120 && waitElapsed < 2_000, `Expected wait to finish near timeout, took ${waitElapsed}ms`)
  need(bTimeout.text.includes("words are missing") && bTimeout.went[0]?.way === "none", `Timeout should say words are missing: ${JSON.stringify(bTimeout)}`)

  // 5b. Full transcript >2,000 chars preserved in words-only, sound, and fallback delivery
  const longTail = "Final instruction cancel Friday."
  const longWords = `${"Context detail. ".repeat(165)}${longTail}`
  need(longWords.length > 2_600, `Expected >2,600 char transcript, got ${longWords.length}`)
  const longDoc = await keep(makeToneWav(0.8), { name: "long-note.wav", by: "owner", project: proj.id, type: "audio/wav" })
  save("media", { ...longDoc, words: longWords })
  const bLongWords = await bringFilesWithSound(localServer, [longDoc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: "", directSound })
  need(bLongWords.went[0]?.way === "words" && bLongWords.text.includes(longTail), `Long words-only transcript truncated tail: len=${bLongWords.text.length}`)
  const bLongSound = await bringFilesWithSound(localServer, [longDoc.id], { model: "antigravity/gemini-4-neon:high", noteText: "", directSound })
  need(bLongSound.text.includes(longTail), "Long sound-route transcript truncated tail")
  const bLongFallback = await bLongSound.buildFallbackText()
  need(bLongFallback.includes(longTail), "Long fallback transcript truncated tail")

  // 5c. Non-empty caption with zero stored words must NOT falsely claim "words already in the message" or went="words";
  //     report missing honestly when proxy unavailable, and obtain words automatically when proxy is available.
  const savedSpeech = process.env.SPEECH
  try {
    delete process.env.SPEECH
    const capDoc = await keep(makeToneWav(0.8), { name: "caption-only.wav", by: "owner", project: proj.id, type: "audio/wav" })
    const bCap = await bringFilesWithSound(localServer, [capDoc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: "Please summarize this.", directSound })
    need(!bCap.text.includes("words already in the message"), `Caption alone must not count as audio transcript: ${bCap.text}`)
    need(bCap.text.includes("words are missing") && bCap.went.length === 1 && bCap.went[0]?.way === "none", `Missing words with caption must report way=none: ${JSON.stringify(bCap)}`)
    const missingFallback = await bringFilesWithSound(localServer, [capDoc.id], { model: runSound.model, noteText: "Please summarize this.", directSound })
    const missingText = await missingFallback.buildFallbackText()
    need(missingFallback.went[0]?.way === "none" && missingText.includes("words are missing") && !missingText.includes("sent words instead"), "Failed upload falsely reported words")
  } finally {
    process.env.SPEECH = savedSpeech
  }
  const obtainDoc = await keep(makeToneWav(0.8), { name: "obtain-me.wav", by: "owner", project: proj.id, type: "audio/wav" })
  const bObtained = await bringFilesWithSound(localServer, [obtainDoc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: "Please summarize this.", directSound })
  need(bObtained.went.length === 1 && bObtained.went[0]?.way === "words" && bObtained.text.includes("Heard obtain-me.wav"), `Expected missing words to be obtained from proxy: ${JSON.stringify(bObtained)}`)
  need(get("media", obtainDoc.id)?.words === "Heard obtain-me.wav", "Obtained words should be saved on Media.words")

  // 5d. Failed copyBundle transfer preserves audio metadata, records went, and delivers available words
  const copyFailDoc = await keep(makeToneWav(0.8), { name: "meeting.wav", by: "owner", project: proj.id, type: "audio/wav" })
  save("media", { ...copyFailDoc, words: "Send the invoice." })
  const bCopyFail = await bringFilesWithSound(localServer, [copyFailDoc.id], {
    model: "antigravity/gemini-4-neon:high",
    noteText: "",
    directSound,
    run: async () => ({ ok: false, out: "", err: "Transfer failed." }),
  })
  need(bCopyFail.attachments.length === 0, `Failed transfer must not attach remote path: ${JSON.stringify(bCopyFail)}`)
  need(bCopyFail.went.length === 1 && bCopyFail.went[0]?.media === copyFailDoc.id && bCopyFail.went[0]?.way === "words", `Failed transfer must preserve went=words: ${JSON.stringify(bCopyFail)}`)
  need(bCopyFail.text.includes("meeting.wav") && bCopyFail.text.includes("Send the invoice."), `Failed transfer must still deliver stored transcript: ${bCopyFail.text}`)

  // 5e. Complete-transcript matching requires word boundaries (short English and Portuguese words inside unrelated captions)
  const boundaryCases: [string, string, string][] = [
    ["stop-en.wav", "Stop.", "Nonstop."],
    ["stop-hyphen.wav", "Stop.", "non-stop."],
    ["nao-pt.wav", "Não.", "Senão."],
    ["para-pt.wav", "Para", "Paralelepípedo."],
    ["acao-pt.wav", "Ação.", "Coração."],
    ["e-pt.wav", "É.", "Café."],
  ]
  for (const [name, spoken, caption] of boundaryCases) {
    const doc = await keep(makeToneWav(0.6), { name, by: "owner", project: proj.id, type: "audio/wav" })
    save("media", { ...doc, words: spoken })
    const res = await bringFilesWithSound(localServer, [doc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: caption })
    need(
      !res.text.includes("words already in the message") && res.text.includes(`"${spoken}"`) && res.went[0]?.way === "words",
      `Unrelated caption "${caption}" must not swallow transcript "${spoken}": ${res.text}`,
    )
  }
  for (const [name, spoken, caption] of [
    ["stop-ok.wav", "Stop.", "Urgent: Stop. Thanks."],
    ["nao-ok.wav", "Não.", "Aviso: Não. Volte depois."],
  ] as const) {
    const doc = await keep(makeToneWav(0.6), { name, by: "owner", project: proj.id, type: "audio/wav" })
    save("media", { ...doc, words: spoken })
    const res = await bringFilesWithSound(localServer, [doc.id], { model: "claudeAgent/claude-opus-5-6:medium", noteText: caption })
    need(
      res.text.includes("words already in the message") && !res.text.includes(`"${spoken}"`) && res.went[0]?.way === "words",
      `Whole-word match in "${caption}" should deduplicate "${spoken}": ${res.text}`,
    )
  }
  console.log("PASS 5: wait for late words, full long transcript, honest missing/obtained words with caption, copy failure fallback, and word-boundary transcript matching")

  // =========================================================================
  // 6. 30 MB WAV cut into <24 MB pieces at quiet place, transcribed in order & joined
  // =========================================================================
  const bigSamples = new Int16Array(15_750_000) // ~31.5 MB WAV at 16 kHz mono 16-bit PCM
  for (let i = 0; i < bigSamples.length; i++) {
    // Non-silent signal with a continuous speech region so overlap seam joining is exercised
    bigSamples[i] = (i % 64 < 32) ? 3000 : -3000
  }
  const bigWav = encodeWav(bigSamples, SAMPLE_RATE)
  need(bigWav.byteLength > 30 * 1024 * 1024, `Expected >30 MB WAV, got ${bigWav.byteLength}`)
  const pieces = cutWavUnder(bigWav)
  need(pieces.length >= 2, `Expected >=2 pieces for 30 MB WAV, got ${pieces.length}`)
  for (let i = 0; i < pieces.length; i++) {
    need(pieces[i]!.wav.byteLength < 24 * 1024 * 1024, `Piece ${i} exceeds 24 MB: ${pieces[i]!.wav.byteLength}`)
  }
  const bigDoc = await keep(bigWav, { name: "long-30mb.wav", by: "owner", project: proj.id, type: "audio/wav" })
  sttCalls.length = 0
  const bigText = await transcribe(bigDoc.id)
  need(sttCalls.length === pieces.length, `Expected ${pieces.length} proxy calls, got ${sttCalls.length}`)
  need(sttCalls[0]!.name === "piece-0.wav" && sttCalls[1]!.name === "piece-1.wav", `Pieces not sent in order: ${JSON.stringify(sttCalls)}`)
  need(bigText === "First big half alpha beta second big half", `Expected seam-joined ordered text, got "${bigText}"`)
  console.log("PASS 6: 30 MB WAV cut under 24 MB, transcribed in order, joined with seam.ts")

  // =========================================================================
  // 7. Live HTTP/WS server: POST /media/<id>/words, search over Media.words,
  //    member scoping (only their Gods, no server names/errors), owner-only model.hear
  // =========================================================================
  const srvHome = mkdtempSync("/tmp/ichor-sound-srv-")
  const port = freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const ts = fakeTs()
  const now = Date.now()
  {
    for (const [id, email] of [["owner", "owner@example.invalid"], ["mem", "mem@example.invalid"], ["other", "other@example.invalid"]] as const) {
      ts.seedSession({ token: id, user: id, email, via: "ts", until: now + 3_600_000 })
    }
    const seedDocs: Record<string, Record<string, unknown>[]> = {
      user: [
        { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 },
        { id: "mem", name: "Member", email: "mem@example.invalid", role: "guest", at: 1 },
        { id: "other", name: "Other", email: "other@example.invalid", role: "guest", at: 1 },
      ],
      project: [
        { id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models: proj.models, members: ["mem"] },
        { id: "secretvault", name: "SecretVault", url: "https://example.invalid/secret.git", branch: "main", rule: "any", servers: [], push: "ask", models: proj.models, members: ["other"] },
      ],
      media: [
        { id: "mharbor", name: "voice.wav", type: "audio/wav", size: 5000, by: "owner", at: 10, project: "harbor", voice: true, words: "Anchor the sailboat at Harbor pier", seconds: 3.5, peaks: [10, 40, 80, 20] },
        { id: "msecret", name: "secret.wav", type: "audio/wav", size: 5000, by: "owner", at: 10, project: "secretvault", voice: true, words: "Confidential SecretVault blueprint", seconds: 2.1, peaks: [5, 50] },
      ],
      message: [
        {
          id: "1".repeat(24), project: "harbor", from: "you", by: "owner", text: "", media: ["mharbor"], at: 20,
          went: [{ media: "mharbor", way: "sound", model: "antigravity/gemini-4-neon", why: "Sent as sound via deploy@10.9.8.7" }],
        },
        {
          id: "2".repeat(24), project: "secretvault", from: "you", by: "owner", text: "", media: ["msecret"], at: 20,
          went: [{ media: "msecret", way: "sound", model: "antigravity/gemini-4-neon", why: "Sent as sound" }],
        },
      ],
      server: [
        { id: "delta", ssh: "deploy@10.9.8.7", on: true },
      ],
    }
    for (const [k, list] of Object.entries(seedDocs)) {
      for (const d of list) ts.seed(k, d as { id: string } & Record<string, unknown>)
    }
    mkdirSync(`${srvHome}/media`, { recursive: true })
  }

  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: srvHome,
      ICHOR_HOME: srvHome,
      T3CODE_HOME: t3Home,
      ICHOR_PORT: `${port}`,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@example.invalid",
      ICHOR_EMPTY: "1",
      SPEECH: process.env.SPEECH!,
      ...ts.env,
    },
  })

  try {
    await started(`${baseUrl}/health`, app.exited)
    const as = (user: string, path: string, init: RequestInit = {}) =>
      fetch(baseUrl + path, { redirect: "manual", ...init, headers: { cookie: `ichor=${user}`, origin: baseUrl, ...init.headers } })

    // Files picked in the composer use /media/up. Their transcript must also reach Media.words.
    const picked = makeToneWav(0.5, 0.3)
    const uploaded = await as("mem", `/media/up?done=1&project=harbor&name=picked.wav&size=${picked.length}`, {
      method: "POST", headers: { "content-type": "audio/wav" }, body: picked as BodyInit,
    })
    const pickedDoc = await uploaded.json() as { words?: string; text?: string; peaks?: number[] }
    need(uploaded.ok && pickedDoc.words === "Heard picked.wav" && pickedDoc.text === pickedDoc.words && pickedDoc.peaks?.length === 64,
      `Picked audio missing words or peaks: ${JSON.stringify(pickedDoc)}`)

    // 7a. POST /media with checked seconds & peaks (non-WAV audio) + voice=done
    const fakeMp3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0])
    const upMp3 = await as("mem", `/media?name=memo.mp3&project=harbor&voice=done&seconds=12.4&peaks=5,50,100,25`, {
      method: "POST",
      headers: { "content-type": "audio/mpeg" },
      body: fakeMp3 as BodyInit,
    })
    need(upMp3.ok, `Upload mp3 failed: ${upMp3.status}`)
    const mp3Doc = await upMp3.json() as { id: string; seconds?: number; peaks?: number[]; voice?: unknown }
    need(mp3Doc.seconds === 12.4 && JSON.stringify(mp3Doc.peaks) === "[5,50,100,25]" && mp3Doc.voice === true, `Bad mp3 metadata: ${JSON.stringify(mp3Doc)}`)

    // 7b. POST /media/<id>/words?n=<index>&of=<count>
    const p0 = makeToneWav(0.5, 0.3)
    const p1 = makeToneWav(0.5, 0.3)
    // Wrong sender (owner trying to upload pieces for mem's file) -> 403
    const badSender = await as("owner", `/media/${mp3Doc.id}/words?n=0&of=2`, { method: "POST", headers: { "content-type": "audio/wav" }, body: p0 as BodyInit })
    need(badSender.status === 403, `Non-sender must get 403, got ${badSender.status}`)
    // Wrong origin -> 403
    const badOrigin = await fetch(`${baseUrl}/media/${mp3Doc.id}/words?n=0&of=2`, { method: "POST", headers: { cookie: "ichor=mem", origin: "https://evil.invalid", "content-type": "audio/wav" }, body: p0 as BodyInit })
    need(badOrigin.status === 403, `Wrong origin must get 403, got ${badOrigin.status}`)
    // Piece 0 succeeds
    const rP0 = await as("mem", `/media/${mp3Doc.id}/words?n=0&of=2`, { method: "POST", headers: { "content-type": "audio/wav" }, body: p0 as BodyInit })
    need(rP0.ok, `Piece 0 failed: ${rP0.status}`)
    const jP0 = await rP0.json() as { done: boolean; got: number }
    need(jP0.done === false && jP0.got === 1, `Expected done=false got=1: ${JSON.stringify(jP0)}`)
    // Piece 1 fails first time (503) -> can be sent again!
    const rP1Fail = await as("mem", `/media/${mp3Doc.id}/words?n=1&of=2&overlap=1`, { method: "POST", headers: { "content-type": "audio/wav" }, body: p1 as BodyInit })
    need(rP1Fail.status === 503, `Expected retryable 503 on first try of piece 1, got ${rP1Fail.status}`)
    // Retry piece 1 -> succeeds and joins into Media.words!
    const rP1Ok = await as("mem", `/media/${mp3Doc.id}/words?n=1&of=2&overlap=1`, { method: "POST", headers: { "content-type": "audio/wav" }, body: p1 as BodyInit })
    need(rP1Ok.ok, `Piece 1 retry failed: ${rP1Ok.status}`)
    const jP1 = await rP1Ok.json() as { done: boolean; words?: string }
    need(jP1.done === true && jP1.words?.toLowerCase().includes("browser part one") && jP1.words?.toLowerCase().includes("browser part two"), `Expected joined words, got ${JSON.stringify(jP1)}`)

    // 7c. Member WebSocket: sees own God's media fields + Message.went (scrubbed of server/IP), never other God's;
    //     search finds Media.words through its message; model.hear refused for member.
    const connectWs = (user: string) => {
      const msgs: any[] = []
      const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: `ichor=${user}`, origin: baseUrl } } as never)
      ws.onmessage = e => msgs.push(JSON.parse(String(e.data)))
      const until = async <T>(what: string, find: (m: any) => T, ms = 4_000): Promise<NonNullable<T>> => {
        for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) {
          for (const m of msgs) { const x = find(m); if (x) return x as NonNullable<T> }
        }
        throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(msgs.slice(-3)).slice(0, 400)}`)
      }
      const order = (name: string, x: object = {}) => ws.send(JSON.stringify({ order: name, ...x }))
      return { msgs, until, order, close: () => ws.close() }
    }

    const memWs = connectWs("mem")
    const hello = await memWs.until("mem hello", m => m.docs && m)
    const memJson = JSON.stringify(hello)
    need(!memJson.toLowerCase().includes("secretvault") && !memJson.toLowerCase().includes("blueprint") && !memJson.includes("10.9.8.7"), `Member saw leaked data: ${memJson.slice(0, 500)}`)
    const mHarbor = (hello.docs.media as any[]).find(m => m.id === "mharbor")
    need(mHarbor && mHarbor.words === "Anchor the sailboat at Harbor pier" && mHarbor.seconds === 3.5 && mHarbor.peaks?.length === 4 && mHarbor.voice === true, `Member missing media fields: ${JSON.stringify(mHarbor)}`)
    const msgHarbor = (hello.docs.message as any[]).find(m => m.id === "1".repeat(24))
    need(msgHarbor?.went?.[0]?.way === "sound" && !msgHarbor.went[0].why.includes("10.9.8.7"), `Member missing/unclean Message.went: ${JSON.stringify(msgHarbor)}`)

    // Search finds Media.words through its message for member's God, never other God's
    memWs.order("search", { ask: 1, text: "sailboat" })
    const foundOwn = await memWs.until("search sailboat", m => m.found?.ask === 1 && m.found)
    need(foundOwn.hits.some((h: any) => h.kind === "message" && h.id === "1".repeat(24)), `Search did not find Media.words through message: ${JSON.stringify(foundOwn)}`)

    memWs.order("search", { ask: 2, text: "blueprint" })
    const foundOther = await memWs.until("search blueprint", m => m.found?.ask === 2 && m.found)
    need(foundOther.hits.length === 0, `Member search leaked other God's Media.words: ${JSON.stringify(foundOther)}`)

    // Owner-only order "model.hear" refused for member
    memWs.msgs.length = 0
    memWs.order("model.hear", { model: "antigravity/gemini-4-neon" })
    const refused = await memWs.until("model.hear refused", m => m.wrong)
    need(refused === "Only the owner can do that.", `Expected owner-only refusal for model.hear, got "${refused}"`)

    memWs.close()
    console.log("PASS 7: POST /media/<id>/words, Media metrics, Media.words search, member scoping, owner-only model.hear")
  } finally {
    app.kill()
    await app.exited
    ts.close()
    rmSync(srvHome, { recursive: true, force: true })
  }

  // =========================================================================
  // 8. Token revocation & zero-leak checks
  // =========================================================================
  need(t3State.issuedTokens.length > 0, "Expected at least one MCP token issued")
  need(t3State.sessions.size === 0, `Unrevoked MCP sessions remain: ${[...t3State.sessions.keys()].join(", ")}`)
  need(t3State.revokedSessions.length === t3State.issuedTokens.length, `Issued ${t3State.issuedTokens.length} tokens but revoked ${t3State.revokedSessions.length}`)

  const curlLog = existsSync(curlArgsLog) ? readFileSync(curlArgsLog, "utf8") : ""
  for (const tok of t3State.issuedTokens) {
    need(!curlLog.includes(tok), "MCP bearer token leaked into curl command-line argv!")
  }
  need(!curlLog.includes(TOKEN_PREFIX), "Token prefix leaked into curl argv!")
  need(!curlLog.includes(STT_SECRET), "STT proxy secret leaked into curl argv!")
  const hearingRaw = readFileSync(hearingFile, "utf8")
  need(!hearingRaw.includes(TOKEN_PREFIX) && !hearingRaw.includes(STT_SECRET), "Secrets leaked into hearing.json!")
  console.log("PASS 8: every MCP token revoked; zero tokens/keys in curl argv or hearing.json")
  console.log("All sound tests passed.")
} finally {
  controlServer.stop(true)
  sttServer.stop(true)
}
