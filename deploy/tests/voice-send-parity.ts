/**
 * Isolated offline tests for voice continuation parity in src/t3.ts:
 * - opts.guard(freshRunCount) before MCP sound send and on retries / CLI fallback
 * - opts.answers preserved on confirmed pre-send sound -> CLI fallback
 * - pending-question disappearance prevents duplicate sends after MCP failure
 * - ambiguous MCP acceptance (502 / bad_rpc / generic isError / missing threadId) never duplicates
 * - definite MCP rejections (preSend / JSON-RPC -32602) fall back once safely
 * - quota/LIMIT, wrong-provider, disabledForProject, approval refusal, and gone parity
 * - Python helper parity (error codes, final_err, final_parse) when python3 is available
 */
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = process.env.ICHOR_VOICE_PARITY_ROOT
if (!root) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-voice-parity-"))
  const binDir = join(tmp, "bin")
  mkdirSync(binDir, { recursive: true })
  const realPy = Bun.spawnSync(["bash", "-c", "command -v python3"], { stdout: "pipe" }).stdout.toString().trim()
  const child = Bun.spawn([process.execPath, process.argv[1]!], {
    cwd: join(import.meta.dir, "../.."),
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      HOME: tmp,
      ICHOR_HOME: join(tmp, "ichor-home"),
      T3CODE_HOME: join(tmp, "t3"),
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      ICHOR_VOICE_PARITY_ROOT: tmp,
      __NIXOS_SET_ENVIRONMENT_DONE: "1",
      ...(realPy ? { ICHOR_TEST_PY: realPy } : {}),
      ...(process.env.USER ? { USER: process.env.USER } : {}),
    },
  })
  let code = 1
  try { code = await child.exited } finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  process.exit(code)
}

const binDir = join(root, "bin")
const ichorHome = process.env.ICHOR_HOME!
const t3Home = process.env.T3CODE_HOME!
mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
mkdirSync(join(t3Home, "userdata"), { recursive: true, mode: 0o700 })
writeFileSync(join(t3Home, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "0.1.20-parity.1" }))
writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = Parity Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")

