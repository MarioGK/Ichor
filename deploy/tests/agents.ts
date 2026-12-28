/**
 * Unit and live-server checks for Quest 15 Task 1:
 * - hideAsync boundary safety across 16 KB pieces and event-loop yielding
 * - assignTurns, splitResult, splitParts (```diff preservation), 120K message limit, 2 MB transcript limit
 * - owner-view.ts, the browser border (Run.link, Quest.agents, Project.turns stripped; legacy engine T3 Code text scrubbed;
 *   user words and server settings error preserved; /api/* keeps its data)
 * - /agents/* HTTP routes (401 unauth, 404 guest/wrong/cross-quest, cache-control: no-store, pagination, parts, have/same, gone)
 * - agent.say guest refusal & non-running refusal
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { assignTurns, buildTranscript, splitParts, splitResult, type StoredTranscript } from "../../src/agents.ts"
import { forOwner, scrubEngineText } from "../../src/owner-view.ts"
import { hide, hideAsync, looksSecret } from "../../src/secret.ts"
import type { Project, Quest, Routine, Server, Task } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { python } from "../live-kit.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

// --- 1. hideAsync across piece boundaries ---

const boundarySecrets = [
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----",
  "-----BEGIN OPENSSH PRIVATE KEY-----\nunclosed-key-material-line1\nline2",
  `sk_${"live_"}BoundarySecretKey1234567890`,
  `ghp_${"BoundaryGitHubToken1234567890"}`,
  "AKIAIOSFODNN7EXAMPLE",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  "postgres://alice:BorderPass99!@db.local:5432/app",
  "Authorization: Bearer BorderBearerToken1234567890",
  "password:\nBorderNewlinePass99!",
  "api_key = \"BorderKey_123456\"",
  "https://x.test/cb?token=BorderUrlTok123456&ok=1",
  "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
]

for (const sec of boundarySecrets) {
  // Place secret starting at several offsets right around the 16,384-char piece boundary.
  for (const padLen of [16_360, 16_378, 16_380, 16_383, 16_384]) {
    const pad = `${"line of plain text here.\n".repeat(Math.floor(padLen / 25))}${"x".repeat(padLen % 25)}`
    const sample = `${pad} ${sec} trailing plain text.\n${"more plain text.\n".repeat(200)}`
    const expected = hide(sample)
    const got = await hideAsync(sample)
    need(got === expected, `hideAsync mismatch at pad=${padLen} for secret "${sec.slice(0, 24)}":\n  diff at first mismatch`)
    need(!looksSecret(got), `hideAsync left a secret visible at pad=${padLen} for "${sec.slice(0, 24)}"`)
  }
}

// Verify hideAsync yields to timers on long input (~100 KB).
{
  const big = "ordinary line without any key in it at all.\n".repeat(2_500)
  let timerRan = false
  const t = setTimeout(() => { timerRan = true }, 0)
  const out = await hideAsync(big)
  clearTimeout(t)
  need(out === big, "hideAsync altered plain 100 KB text.")
  need(timerRan, "hideAsync did not yield to the event loop on a 100 KB text.")
}

// --- 2. assignTurns, splitResult, splitParts (```diff) ---

{
  const turns = assignTurns([
    { role: "user", runId: "r1:ordinal:1", text: "prompt" },
    { role: "assistant", runId: "r1:ordinal:1", text: "first part" },
    { role: "assistant", runId: "r1:ordinal:1", text: "second part" },
    { role: "assistant", runId: "r2:ordinal:2", text: "turn without user msg" },
    { role: "user", text: "next user without runId" },
    { role: "assistant", runId: "r3:ordinal:3", text: "turn 3 answer" },
  ])
  need(JSON.stringify(turns) === JSON.stringify([1, 1, 1, 2, 3, 3]), `Unexpected assignTurns: ${JSON.stringify(turns)}`)

  // Fallback without runId
  const legacyTurns = assignTurns([
    { role: "user", text: "u1" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a2a" },
    { role: "assistant", text: "a2b" },
  ])
  need(JSON.stringify(legacyTurns) === JSON.stringify([1, 1, 2, 2, 2]), `Unexpected legacy assignTurns: ${JSON.stringify(legacyTurns)}`)
}

{
  const msg = `Look at this diff:\n\n\`\`\`diff\n-old\n+new\n\`\`\`\n\nEarlier JSON:\n\`\`\`json\n{"old":1}\n\`\`\`\n\nAll done.\n\n\`\`\`json\n{"done":true,"result":"Built it.","summary":"Includes \`\`\`code\`\`\` safely"}\n\`\`\``
  const sp = splitResult(msg)
  need(sp.result?.done === true && sp.result?.result === "Built it.", `splitResult did not parse last json: ${JSON.stringify(sp)}`)
  need(sp.text.includes("```diff\n-old\n+new\n```"), "splitResult dropped diff block.")
  need(sp.text.includes('{"old":1}'), "splitResult removed earlier json block.")
  need(!sp.text.includes('"Built it."'), `splitResult repeated final json in text: ${sp.text}`)

  const pure = splitResult('{"passed":true,"evidence":["ok"]}')
  need(pure.result?.passed === true && pure.text === "", `splitResult failed on pure json: ${JSON.stringify(pure)}`)
}

{
  // Short ```diff block near boundary stays whole (never split mid-block).
  const lead = `${"a".repeat(95)}\n`.repeat(155) // ~14,880 chars
  const diffBlock = "```diff\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2\n```\n"
  const tail = "After diff.\n".repeat(400)
  const full = lead + diffBlock + tail
  const parts = splitParts(full, 16_000)
  need(parts.join("") === full, "splitParts did not round-trip short diff text.")
  const diffPart = parts.find(p => p.includes("```diff"))
  need(diffPart && diffPart.includes("-const a = 1") && diffPart.includes("+const a = 2") && diffPart.includes("```\n"),
    "Short ```diff block was split across parts.")

  // Huge ```diff block (> 16 KB) is cut strictly at end of a line.
  const hugeDiff = `\`\`\`diff\n${"+added line number 12345678901234567890\n".repeat(800)}\`\`\`\n`
  const hugeParts = splitParts(hugeDiff, 16_000)
  need(hugeParts.length >= 2 && hugeParts.join("") === hugeDiff, "splitParts did not round-trip huge diff.")
  for (let i = 0; i < hugeParts.length - 1; i++) {
    need(hugeParts[i]!.endsWith("\n"), `Huge diff part ${i} did not end on a line boundary.`)
  }
}

// --- 3. buildTranscript: secret redaction, 120K message cap, 2 MB transcript cap, God turn filtering ---

{
  const hugeSecret = `sk_${"live_"}HugeTranscriptSecret123456789`
  const jsonSecret = `sk_${"live_"}JsonSecret123456789012`
  const hugeMsg = `${"hello world line\n".repeat(8_000)}${hugeSecret}`
  need(hugeMsg.length > 120_000, "Test huge message must exceed 120,000 chars.")
  const { transcript: t1 } = await buildTranscript({
    thread: { status: "completed", link: "t3://x", updatedAt: new Date().toISOString() },
    messages: [
      { role: "user", runId: "r:ordinal:1", text: `Prompt with ghp_${"PromptSecret123456789"}` },
      { role: "assistant", runId: "r:ordinal:1", text: `${hugeMsg}\n\n\`\`\`json\n{"done":true,"summary":"has ${jsonSecret}"}\n\`\`\`` },
    ],
  })
  need(t1.messages.length === 2, "Expected 2 messages.")
  need(t1.messages[0]!.who === "told" && !t1.messages[0]!.text.includes("PromptSecret"), "Prompt secret not hidden.")
  need(t1.messages[1]!.who === "agent" && t1.messages[1]!.cut === true && t1.messages[1]!.text.length <= 120_000, "Huge message not trimmed to 120K.")
  need(!JSON.stringify(t1).includes(hugeSecret) && !JSON.stringify(t1).includes(jsonSecret), "Secret leaked into stored transcript or parsed result.")
  need(t1.messages[1]!.result?.done === true && String(t1.messages[1]!.result?.summary).includes("(hidden)"), "Result JSON secret not hidden.")

  // 2 MB transcript cap: first message + newest stay, middle omitted.
  const msgs = [{ role: "user", runId: "r:ordinal:1", text: "FIRST_PROMPT_MUST_STAY" }]
  for (let i = 1; i <= 30; i++) {
    msgs.push({ role: "assistant", runId: "r:ordinal:1", text: `MSG_${i}: ${"ordinary log line here.\n".repeat(4_000)}` })
  }
  const { transcript: t2 } = await buildTranscript({
    thread: { status: "completed", link: "t3://x", updatedAt: new Date().toISOString() },
    messages: msgs,
  })
  need(t2.cut === true && (t2.omitted ?? 0) > 0, `Expected 2 MB cap to omit messages: ${JSON.stringify({ cut: t2.cut, omitted: t2.omitted, size: t2.size })}`)
  need(t2.size <= 2 * 1024 * 1024, `Transcript exceeded 2 MB: ${t2.size}`)
  need(t2.messages[0]!.text === "FIRST_PROMPT_MUST_STAY", "First message was not kept under 2 MB cap.")
  need(t2.messages.at(-1)!.text.startsWith("MSG_30:"), "Newest message was not kept under 2 MB cap.")
  need(!!t2.cutWhy && t2.cutWhy.includes("2 MB"), `cutWhy did not describe truncation: ${t2.cutWhy}`)

  // God turn filtering: keeps only the selected turn.
  const { transcript: tGod, ordinal } = await buildTranscript({
    thread: { status: "completed", link: "t3://g", updatedAt: new Date().toISOString() },
    messages: [
      { role: "user", runId: "g:ordinal:1", text: "turn 1 prompt" },
      { role: "assistant", runId: "g:ordinal:1", text: "turn 1 reply" },
      { role: "user", runId: "g:ordinal:2", text: "turn 2 prompt" },
      { role: "assistant", runId: "g:ordinal:2", text: "turn 2 reply" },
    ],
  }, { isGod: true })
  need(ordinal === 2 && tGod.messages.length === 2 && tGod.messages[0]!.text === "turn 2 prompt", `God turn filter wrong: ${JSON.stringify({ ordinal, msgs: tGod.messages })}`)
}

// --- 4. scrubEngineText & forOwner unit checks ---

{
  need(scrubEngineText("T3 Code on gamma started nothing: timeout") === "The server gamma started nothing: timeout", "scrub started nothing failed")
  need(scrubEngineText("The thread is gone from T3 Code.") === "The agent is gone.", "scrub gone failed")
  need(scrubEngineText("outside T3 Code's worktree folder") === "outside the worktree folder", "scrub worktree failed")
  need(!scrubEngineText("Open https://t3.codes/t/123 in T3 Code").toLowerCase().includes("t3"), "scrub left t3 mention/url")

  const srv: Server = { id: "gamma", ssh: null, on: true, load: { at: 1, online: false, cores: 4, load1: 0, freeGb: 8, totalGb: 16, error: "T3 Code does not run there." } }
  const outSrv = forOwner("server", srv)
  need(outSrv.load?.error === "T3 Code does not run there.", "Server settings error must keep T3 Code name.")
}

// --- 5. Live server test: browser border, /agents/* auth/guest/404/no-store/pagination/parts/gone, agent.say ---

const interpreter = python()
need(interpreter, "The full thread test needs Python 3.")
const tmp = mkdtempSync("/tmp/ichor-agents-test-")
const port = 25_000 + Math.floor(Math.random() * 15_000)
const url = `http://127.0.0.1:${port}`
const ts = fakeTs()
let asked = new URLSearchParams()
const fakeOAuth = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 0,
  async fetch(r): Promise<Response> {
    const u = new URL(r.url)
    const path = u.pathname
    if (path.startsWith("/databases/") || path === "/buckets" || path.startsWith("/buckets/")) {
      return fetch(new URL(path + u.search, ts.url), r)
    }
    if (path === "/oauth/userinfo") return Response.json({ sub: "guest-a1", email: "guest@example.com", email_verified: true, name: "Guest" })
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
    const claims = { iss: oauthUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-a1", nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const oauthUrl = `http://127.0.0.1:${fakeOAuth.port}`

const spawnApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe",
  env: {
    PATH: process.env.PATH!, HOME: tmp, ICHOR_HOME: tmp, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1",
    TS_URL: oauthUrl, TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    TS_KEY: ts.apiKey, TS_DATABASE: ts.database,
  },
})

let app = spawnApp()
async function waitReady() {
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(i < 3_000 && app.exitCode === null, "Ichor did not start.")
    await Bun.sleep(20)
  }
}
const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })
function connectWs(cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
      for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(10)) {
        for (const m of told) { const x = find(m, told); if (x) return x as NonNullable<T> }
      }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}

try {
  await waitReady()
  const key = readFileSync(`${tmp}/key`, "utf8")
  const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
  need(ownerCookie, "Owner sign-in failed.")

  // Create project + room + guest via first boot, then seed rich docs + transcripts and restart.
  const ws0 = connectWs(ownerCookie)
  await ws0.until("no hello", m => m.docs)
  ws0.order("project", { url: "https://example.invalid/repo.git", name: "Repo" })
  const proj = await ws0.until("no project", m => m.kind === "project" && m.doc)
  ws0.order("people.add", { project: proj.id, email: "guest@example.com" })
  await ws0.until("nobody was added", m => (m.kind === "project" && (m.doc?.expected ?? m.set?.expected)?.length) || undefined)
  const start = await stay("/auth/login"), login = cookieOf(start, "ichor-login")
  asked = new URL(start.headers.get("location") ?? url).searchParams
  const back = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: login } })
  const guestCookie = cookieOf(back, "ichor")
  need(guestCookie, "Guest sign-in failed.")
  ws0.close()

  app.kill()
  await app.exited

  // Write two gzipped transcripts (one with 75 messages + a long message with ```diff for pagination/parts, one for God).
  mkdirSync(`${tmp}/transcripts`, { recursive: true })
  const longText = `${"Long builder log line.\n".repeat(900)}\`\`\`diff\n-oldLine\n+newLine\n\`\`\`\n${"Tail line.\n".repeat(200)}`
  const questMsgs: StoredTranscript["messages"] = [
    { turn: 1, who: "told", text: "Initial task prompt" },
  ]
  for (let i = 1; i <= 73; i++) {
    questMsgs.push({ turn: 1, who: i % 2 ? "agent" : "owner", text: `Step message #${i}` })
  }
  questMsgs.push({
    turn: 2,
    who: "agent",
    text: longText,
    result: { done: true, result: "Finished everything." },
  })
  const qTranscript: StoredTranscript = { v: 1, messages: questMsgs, size: 40_000 }
  writeFileSync(`${tmp}/transcripts/tr-quest-1`, Bun.gzipSync(Buffer.from(JSON.stringify(qTranscript), "utf8")))

  const godTranscript: StoredTranscript = {
    v: 1,
    messages: [
      { turn: 2, who: "told", text: "New notes for turn 2" },
      { turn: 2, who: "agent", text: "Thinking through the request.", result: { reply: "Posted quest 1." } },
    ],
    size: 200,
  }
  writeFileSync(`${tmp}/transcripts/tr-god-1`, Bun.gzipSync(Buffer.from(JSON.stringify(godTranscript), "utf8")))

  const now = Date.now()
  // Server with T3 Code error (must be kept in server settings!)
  const srvDoc: Server = {
    id: "gamma", ssh: null, on: true,
    load: { at: now, online: false, cores: 8, load1: 0, freeGb: 16, totalGb: 32, error: "T3 Code does not run there." },
  }
  ts.seed("server", srvDoc)

  // Project with god.link, memberGod.link, and turns
  let pDoc = ts.get<Project>("project", proj.id)
  for (const end = Date.now() + 2_000; !pDoc && Date.now() < end; await Bun.sleep(20)) {
    pDoc = ts.get<Project>("project", proj.id)
  }
  need(pDoc, `Project ${proj.id} did not flush to fake TerraScale.`)
  pDoc.god = { server: "gamma", thread: "thr-god", link: "https://t3.codes/t/god", model: "claude/opus", started: 1000, ended: 2000 }
  pDoc.memberGod = { server: "gamma", thread: "thr-hall", link: "https://t3.codes/t/hall", model: "claude/opus", started: 3000, ended: 4000 }
  pDoc.leaving = [{ server: "gamma", thread: "thr-leaving", link: "https://t3.codes/t/leaving", model: "claude/opus", started: 500, ended: 900 }]
  pDoc.godTurns = [{ started: 1000, ended: 2000, thread: "thr-god", server: "gamma", model: "claude/opus", state: "done", transcript: "tr-god-1", size: 200 }]
  ts.seed("project", pDoc)

  // Quest 1 with all run links, agents, legacy engine T3 Code text, and user-written T3 Code text
  const q1: Quest = {
    id: "q-agents-1", n: 1, project: proj.id, title: "Keep user title T3 Code", goal: "Keep goal T3 Code",
    words: ["User wrote T3 Code and t3.codes here"],
    state: "delivered", round: 1, at: now - 5000, ended: now - 1000,
    base: "1111111111111111111111111111111111111111",
    commit: "2222222222222222222222222222222222222222",
    why: "T3 Code on gamma started nothing: boom",
    leader: { server: "gamma", thread: "thr-leader-1", link: "https://t3.codes/t/leader1", model: "claude/opus", started: 100, ended: 200 },
    judge: { server: "gamma", thread: "thr-judge-1", link: "https://t3.codes/t/judge1", model: "claude/opus", started: 500, ended: 600 },
    short: { judged: "2222222222222222222222222222222222222222", by: { server: "gamma", thread: "thr-judge-1", link: "https://t3.codes/t/shortby", model: "claude/opus", started: 500, ended: 600 } },
    events: [{ at: now - 3000, what: "lost", why: "The thread is gone from T3 Code." }],
    cleanup: {
      tries: 1, at: now - 500,
      left: [
        { kind: "thread", server: "gamma", thread: "thr-left", link: "https://t3.codes/t/left", why: "still running" },
        { kind: "worktree", server: "gamma", path: "/tmp/wt", why: "outside T3 Code's worktree folder", final: true },
      ],
    },
    agents: [
      { thread: "thr-builder-1", role: "builder", n: 1, server: "gone-srv", model: "claude/opus", started: 300, ended: 400, state: "done", transcript: "tr-quest-1", size: 40_000 },
      { thread: "thr-leader-1", role: "leader", server: "gamma", model: "claude/opus", started: 100, ended: 200, state: "done" },
    ],
  }
  const q2: Quest = {
    id: "q-agents-2", n: 2, project: proj.id, title: "Other quest", goal: "Other", state: "working", round: 1, at: now - 4000,
    agents: [{ thread: "thr-other-quest", role: "leader", server: "gamma", model: "claude/opus", started: 150, state: "running" }],
  }
  const t1: Task = {
    id: "q-agents-1-1", quest: "q-agents-1", n: 1, title: "Build it", brief: "Do it", after: [], state: "done", tries: 1,
    why: "The thread is gone from T3 Code.",
    tried: ["T3 Code on gamma did not take the message: busy"],
    run: { server: "gone-srv", thread: "thr-builder-1", link: "https://t3.codes/t/builder1", model: "claude/opus", started: 300, ended: 400 },
    check: { server: "gamma", thread: "thr-check-1", link: "https://t3.codes/t/check1", model: "claude/haiku", started: 410, ended: 450 },
  }
  const routine1: Routine = {
    id: "r-agents-1", project: proj.id, kind: "tidy", state: "failed", at: now - 2000, ended: now - 1500,
    why: "T3 Code on gamma started nothing: offline",
    run: { server: "gamma", thread: "thr-care-1", link: "https://t3.codes/t/care1", model: "claude/haiku", started: 700, ended: 750 },
  }
  ts.seed("quest", q1)
  ts.seed("quest", q2)
  ts.seed("task", t1)
  ts.seed("routine", routine1)
  ts.seed("message", {
    id: "aaaaaaaaaaaaaaaaaaaa1001", project: proj.id, from: "god", text: "Open the thread in T3 Code https://t3.codes/t/msg1", turn: 1000, at: now - 8000,
  })
  ts.seed("message", {
    id: "aaaaaaaaaaaaaaaaaaaa1002", project: proj.id, from: "you", by: "owner", text: "User asked about T3 Code and t3.codes", at: now - 7000,
  })

  app = spawnApp()
  await waitReady()

  const owner = connectWs(ownerCookie)
  const hello = await owner.until("Owner got no hello.", m => m.docs && m)
  const guest = connectWs(guestCookie)
  await guest.until("Guest got no hello.", m => m.docs)

  // Check browser border on hello!
  const hProj = hello.docs.project.find((p: any) => p.id === proj.id)
  const hQ1 = hello.docs.quest.find((q: any) => q.id === "q-agents-1")
  const hT1 = hello.docs.task.find((t: any) => t.id === "q-agents-1-1")
  const hR1 = hello.docs.routine.find((r: any) => r.id === "r-agents-1")
  const hSrv = hello.docs.server.find((s: any) => s.id === "gamma")
  const hGodMsg = hello.docs.message.find((m: any) => m.id === "aaaaaaaaaaaaaaaaaaaa1001")
  const hYouMsg = hello.docs.message.find((m: any) => m.id === "aaaaaaaaaaaaaaaaaaaa1002")

  need(hProj && !("turns" in hProj) && !("godTurns" in hProj) && !("link" in hProj.god) && !("link" in hProj.memberGod) && !("link" in hProj.leaving[0]), `Project leaked link/turns: ${JSON.stringify(hProj)}`)
  need(hQ1 && !("agents" in hQ1) && !("link" in hQ1.leader) && !("link" in hQ1.judge) && !("link" in hQ1.short.by) && !("link" in hQ1.cleanup.left[0]), `Quest leaked link/agents: ${JSON.stringify(hQ1)}`)
  need(hT1 && !("link" in hT1.run) && !("link" in hT1.check), `Task leaked link: ${JSON.stringify(hT1)}`)
  need(hR1 && !("link" in hR1.run), `Routine leaked link: ${JSON.stringify(hR1)}`)
  need(hQ1.why === "The server gamma started nothing: boom", `Quest legacy why not scrubbed: ${hQ1.why}`)
  need(hQ1.events[0].why === "The agent is gone.", `Quest event why not scrubbed: ${hQ1.events[0].why}`)
  need(hQ1.cleanup.left[1].why === "outside the worktree folder", `Cleanup why not scrubbed: ${hQ1.cleanup.left[1].why}`)
  need(hQ1.title === "Keep user title T3 Code" && hQ1.words[0] === "User wrote T3 Code and t3.codes here", "User quest words were altered!")
  need(hT1.why === "The agent is gone." && hT1.tried[0] === "The server gamma did not take the message.", `Task legacy text not scrubbed: ${JSON.stringify(hT1)}`)
  need(hR1.why === "The server gamma started nothing: offline", `Routine legacy why not scrubbed: ${hR1.why}`)
  need(hGodMsg && !hGodMsg.text.includes("T3 Code") && !hGodMsg.text.includes("t3.codes") && hGodMsg.turn === 1000, `God message not scrubbed or missing turn: ${JSON.stringify(hGodMsg)}`)
  need(hYouMsg && hYouMsg.text === "User asked about T3 Code and t3.codes", "Person's message was altered!")
  need(hSrv?.load?.error === "T3 Code does not run there.", "Server settings error lost T3 Code mention!")

  // Check search & older borders too
  owner.order("older", { project: proj.id, before: now })
  const olderRes = await owner.until("No older response", m => m.older && m)
  const oldGod = olderRes.older.find((m: any) => m.id === "aaaaaaaaaaaaaaaaaaaa1001")
  const oldYou = olderRes.older.find((m: any) => m.id === "aaaaaaaaaaaaaaaaaaaa1002")
  need(oldGod && !oldGod.text.includes("T3 Code") && !oldGod.text.includes("t3.codes"), `older did not scrub God message: ${JSON.stringify(oldGod)}`)
  need(oldYou && oldYou.text === "User asked about T3 Code and t3.codes", "older altered user message.")

  owner.order("search", { project: proj.id, ask: 1, text: "Open the agent" })
  const searchRes = await owner.until("No search response", m => m.found?.ask === 1 && m)
  need(searchRes.found.hits.some((h: any) => h.id === "aaaaaaaaaaaaaaaaaaaa1001" && !h.text.includes("T3 Code")), `search did not scrub God message: ${JSON.stringify(searchRes.found)}`)

  // API with bearer key MUST keep Run.link!
  const apiQuest = await (await fetch(`${url}/api/quest/q-agents-1`, { headers: { authorization: `Bearer ${key}` } })).json() as Quest
  need(apiQuest.leader?.link === "https://t3.codes/t/leader1", "API with bearer key lost Run.link.")

  // Auth, guest 404, non-GET, cross-quest isolation, cache-control: no-store
  const full = "/agents/quest/q-agents-1/thr-builder-1?full=1&tools=1"
  for (const path of [full, full + "&child=delegate", full.split("?")[0] + "?tree=1&activity=1", `/agents/god/${proj.id}/1000?full=1`, `/agents/quest/q-agents-1`, `/agents/quest/q-agents-1/thr-builder-1`, `/agents/god/${proj.id}`, `/agents/god/${proj.id}/1000`]) {
    const noSess = await stay(path)
    need(noSess.status === 401, `Expected 401 without session on ${path}, got ${noSess.status}`)
    const asGuest = await stay(path, { headers: { cookie: guestCookie } })
    const asGuestBody = await asGuest.text()
    const missingOwner = await stay("/agents/quest/does-not-exist", { headers: { cookie: ownerCookie } })
    const missingBody = await missingOwner.text()
    need(asGuest.status === 404 && asGuestBody === missingBody, `Guest got different response than 404 missing on ${path}: ${asGuest.status} ${asGuestBody}`)
    need(asGuest.headers.get("cache-control")?.includes("no-store"), `Missing no-store on guest 404 for ${path}`)
    const postAttempt = await stay(path, { method: "POST", headers: { cookie: ownerCookie } })
    need(postAttempt.status === 404, `POST ${path} should be 404, got ${postAttempt.status}`)
  }

  // Thread belonging to q-agents-2 cannot be requested via q-agents-1!
  const cross = await stay("/agents/quest/q-agents-1/thr-other-quest", { headers: { cookie: ownerCookie } })
  need(cross.status === 404, `Cross-quest thread access was not 404: ${cross.status}`)

  const ownerGet = (path: string) => stay(path, { headers: { cookie: ownerCookie } })
  for (const path of [full.replace("thr-builder-1", "thr-other-quest"), full + "&before=9007199254740992",
    full.replace("tools=1", "tools=yes"), full + "&part=0", full + "&tree=1", full + "&child=a&child=b",
    full.split("?")[0] + "?tree=1&activity=2", full.split("?")[0] + "?tree=1&child=a", `/agents/god/${proj.id}/999?full=1`]) {
    need((await ownerGet(path)).status === 404, `Invalid full thread request accepted on ${path}`)
  }
  const unavailable = await ownerGet(full)
  need(unavailable.status === 503 && unavailable.headers.get("cache-control") === "no-store",
    "An unavailable thread must be distinguished from a saved transcript")
  console.log("Full thread access, cross-quest isolation, cursor validation and offline response passed.")

  // A login shell can restore a Python launcher that needs the real HOME.
  mkdirSync(`${tmp}/worker-bin`)
  symlinkSync(interpreter, `${tmp}/worker-bin/python3`)
  writeFileSync(`${tmp}/.bash_profile`, 'export PATH="$HOME/worker-bin:$PATH"\n')
  // Exercise the entire authenticated route through the local worker, including its project binding.
  mkdirSync(`${tmp}/.t3/userdata`, { recursive: true })
  const worker = new Database(`${tmp}/.t3/userdata/statev2.sqlite`, { create: true })
  worker.exec(`
    CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, deleted_at TEXT, title TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs(thread_id TEXT, status TEXT);
    CREATE TABLE orchestration_v2_projection_subagents(subagent_id TEXT, thread_id TEXT, child_thread_id TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,deleted_at) VALUES ('thr-god','w',NULL), ('thr-leader-1','w',NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('delegate','w',NULL,'Review','{"lineage":{"parentThreadId":"thr-leader-1","relationshipToParent":"subagent"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('thr-leader-1','running');
    INSERT INTO orchestration_v2_projection_subagents VALUES ('task','thr-leader-1','delegate','running','2026-01-01','{}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('delegate',1,'assistant_message','streaming',NULL,'{"text":"Review in progress"}'),
      ('thr-god',1,'user_message','completed',NULL,'{"text":"First turn"}'),
      ('thr-god',2,'assistant_message','completed',NULL,'{"text":"Second turn"}'),
      ('thr-leader-1',1,'command_execution','completed',NULL,'{"input":"pwd"}'),
      ('thr-leader-1',2,'assistant_message','completed',NULL,'{"text":"Ready"}');
  `)
  worker.run("INSERT INTO projection_projects VALUES ('w', ?, NULL)", [`${tmp}/ichor/projects/${proj.id}`])
  worker.close()
  const leader = "/agents/quest/q-agents-1/thr-leader-1?full=1"
  const plain = await ownerGet(leader)
  need(plain.ok && plain.headers.get("cache-control") === "no-store", "Owner full thread missing or cached")
  need((await plain.json() as any).entries.map((e: any) => e.text).join() === "Ready", "Default mode exposed tool data")
  const treeUrl = leader.replace("full=1", "tree=1&activity=1")
  const tree = await (await ownerGet(treeUrl)).json() as any
  need(tree.running && tree.root === "thr-leader-1" && tree.descendants.length === 1 &&
    tree.descendants[0].thread === "delegate" && tree.activity.length === 3, "Verified activity tree missing")
  need((await (await ownerGet(treeUrl + "&have=" + tree.mark)).json() as any).same, "Unchanged tree not recognized")
  const childUrl = leader + "&child=delegate"
  const child = await (await ownerGet(childUrl)).json() as any
  need(child.running && child.entries[0]?.text === "Review in progress", "Verified child could not be read")
  need((await (await ownerGet(childUrl + "&have=" + child.mark)).json() as any).same, "Unchanged child not recognized")
  need((await ownerGet(leader + "&child=thr-god")).status === 404, "Unrelated root accepted as a child")
  need((await ownerGet(`/agents/god/${proj.id}/1000?full=1&child=delegate`)).status === 404, "Child crossed root boundary")
  console.log("Owner tree and child reads passed. Unchanged snapshots suppressed and unrelated roots denied.")
  const calls = await ownerGet(leader + "&tools=1&before=2")
  need((await calls.json() as any).entries.map((e: any) => e.text).join() === "pwd", "Wrong tool or cursor")
  const turns = await ownerGet(`/agents/god/${proj.id}/1000?full=1`)
  need((await turns.json() as any).entries.map((e: any) => e.text).join() === "First turn,Second turn", "God thread lost earlier turns")
  console.log("Owner HTTP reads returned both God turns and the selected quest tool call only when requested.")

  // Owner: GET /agents/quest/q-agents-1 -> ordered by started (100, 300, 410, 500), no link
  const listRes = await stay("/agents/quest/q-agents-1", { headers: { cookie: ownerCookie } })
  need(listRes.status === 200 && listRes.headers.get("cache-control") === "no-store", "Bad headers on /agents/quest list")
  const listJson = await listRes.json() as { agents: any[] }
  need(
    listJson.agents.length === 4
    && JSON.stringify(listJson.agents.map(a => a.thread)) === JSON.stringify(["thr-leader-1", "thr-builder-1", "thr-check-1", "thr-judge-1"]),
    `Wrong agent order: ${JSON.stringify(listJson)}`,
  )
  need(!JSON.stringify(listJson).includes("t3.codes"), "Agent list contained t3.codes")

  // Owner: GET /agents/quest/q-agents-1/thr-builder-1 -> 60 messages cap, gone (server gone-srv is absent), pagination, have/same, parts
  const page1Res = await stay("/agents/quest/q-agents-1/thr-builder-1", { headers: { cookie: ownerCookie } })
  need(page1Res.status === 200 && page1Res.headers.get("cache-control") === "no-store", "Bad headers on /agents/quest thread")
  const page1 = await page1Res.json() as any
  need(page1.total === 75 && page1.messages.length === 60 && page1.first === 15, `Wrong pagination: total=${page1.total} len=${page1.messages.length} first=${page1.first}`)
  need(page1.live === false && typeof page1.gone === "string" && page1.gone.includes("server is gone"), `Expected gone note for removed server: ${JSON.stringify(page1.gone)}`)
  const lastMsg = page1.messages.at(-1)
  need(lastMsg.i === 74 && lastMsg.cut === true && lastMsg.result?.done === true && lastMsg.text.length < longText.length, `Long last message not shortened or missing result: ${JSON.stringify({ i: lastMsg.i, cut: lastMsg.cut, len: lastMsg.text.length, result: lastMsg.result })}`)

  // have=<mark> -> { same: true }
  const sameRes = await (await stay(`/agents/quest/q-agents-1/thr-builder-1?have=${encodeURIComponent(page1.mark)}`, { headers: { cookie: ownerCookie } })).json() as any
  need(sameRes.same === true && Object.keys(sameRes).length === 1, `Expected {same:true}, got ${JSON.stringify(sameRes)}`)

  // before=15 -> remaining 15 older messages starting at 0
  const page0 = await (await stay("/agents/quest/q-agents-1/thr-builder-1?before=15", { headers: { cookie: ownerCookie } })).json() as any
  need(page0.first === 0 && page0.messages.length === 15 && page0.messages[0].i === 0 && page0.messages[0].who === "told", `Wrong older page: ${JSON.stringify({ first: page0.first, len: page0.messages.length })}`)

  // ?message=74&part=0,1,... reassembles full long message and keeps ```diff intact
  let assembled = ""
  for (let pIdx = 0; ; pIdx++) {
    const pr = await (await stay(`/agents/quest/q-agents-1/thr-builder-1?message=74&part=${pIdx}`, { headers: { cookie: ownerCookie } })).json() as any
    need(pr.i === 74 && pr.part === pIdx, `Bad part metadata: ${JSON.stringify(pr)}`)
    assembled += pr.text
    if (!pr.more) break
    need(pIdx < 10, "Too many parts loop")
  }
  need(assembled === longText, "Reassembled parts did not match original long message.")

  // Owner: GET /agents/god/<projectId> and /agents/god/<projectId>/1000
  const godList = await (await stay(`/agents/god/${proj.id}`, { headers: { cookie: ownerCookie } })).json() as { agents: any[] }
  need(
    godList.agents.length === 2
    && godList.agents[0].started === 1000 && godList.agents[0].role === "god" && !godList.agents[0].room
    && godList.agents[1].started === 3000 && godList.agents[1].room === "members",
    `Bad god list: ${JSON.stringify(godList)}`,
  )
  const godPage = await (await stay(`/agents/god/${proj.id}/1000`, { headers: { cookie: ownerCookie } })).json() as any
  need(godPage.total === 2 && godPage.messages[1].result?.reply === "Posted quest 1." && godPage.live === false, `Bad god turn page: ${JSON.stringify(godPage)}`)

  // Guest refused agent.say; owner refused agent.say on ended agent with plain sentence
  guest.order("agent.say", { quest: "q-agents-1", thread: "thr-builder-1", text: "Hi from guest" })
  await guest.until("Guest was allowed agent.say", m => m.wrong === "Only the owner can do that.")
  owner.order("agent.say", { quest: "q-agents-1", thread: "thr-builder-1", text: "Too late" })
  const stoppedErr = await owner.until("Ended agent did not refuse agent.say", m => typeof m.wrong === "string" && m.wrong.includes("not running") && m)
  need(stoppedErr.wrong === "This agent is not running any more.", `Unexpected refusal: ${stoppedErr.wrong}`)

  // Live change over owner socket strips Run.link, Quest.agents and Project.turns
  owner.order("quest", { id: "q-agents-2", what: "pause" })
  const pausedEv = await owner.until("Quest 2 pause change did not arrive", m => m.kind === "quest" && m.doc?.id === "q-agents-2" && m.doc?.state === "paused" && m.doc)
  need(!("agents" in pausedEv), `Live quest change leaked agents: ${JSON.stringify(pausedEv)}`)

  owner.close()
  guest.close()

  // --- 6. fetchMessages 8 MB truncation fallback + 2.5s live rate-limit coalescing (with a tiny fake t3 binary) ---
  const t3Dir = `${tmp}/fake-t3`
  const verDir = `${t3Dir}/runtime/versions/t1`
  mkdirSync(`${t3Dir}/userdata`, { recursive: true })
  mkdirSync(verDir, { recursive: true })
  writeFileSync(`${t3Dir}/userdata/server-runtime.json`, JSON.stringify({ serverVersion: "t1" }))
  const countFile = `${t3Dir}/show-calls.txt`
  writeFileSync(`${verDir}/t3`, `#!/usr/bin/env bash
echo "$*" >> "${countFile}"
n=0
while [ $# -gt 0 ]; do
  if [ "$1" = "--messages" ]; then shift; n="$1"; fi
  shift
done
if [ "$n" -gt 10 ]; then
  # Simulate truncated JSON cut at 8M characters (unparseable JSON with exit 0)
  printf '{"thread":{"status":"running","link":"t3://x","updatedAt":"2026-01-01T00:00:00Z"},"messages":[{"role":"user","text":"cut'
  exit 0
fi
printf '{"thread":{"status":"running","link":"t3://x","updatedAt":"2026-01-01T00:00:00Z"},"messages":[{"role":"user","runId":"r:ordinal:1","text":"Prompt"},{"role":"assistant","runId":"r:ordinal:1","text":"Small enough for %s"}]}' "$n"
`)
  const { chmodSync } = await import("node:fs")
  chmodSync(`${verDir}/t3`, 0o755)

  const checkFallback = Bun.spawnSync([process.execPath, "-e", `
    import { readFileSync } from "node:fs"
    import { fetchMessages } from "./src/t3.ts"
    import { agentsRoute, startAgents } from "./src/agents.ts"
    import { save } from "./src/store.ts"

    const srv = save("server", { id: "local", ssh: null, on: true })
    const r = await fetchMessages(srv, "thr-big", 500)
    if (!r.ok || !r.reduced || r.data.messages?.length !== 2) {
      console.error("8M fallback failed:", r)
      process.exit(1)
    }
    const callsAfterFallback = readFileSync("${countFile}", "utf8").trim().split("\\n").length
    if (callsAfterFallback < 2) { console.error("Expected retries on truncated JSON:", callsAfterFallback); process.exit(1) }

    // 2.5s live rate-limit: 4 rapid/concurrent requests trigger only 1 fetch sequence
    startAgents()
    const p = save("project", { id: "p-rl", name: "RL", url: "https://example.invalid/rl.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" } })
    const q = save("quest", { id: "q-rl", n: 1, project: p.id, title: "RL", goal: "RL", state: "planning", round: 1, at: Date.now(), leader: { server: "local", thread: "thr-big", link: "t3://x", model: "p/m", started: Date.now() } })
    const before = readFileSync("${countFile}", "utf8").trim().split("\\n").length
    const u = new URL("http://127.0.0.1/agents/quest/" + q.id + "/thr-big")
    const me = { id: "owner", owner: true, session: "s" }
    const [a, b, c] = await Promise.all([
      agentsRoute(new Request(u), u, me),
      agentsRoute(new Request(u), u, me),
      agentsRoute(new Request(u), u, me),
    ])
    const d = await agentsRoute(new Request(u), u, me)
    if (!a.ok || !b.ok || !c.ok || !d.ok) { console.error("Rate-limited live calls failed"); process.exit(1) }
    const after = readFileSync("${countFile}", "utf8").trim().split("\\n").length
    // Only 1 fetch sequence (not 4x)!
    if (after - before !== callsAfterFallback) {
      console.error("Live rate limit did not coalesce:", { before, after, callsAfterFallback })
      process.exit(1)
    }
  `], {
    cwd: `${import.meta.dir}/../..`,
    env: { PATH: process.env.PATH!, HOME: tmp, ICHOR_HOME: `${tmp}/sub-ichor`, T3CODE_HOME: t3Dir },
  })
  need(checkFallback.exitCode === 0, `8M fallback / live rate-limit test failed: ${checkFallback.stderr.toString()} ${checkFallback.stdout.toString()}`)

  console.log("All agents unit & HTTP/socket security checks passed.")
} finally {
  app.kill()
  await app.exited.catch(() => {})
  fakeOAuth.stop(true)
  ts.close()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