const audioFile = join(root, "sample.wav")
writeFileSync(audioFile, Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"))
const sampleAtt = { path: audioFile, name: "note.wav", mimeType: "audio/wav", sizeBytes: 44 }

type FakeThread = {
  threadId: string
  projectId: string
  title: string
  branch: string
  status: string
  link: string
  runCount: number
  pendingRequestCount: number
  pendingQuestionRequestIds: string[]
  pendingApprovalCount?: number
  messages: { role: string; text: string }[]
}

const st = {
  sessions: new Map<string, string>(),
  revoked: [] as string[],
  projects: new Map<string, { id: string; title: string; workspaceRoot: string }>(),
  threads: new Map<string, FakeThread>(),
  uploads: new Map<string, Uint8Array>(),
  nextId: 1,
  authCalls: 0,
  mcpSendCalls: 0,
  mcpLaunchCalls: 0,
  cliSendCalls: 0,
  cliStartCalls: 0,
  showCalls: 0,
  listCalls: 0,
  failUpload: false,
  uploadStatus: 500,
  showSteps: [] as Array<{ code?: number; err?: string; out?: unknown }>,
  listHiddenUntilCall: 0,
  mcpSendHandler: undefined as undefined | ((args: Record<string, unknown>, th: FakeThread | undefined) => Response),
  mcpLaunchHandler: undefined as undefined | ((args: Record<string, unknown>) => Response),
  cliSendHandler: undefined as undefined | ((body: { id: string; message: string }, th: FakeThread | undefined) => Response),
  cliStartHandler: undefined as undefined | ((body: { path: string; title: string; branch: string; message: string }) => Response),
  onShow: undefined as undefined | (() => void),
}

const resetCounters = () => {
  st.authCalls = 0
  st.mcpSendCalls = 0
  st.mcpLaunchCalls = 0
  st.cliSendCalls = 0
  st.cliStartCalls = 0
  st.showCalls = 0
  st.listCalls = 0
  st.failUpload = false
  st.uploadStatus = 500
  st.showSteps = []
  st.listHiddenUntilCall = 0
  st.mcpSendHandler = undefined
  st.mcpLaunchHandler = undefined
  st.cliSendHandler = undefined
  st.cliStartHandler = undefined
  st.onShow = undefined
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    const p = new URL(r.url).pathname
    if (p === "/session/issue") {
      st.authCalls++
      const sid = `s-${st.nextId++}`
      const tok = `tok-secret-${crypto.randomUUID()}`
      st.sessions.set(sid, tok)
      return Response.json({ sessionId: sid, token: tok })
    }
    if (p === "/session/revoke") {
      const b = await r.json() as { sessionId?: string }
      if (b.sessionId) {
        st.sessions.delete(b.sessionId)
        st.revoked.push(b.sessionId)
      }
      return Response.json({ ok: true })
    }
    if (p === "/project/add") {
      const b = await r.json() as { path: string; title: string }
      for (const proj of st.projects.values()) {
        if (proj.workspaceRoot === b.path) return new Response("ProjectAlreadyExists", { status: 409 })
      }
      const id = `proj-${st.nextId++}`
      st.projects.set(id, { id, title: b.title, workspaceRoot: b.path })
      return Response.json({ id })
    }
    if (p === "/thread/list") {
      st.listCalls++
      const b = await r.json() as { path: string }
      const proj = [...st.projects.values()].find(x => x.workspaceRoot === b.path)
      if (st.listHiddenUntilCall > 0 && st.listCalls < st.listHiddenUntilCall) {
        return Response.json([])
      }
      return Response.json([...st.threads.values()]
        .filter(t => proj && t.projectId === proj.id)
        .map(t => ({ threadId: t.threadId, title: t.title, status: t.status, link: t.link, updatedAt: new Date().toISOString() })))
    }
    if (p === "/thread/show") {
      st.showCalls++
      st.onShow?.()
      if (st.showSteps.length) {
        const cur = st.showSteps.shift()!
        return new Response(typeof cur.out === "string" ? cur.out : JSON.stringify(cur.out ?? { err: cur.err }), { status: cur.code ?? (cur.err ? 500 : 200) })
      }
      const b = await r.json() as { id: string }
      const th = st.threads.get(b.id)
      if (!th) return new Response("The thread was not found.", { status: 404 })
      return Response.json({
        thread: {
          status: th.status,
          link: th.link,
          branch: th.branch,
          updatedAt: new Date().toISOString(),
          runCount: th.runCount,
          pendingRequestCount: th.pendingRequestCount,
          pendingQuestionRequestIds: th.pendingQuestionRequestIds,
          ...(th.pendingApprovalCount ? { pendingApprovalCount: th.pendingApprovalCount } : {}),
        },
        messages: th.messages,
      })
    }
    if (p === "/thread/send") {
      st.cliSendCalls++
      const b = await r.json() as { id: string; message: string }
      const th = st.threads.get(b.id)
      if (st.cliSendHandler) return st.cliSendHandler(b, th)
      if (!th) return new Response("The thread was not found.", { status: 404 })
      th.runCount++
      th.messages.push({ role: "user", text: b.message })
      return Response.json({ ok: true })
    }
    if (p === "/thread/start") {
      st.cliStartCalls++
      const b = await r.json() as { path: string; title: string; branch: string; message: string }
      if (st.cliStartHandler) return st.cliStartHandler(b)
      const proj = [...st.projects.values()].find(x => x.workspaceRoot === b.path)
      if (!proj) return new Response("No T3 Code project", { status: 404 })
      const threadId = `th-cli-${st.nextId++}`
      const th: FakeThread = {
        threadId,
        projectId: proj.id,
        title: b.title,
        branch: b.branch,
        status: "completed",
        link: `http://127.0.0.1/t/${threadId}`,
        runCount: 1,
        pendingRequestCount: 0,
        pendingQuestionRequestIds: [],
        messages: [{ role: "user", text: b.message }],
      }
      st.threads.set(threadId, th)
      return Response.json({ threadId })
    }
    if (p.startsWith("/upload/")) {
      if (st.failUpload) return new Response("upload failed", { status: st.uploadStatus })
      const aid = p.slice("/upload/".length)
      const bytes = new Uint8Array(await r.arrayBuffer())
      st.uploads.set(aid, bytes)
      return Response.json({ ok: true, id: aid })
    }
    if (p === "/mcp") {
      const rpc = await r.json() as { id?: number; method?: string; params?: Record<string, unknown> }
      if (rpc.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: {} } },
          { headers: { "mcp-session-id": "mcp-parity-1" } },
        )
      }
      if (rpc.method === "notifications/initialized") return new Response("", { status: 202 })
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "")
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>
        const wrap = (obj: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(obj) }] } })
        if (name === "t3_project_list") return wrap({ projects: [...st.projects.values()] })
        if (name === "t3_attachment_prepare_upload") {
          const id = `att-${st.nextId++}`
          return wrap({ attachmentId: id, relativeUrl: `/upload/${id}` })
        }
        if (name === "t3_thread_send_attachments") {
          st.mcpSendCalls++
          const th = st.threads.get(String(args.threadId ?? ""))
          if (st.mcpSendHandler) return st.mcpSendHandler(args, th)
          if (!th) return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "thread was not found" }] } })
          th.runCount++
          th.messages.push({ role: "user", text: String(args.message ?? "") })
          return wrap({ ok: true })
        }
        if (name === "t3_thread_launch") {
          st.mcpLaunchCalls++
          if (st.mcpLaunchHandler) return st.mcpLaunchHandler(args)
          const ws = args.workspaceStrategy as { branch?: string } | undefined
          const threadId = `th-mcp-${st.nextId++}`
          const th: FakeThread = {
            threadId,
            projectId: String(args.projectId ?? ""),
            title: String(args.title ?? ""),
            branch: ws?.branch ?? "",
            status: "completed",
            link: `http://127.0.0.1/t/${threadId}`,
            runCount: 1,
            pendingRequestCount: 0,
            pendingQuestionRequestIds: [],
            messages: [{ role: "user", text: String(args.message ?? "") }],
          }
          st.threads.set(threadId, th)
          return wrap({ threadId, link: th.link })
        }
      }
      return new Response("unknown mcp call", { status: 400 })
    }
    return new Response("not found", { status: 404 })
  },
})

const baseUrl = `http://127.0.0.1:${server.port}`
const vDir = join(t3Home, "runtime/versions/0.1.20-parity.1")
mkdirSync(vDir, { recursive: true, mode: 0o700 })
const fakeT3Ts = `const BASE = ${JSON.stringify(baseUrl)}
const args = process.argv.slice(2)
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
async function post(path: string, body: unknown) {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  return { code: r.status, out: await r.text() }
}
const readStdin = () => new Response(Bun.stdin.stream()).text()
if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  const r = await post("/session/issue", {}); console.log(r.out); process.exit(r.code === 200 ? 0 : 1)
}
if (args[0] === "auth" && args[1] === "session" && args[2] === "revoke") {
  await post("/session/revoke", { sessionId: args[3] ?? "" }); process.exit(0)
}
if (args[0] === "mcp" && args[1] === "url") {
  console.log(JSON.stringify({ url: BASE + "/mcp" })); process.exit(0)
}
if (args[0] === "project" && args[1] === "add") {
  const r = await post("/project/add", { path: args[2] ?? "", title: flag("--title") ?? "P" })
  if (r.code === 409) { console.error("ProjectAlreadyExists"); process.exit(1) }
  console.log(r.out); process.exit(r.code === 200 ? 0 : 1)
}
if (args[0] === "thread" && args[1] === "list") {
  const r = await post("/thread/list", { path: flag("--project") ?? "" })
  console.log(r.out); process.exit(r.code === 200 ? 0 : 1)
}
if (args[0] === "thread" && args[1] === "show") {
  const r = await post("/thread/show", { id: args[2] ?? "", messages: Number(flag("--messages") ?? "0") })
  if (r.code !== 200) { console.error(r.out); process.exit(1) }
  console.log(r.out); process.exit(0)
}
if (args[0] === "thread" && args[1] === "send") {
  const r = await post("/thread/send", { id: args[2] ?? "", message: await readStdin() })
  if (r.code !== 200) { console.error(r.out); process.exit(1) }
  console.log(r.out); process.exit(0)
}
if (args[0] === "thread" && args[1] === "start") {
  const r = await post("/thread/start", { path: args[2] ?? "", title: flag("--title") ?? "", branch: flag("--branch") ?? "", message: await readStdin() })
  if (r.code !== 200) { console.error(r.out); process.exit(1) }
  console.log(r.out); process.exit(0)
}
console.error("unsupported:", args); process.exit(1)
`
writeFileSync(join(vDir, "t3.ts"), fakeT3Ts)
const fakeT3Sh = `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(vDir, "t3.ts")}" "$@"\n`
writeFileSync(join(vDir, "t3"), fakeT3Sh)
chmodSync(join(vDir, "t3"), 0o755)
writeFileSync(join(binDir, "t3"), fakeT3Sh)
chmodSync(join(binDir, "t3"), 0o755)

const { openStore, save } = await import("../../src/store.ts")
const { LIMIT } = await import("../../src/models.ts")
const t3 = await import("../../src/t3.ts")
import type { Run } from "../../src/types.ts"

await openStore()

const bareRepo = join(root, "bare.git")
const seedRepo = join(root, "seed")
const gitInit = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `
  git init -q --bare "${bareRepo}"
  git init -q "${seedRepo}"
  git -C "${seedRepo}" checkout -q -b main
  echo "ok" > "${seedRepo}/README.md"
  git -C "${seedRepo}" add README.md
  git -C "${seedRepo}" commit -q -m init
  git -C "${seedRepo}" remote add origin "${bareRepo}"
  git -C "${seedRepo}" push -q origin main
`], { stdout: "pipe", stderr: "pipe" })
assert.equal(gitInit.exitCode, 0, gitInit.stderr.toString())

const srv = save("server", {
  id: "local",
  ssh: null,
  on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 50 },
})
const proj = save("project", {
  id: "p1",
  name: "Parity",
  url: bareRepo,
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: {
    god: "codex/gpt-6.3-astra:medium",
    leader: "codex/gpt-6.3-astra:medium",
    party: "codex/gpt-6.3-astra:medium",
    judge: "codex/gpt-6.3-astra:medium",
    helper: "codex/gpt-6.3-astra:medium",
  },
})

const mkThread = (threadId: string, extra: Partial<FakeThread> = {}): FakeThread => {
  const th: FakeThread = {
    threadId,
    projectId: "proj-1",
    title: "[Q1][T1][BUILDER] Parity",
    branch: `ichor/${threadId}`,
    status: "completed",
    link: `http://127.0.0.1/t/${threadId}`,
    runCount: 2,
    pendingRequestCount: 0,
    pendingQuestionRequestIds: [],
    messages: [],
    ...extra,
  }
  st.threads.set(threadId, th)
  return th
}

const mkRun = (thread: string, model = "codex/gpt-6.3-astra:medium"): Run => ({
  server: srv.id,
  thread,
  link: `http://127.0.0.1/t/${thread}`,
  model,
  started: Date.now(),
})

const realSleep = Bun.sleep
Bun.sleep = (async () => {}) as typeof Bun.sleep

function closeFixture() {
  Bun.sleep = realSleep
  server.stop(true)
}

export const transportFixture = { srv, proj, mkThread, mkRun, st, closeFixture }

if (import.meta.main) try {
  // 1. opts.guard blocks MCP sound send before issuing token, uploading, fallback, or CLI send.
  {
    resetCounters()
    mkThread("t-guard-1", { runCount: 7 })
    let seenCount: number | undefined
    let fbBuilt = false
    let fbNotified = false
    await assert.rejects(
      () => t3.send(mkRun("t-guard-1"), "voice body", {
        guard: curCount => { seenCount = curCount; return false },
      }, {
        attachments: [sampleAtt],
        buildFallback: async () => { fbBuilt = true; return "fallback" },
        onFallback: () => { fbNotified = true },
      }),
      e => e instanceof t3.SendCancelled,
    )
    assert.equal(seenCount, 7, "guard must receive fresh runCount on sound path")
    assert.equal(st.authCalls, 0, "cancelled sound send must not issue MCP auth session")
    assert.equal(st.mcpSendCalls, 0, "cancelled sound send must not dispatch MCP")
    assert.equal(st.cliSendCalls, 0, "cancelled sound send must not dispatch CLI")
    assert.equal(fbBuilt, false, "cancelled sound send must not run buildFallback")
    assert.equal(fbNotified, false, "cancelled sound send must not run onFallback")
  }

  // 2. Retry after preSend failure + transient show failure calls guard again before second MCP dispatch.
  {
    resetCounters()
    mkThread("t-guard-retry", { runCount: 4 })
    st.failUpload = true
    let guardCalls = 0
    st.onShow = () => {
      if (st.showCalls === 2) {
        st.showSteps.push({ code: 503, err: "ssh: connection reset by peer" })
      }
    }
    await assert.rejects(
      () => t3.send(mkRun("t-guard-retry"), "voice retry", {
        guard: () => ++guardCalls === 1,
      }, {
        attachments: [sampleAtt],
        fallbackMessage: "fallback",
      }),
      e => e instanceof t3.SendCancelled,
    )
    assert.equal(guardCalls, 2, "guard must run again before retry MCP dispatch")
    assert.equal(st.authCalls, 1, "retry cancelled before issuing second MCP session")
    assert.equal(st.mcpSendCalls, 0)
    assert.equal(st.cliSendCalls, 0)
  }

  // 3. Confirmed preSend fallback preserves opts.answers: true (does not throw Asking).
  {
    resetCounters()
    const th = mkThread("t-ans-fb", { runCount: 3, pendingRequestCount: 1, pendingQuestionRequestIds: ["q-1"] })
    st.failUpload = true
    const seenCounts: (number | undefined)[] = []
    let fbCalled = false
    await t3.send(mkRun("t-ans-fb"), "spoken answer", {
      answers: true,
      guard: cur => { seenCounts.push(cur); return true },
    }, {
      attachments: [sampleAtt],
      fallbackMessage: "typed answer fallback",
      onFallback: () => { fbCalled = true },
    })
    assert.equal(fbCalled, true)
    assert.deepEqual(seenCounts, [3, 3], "guard must run before MCP dispatch and before CLI fallback dispatch")
    assert.equal(st.mcpSendCalls, 0)
    assert.equal(st.cliSendCalls, 1)
    assert.equal(th.runCount, 4)
    assert.ok(th.messages.at(-1)?.text.includes("typed answer fallback"))
  }

  // 4. Sound path still refuses pending questions when opts.answers is false, with filtered IDs and approval flag.
  {
    resetCounters()
    mkThread("t-ask-block", { pendingRequestCount: 1, pendingApprovalCount: 1, pendingQuestionRequestIds: ["q-ok", 42 as unknown as string] })
    let caught: InstanceType<typeof t3.Asking> | undefined
    try {
      await t3.send(mkRun("t-ask-block"), "not an answer", { answers: false }, { attachments: [sampleAtt] })
    } catch (e) {
      if (e instanceof t3.Asking) caught = e
      else throw e
    }
    assert.ok(caught instanceof t3.Asking)
    assert.equal(caught.approval, true)
    assert.deepEqual(caught.pendingQuestionRequestIds, ["q-ok"])
    assert.equal(st.authCalls, 0)
    assert.equal(st.mcpSendCalls, 0)
  }

  // 5. Guard turning false after preSend failure cancels CLI fallback before t3 thread send.
  {
    resetCounters()
    mkThread("t-fb-guard", { runCount: 5, pendingRequestCount: 1, pendingQuestionRequestIds: ["q-2"] })
    st.failUpload = true
    let guardCalls = 0
    await assert.rejects(
      () => t3.send(mkRun("t-fb-guard"), "spoken answer", {
        answers: true,
        guard: () => ++guardCalls === 1,
      }, {
        attachments: [sampleAtt],
        fallbackMessage: "should not send over cli",
      }),
      e => e instanceof t3.SendCancelled,
    )
    assert.equal(guardCalls, 2)
    assert.equal(st.cliSendCalls, 0, "cancelled fallback must not invoke t3 thread send")
  }

  // 6. Pending question disappearing after ambiguous MCP failure counts as arrived (no fallback, no duplicate).
  {
    resetCounters()
    const th = mkThread("t-q-gone", { runCount: 5, pendingRequestCount: 1, pendingQuestionRequestIds: ["q-9"] })
    let fbCalled = false
    st.mcpSendHandler = () => {
      th.pendingRequestCount = 0
      th.pendingQuestionRequestIds = []
      return new Response("gateway dropped after accepting answer", { status: 502 })
    }
    await t3.send(mkRun("t-q-gone"), "voice answer", { answers: true }, {
      attachments: [sampleAtt],
      fallbackMessage: "MUST NOT DUPLICATE",
      onFallback: () => { fbCalled = true },
    })
    assert.equal(fbCalled, false)
    assert.equal(st.mcpSendCalls, 1)
    assert.equal(st.cliSendCalls, 0)
  }

  // 7a. Ambiguous 502 with delayed runCount increment polls show() and recovers without duplicating.
  {
    resetCounters()
    const th = mkThread("t-ambig-late", { runCount: 10 })
    let fbCalled = false
    let sent = ""
    st.mcpSendHandler = args => {
      sent = String(args.message)
      return new Response("gateway timeout", { status: 502 })
    }
    st.onShow = () => {
      // showCalls: 1=initial, 2=immediate post-MCP check (still 10!), 3=poll retry (now 11!)
      if (st.showCalls === 3) {
        th.runCount = 11
        th.messages.push({ role: "user", text: sent })
      }
    }
    await t3.send(mkRun("t-ambig-late"), "voice delayed", undefined, {
      attachments: [sampleAtt],
      fallbackMessage: "MUST NOT DUPLICATE",
      onFallback: () => { fbCalled = true },
    })
    assert.equal(fbCalled, false, "ambiguous MCP failure must never fall back to CLI")
    assert.equal(st.mcpSendCalls, 1, "ambiguous MCP failure must never resend MCP")
    assert.equal(st.cliSendCalls, 0, "ambiguous MCP failure must never call CLI send")
    assert.ok(st.showCalls >= 3)
  }

  // 7b. Ambiguous 502 that never becomes visible throws AgentFailure without duplicating.
  {
    resetCounters()
    mkThread("t-ambig-never", { runCount: 10 })
    let fbCalled = false
    st.mcpSendHandler = () => new Response("upstream bad gateway", { status: 502 })
    await assert.rejects(
      () => t3.send(mkRun("t-ambig-never"), "voice lost", undefined, {
        attachments: [sampleAtt],
        fallbackMessage: "MUST NOT DUPLICATE",
        onFallback: () => { fbCalled = true },
      }),
      e => e instanceof t3.SoundDeliveryUnknown && !!e.clientRequestId,
    )
    assert.equal(fbCalled, false)
    assert.equal(st.mcpSendCalls, 1)
    assert.equal(st.cliSendCalls, 0)
  }

  // 7c. Definite JSON-RPC -32602 rejection falls back once to CLI with answers preserved.
  {
    resetCounters()
    const th = mkThread("t-rpc-rej", { runCount: 2, pendingRequestCount: 1, pendingQuestionRequestIds: ["q-rej"] })
    let fbCalled = false
    st.mcpSendHandler = () => Response.json({ jsonrpc: "2.0", id: 500, error: { code: -32602, message: "unsupported attachment" } })
    await t3.send(mkRun("t-rpc-rej"), "voice rejected", { answers: true }, {
      attachments: [sampleAtt],
      fallbackMessage: "rejected fallback words",
      onFallback: () => { fbCalled = true },
    })
    assert.equal(fbCalled, true)
    assert.equal(st.mcpSendCalls, 1)
    assert.equal(st.cliSendCalls, 1)
    assert.equal(th.runCount, 3)
  }

  // 7d. Approval refusal in MCP isError throws typed AgentFailure without fallback or retry.
  {
    resetCounters()
    mkThread("t-mcp-app", { runCount: 1, pendingRequestCount: 1, pendingQuestionRequestIds: [] })
    let fbCalled = false
    st.mcpSendHandler = () => Response.json({
      jsonrpc: "2.0",
      id: 500,
      result: { isError: true, content: [{ type: "text", text: "Thread t-mcp-app is waiting on a permission approval." }] },
    })
    await assert.rejects(
      () => t3.send(mkRun("t-mcp-app"), "answer", { answers: true }, {
        attachments: [sampleAtt],
        fallbackMessage: "never",
        onFallback: () => { fbCalled = true },
      }),
      e => e instanceof t3.AgentFailure && e.refusal === "approval",
    )
    assert.equal(fbCalled, false)
    assert.equal(st.mcpSendCalls, 1)
    assert.equal(st.cliSendCalls, 0)
  }

  // 7e. Gone error in MCP isError throws typed AgentFailure(gone:"agent") immediately.
  {
    resetCounters()
    mkThread("t-mcp-gone", { runCount: 1 })
    let fbCalled = false
    st.mcpSendHandler = () => Response.json({
      jsonrpc: "2.0",
      id: 500,
      result: { isError: true, content: [{ type: "text", text: "The thread was not found." }] },
    })
    await assert.rejects(
      () => t3.send(mkRun("t-mcp-gone"), "answer", undefined, {
        attachments: [sampleAtt],
        fallbackMessage: "never",
        onFallback: () => { fbCalled = true },
      }),
      e => e instanceof t3.AgentFailure && e.gone === "agent",
    )
    assert.equal(fbCalled, false)
    assert.equal(st.mcpSendCalls, 1)
    assert.equal(st.cliSendCalls, 0)
  }

  // 8. Quota/LIMIT parity: long JSON limit in MCP isError AND HTTP 429; wrong provider stays non-limit; disabled breaks without fallback.
  {
    for (const provider of ["codex", "anthropic"]) {
      for (const mode of ["isError", "http429"] as const) {
        resetCounters()
        const id = `t-lim-${provider}-${mode}`
        mkThread(id, { runCount: 1 })
        let fbCalled = false
        const payload = JSON.stringify({ provider, message: "Try again later. ".repeat(36), code: "usage_limit_reached" })
        st.mcpSendHandler = () => mode === "isError"
          ? Response.json({ jsonrpc: "2.0", id: 500, result: { isError: true, content: [{ type: "text", text: payload }] } })
          : new Response(payload, { status: 429 })
        let why = ""
        try {
          await t3.send(mkRun(id, "codex/gpt-6.3-astra:medium"), "hello", undefined, {
            attachments: [sampleAtt],
            fallbackMessage: "never",
            onFallback: () => { fbCalled = true },
          })
        } catch (e) {
          why = e instanceof Error ? e.message : String(e)
        }
        assert.equal(fbCalled, false, `${id}: must not fall back`)
        assert.equal(st.mcpSendCalls, 1, `${id}: must not retry`)
        assert.equal(st.cliSendCalls, 0, `${id}: must not call CLI send`)
        assert.equal(LIMIT.test(why, "codex/gpt-6.3-astra:medium"), provider === "codex", `${id}: wrong LIMIT verdict for ${why}`)
      }
    }

    resetCounters()
    mkThread("t-disabled", { runCount: 1 })
    let fbCalled = false
    st.mcpSendHandler = () => Response.json({
      jsonrpc: "2.0",
      id: 500,
      result: { isError: true, content: [{ type: "text", text: 'provider instance "codex" is disabled for project p1' }] },
    })
    await assert.rejects(
      () => t3.send(mkRun("t-disabled"), "hello", undefined, {
        attachments: [sampleAtt],
        fallbackMessage: "never",
        onFallback: () => { fbCalled = true },
      }),
      e => e instanceof t3.AgentFailure && /disabled for project/.test(e.diagnostic ?? ""),
    )
    assert.equal(fbCalled, false)
    assert.equal(st.mcpSendCalls, 1)
    assert.equal(st.cliSendCalls, 0)
  }

  // 9. start() sound path: ambiguous 502 with delayed thread visibility does not duplicate; missing threadId is ambiguous; limit does not retry/fall back.
  {
    resetCounters()
    st.listHiddenUntilCall = 3 // list 1=pre-launch, list 2=immediate post-502 check, list 3=poll recovers!
    let fbCalled = false
    st.mcpLaunchHandler = args => {
      const ws = args.workspaceStrategy as { branch?: string } | undefined
      const threadId = `th-delayed-${st.nextId++}`
      st.threads.set(threadId, {
        threadId,
        projectId: String(args.projectId ?? ""),
        title: String(args.title ?? ""),
        branch: ws?.branch ?? "",
        status: "preparing",
        link: `http://127.0.0.1/t/${threadId}`,
        runCount: 0,
        pendingRequestCount: 0,
        pendingQuestionRequestIds: [],
        messages: [],
      })
      return new Response("upstream timeout", { status: 502 })
    }
    const startedRun = await t3.start(srv, proj, {
      title: "[Q1][T2][BUILDER] Delayed launch",
      message: "go",
      model: "codex/gpt-6.3-astra:medium",
      base: "origin/main",
      branch: "ichor/delayed-launch",
      sound: { attachments: [sampleAtt], fallbackMessage: "NEVER LAUNCH CLI", onFallback: () => { fbCalled = true } },
    })
    assert.equal(fbCalled, false)
    assert.equal(st.mcpLaunchCalls, 1)
    assert.equal(st.cliStartCalls, 0)
    assert.ok(startedRun.thread.startsWith("th-delayed-"))

    // 9b. ok:true with missing threadId must not fall back to CLI launch.
    resetCounters()
    let fbNoId = false
    st.mcpLaunchHandler = () => Response.json({ jsonrpc: "2.0", id: 500, result: { content: [{ type: "text", text: "{}" }] } })
    await assert.rejects(
      () => t3.start(srv, proj, {
        title: "[Q1][T3][BUILDER] No thread id",
        message: "go",
        model: "codex/gpt-6.3-astra:medium",
        base: "origin/main",
        branch: "ichor/no-thread-id",
        sound: { attachments: [sampleAtt], fallbackMessage: "NEVER", onFallback: () => { fbNoId = true } },
      }),
      e => e instanceof t3.SoundDeliveryUnknown && !!e.clientRequestId,
    )
    assert.equal(fbNoId, false)
    assert.equal(st.mcpLaunchCalls, 1)
    assert.equal(st.cliStartCalls, 0)

    // 9c. Quota limit on MCP launch does not retry or fall back.
    resetCounters()
    let fbLimit = false
    const limPayload = JSON.stringify({ provider: "codex", message: "Try again later. ".repeat(36), code: "usage_limit_reached" })
    st.mcpLaunchHandler = () => Response.json({
      jsonrpc: "2.0",
      id: 500,
      result: { isError: true, content: [{ type: "text", text: limPayload }] },
    })
    let launchWhy = ""
    try {
      await t3.start(srv, proj, {
        title: "[Q1][T4][BUILDER] Limit launch",
        message: "go",
        model: "codex/gpt-6.3-astra:medium",
        base: "origin/main",
        branch: "ichor/limit-launch",
        sound: { attachments: [sampleAtt], fallbackMessage: "NEVER", onFallback: () => { fbLimit = true } },
      })
    } catch (e) {
      launchWhy = e instanceof Error ? e.message : String(e)
    }
    assert.equal(fbLimit, false)
    assert.equal(st.mcpLaunchCalls, 1)
    assert.equal(st.cliStartCalls, 0)
    assert.equal(LIMIT.test(launchWhy, "codex/gpt-6.3-astra:medium"), true, `Expected LIMIT match for: ${launchWhy}`)

    // 9d. cliStart must not retry a LIMIT error that happens to include a transient word.
    resetCounters()
    st.cliStartHandler = () => new Response("Codex API: usage limit reached (temporarily unavailable)", { status: 429 })
    let cliWhy = ""
    try {
      await t3.start(srv, proj, {
        title: "[Q1][T5][BUILDER] CLI limit no retry",
        message: "go",
        model: "codex/gpt-6.3-astra:medium",
        base: "origin/main",
        branch: "ichor/cli-limit-no-retry",
      })
    } catch (e) {
      cliWhy = e instanceof Error ? e.message : String(e)
    }
    assert.equal(st.cliStartCalls, 1, "cliStart must not retry on LIMIT even with transient words")
    assert.equal(LIMIT.test(cliWhy, "codex/gpt-6.3-astra:medium"), true, `Expected LIMIT match for: ${cliWhy}`)
  }

  // 10. Verify every issued MCP session token was revoked.
  assert.equal(st.sessions.size, 0, `Unrevoked MCP sessions remain: ${st.sessions.size}`)

  // 11. Verify Python helper parity when python3 is installed.
  const pyBin = process.env.ICHOR_TEST_PY || "python3"
  const pyCheck = Bun.spawnSync([pyBin, "-c", "import json, re, sys"], { stdout: "pipe", stderr: "pipe" })
  if (pyCheck.exitCode === 0) {
    const t3Src = await Bun.file(join(import.meta.dir, "../../src/t3.ts")).text()
    const pyBlock = t3Src.match(/cat > "\$tmp\/helper\.py" <<'PY'\n([\s\S]*?)\nPY/)?.[1]
    assert.ok(pyBlock, "Could not extract helper.py from src/t3.ts")
    const pyDir = join(root, "py-parity")
    mkdirSync(pyDir, { recursive: true })
    const pyScript = pyBlock.replaceAll("\\\\", "\\")
    writeFileSync(join(pyDir, "helper.py"), pyScript)
    writeFileSync(join(pyDir, "body.json"), JSON.stringify({ id: 500 }))
    writeFileSync(join(pyDir, "req.json"), JSON.stringify({ mode: "send" }))
    writeFileSync(join(pyDir, "res.out"), JSON.stringify({ jsonrpc: "2.0", id: 500, error: { code: -32602, message: "bad param Bearer secret123" } }))
    const rej = Bun.spawnSync([pyBin, join(pyDir, "helper.py"), "final_parse", pyDir], { stdout: "pipe", stderr: "pipe" })
    assert.equal(rej.exitCode, 1)
    assert.equal(rej.stdout.toString().trim(), "rejected", rej.stderr.toString())
    writeFileSync(join(pyDir, "res.out"), JSON.stringify({ jsonrpc: "2.0", id: 500, result: { isError: true, content: [{ type: "text", text: "boom\nline2" }] } }))
    const amb = Bun.spawnSync([pyBin, join(pyDir, "helper.py"), "final_parse", pyDir], { stdout: "pipe", stderr: "pipe" })
    assert.equal(amb.exitCode, 1)
    assert.equal(amb.stdout.toString().trim(), "", amb.stderr.toString())
    const limBody = JSON.stringify({ provider: "codex", message: "Try again later. ".repeat(36), code: "usage_limit_reached" })
    writeFileSync(join(pyDir, "res.out"), limBody)
    const ferr = Bun.spawnSync([pyBin, join(pyDir, "helper.py"), "final_err", pyDir], { stdout: "pipe", stderr: "pipe" })
    assert.equal(ferr.exitCode, 1, ferr.stderr.toString())
    assert.equal(ferr.stdout.toString().trim(), "limit codex")
  }

  console.log("PASS: voice-send-parity (guard, answers, pending drop, ambiguous safety, quota/LIMIT, python helper)")
} finally {
  closeFixture()
}
