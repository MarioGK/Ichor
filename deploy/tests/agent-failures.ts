/**
 * Direct adapter checks for src/t3.ts structured failure classification (Q202 Task 1):
 * - runs itself again in an isolated temporary home with a fake local `t3` binary
 * - checks Look.gone ("agent" | "server" | undefined) and AgentFailure (gone, refusal, questionCount, diagnostic)
 * - covers both GONE variants, failed-turn diagnostics, removed server before hearing cache,
 *   misleading error text, temporary failures, malformed JSON, permission approval, multiple questions,
 *   Asking metadata, model-limit detection + reset time via diagnostic, and sound send fallback.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (!process.env.ICHOR_AGENT_FAILURES_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-agent-failures-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ICHOR_HOME: join(home, "ichor"),
        T3CODE_HOME: join(home, "t3"),
        ICHOR_TEST: "1",
        ICHOR_AGENT_FAILURES_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode || 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const t3Home = process.env.T3CODE_HOME!
const verDir = join(t3Home, "runtime/versions/t1")
mkdirSync(join(t3Home, "userdata"), { recursive: true })
mkdirSync(verDir, { recursive: true })
writeFileSync(join(t3Home, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "t1" }))
const modeFile = join(t3Home, "mode.json")
const logFile = join(t3Home, "calls.log")
const fakeScript = join(verDir, "t3.ts")
writeFileSync(fakeScript, `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n")
const mode = existsSync(${JSON.stringify(modeFile)}) ? JSON.parse(readFileSync(${JSON.stringify(modeFile)}, "utf8")) : {}
const [cmd, sub, id] = args
if (cmd === "thread" && sub === "show") {
  const steps = mode.showSteps
  if (Array.isArray(steps) && steps.length) {
    const cur = steps.shift()
    writeFileSync(${JSON.stringify(modeFile)}, JSON.stringify({ ...mode, showSteps: steps }))
    if (cur.err) console.error(cur.err)
    if (cur.out !== undefined) console.log(typeof cur.out === "string" ? cur.out : JSON.stringify(cur.out))
    process.exit(cur.code ?? (cur.err ? 1 : 0))
  }
  const s = mode.show?.[id] ?? mode.defaultShow ?? { code: 1, err: "The thread is no longer available." }
  if (s.err) console.error(s.err)
  if (s.out !== undefined) console.log(typeof s.out === "string" ? s.out : JSON.stringify(s.out))
  process.exit(s.code ?? (s.err ? 1 : 0))
}
if (cmd === "thread" && sub === "send") {
  const s = mode.send?.[id] ?? mode.defaultSend ?? { code: 1, err: "connection reset by peer" }
  if (s.err) console.error(s.err)
  if (s.out !== undefined) console.log(typeof s.out === "string" ? s.out : JSON.stringify(s.out))
  process.exit(s.code ?? (s.err ? 1 : 0))
}
if (cmd === "auth" && sub === "session") {
  console.error("sound auth unavailable")
  process.exit(1)
}
console.error("unknown fake t3 command: " + args.join(" "))
process.exit(1)
`)
writeFileSync(join(verDir, "t3"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${fakeScript}" "$@"\n`)
chmodSync(join(verDir, "t3"), 0o755)

const { spyOn } = await import("bun:test")
const store = await import("../../src/store.ts")
const hear = await import("../../src/hear.ts")
const models = await import("../../src/models.ts")
const t3 = await import("../../src/t3.ts")
import type { Run } from "../../src/types.ts"

const setMode = (m: Record<string, unknown>) => writeFileSync(modeFile, JSON.stringify(m))
const clearLog = () => writeFileSync(logFile, "")
const calls = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean)
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
async function catchSend(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn()
  } catch (e) {
    if (e instanceof Error) return e
    throw new Error(`Expected Error, got ${String(e)}`)
  }
  throw new Error("Expected send() to throw")
}

const srv = store.save("server", { id: "local", ssh: null, on: true })
const mkRun = (thread: string, server = srv.id): Run => ({
  server,
  thread,
  link: `t3://trial/${thread}`,
  model: "a/m:medium",
  started: Date.now(),
})
const okThread = (extra: Record<string, unknown> = {}) => ({
  out: {
    thread: {
      status: "completed",
      link: "t3://trial/ok",
      updatedAt: new Date().toISOString(),
      runCount: 1,
      pendingRequestCount: 0,
      ...extra,
    },
    messages: [],
  },
  code: 0,
})

// 1. First assertion exercises existing public behavior on the old code (Look.gone must be "agent", not boolean true).
{
  setMode({ show: { "thr-gone-1": { code: 1, err: "The thread is no longer available." } } })
  const l = await t3.look(mkRun("thr-gone-1"))
  eq(l.state, "failed", "missing thread state")
  eq(l.gone, "agent", "missing thread gone classification")
  eq(l.why, "The agent is gone.", "missing thread plain why")
}

// 2. Second GONE variant ("was not found") in show.
{
  setMode({ show: { "thr-gone-2": { code: 1, err: "Error: Thread thr-gone-2 was not found on server." } } })
  const l = await t3.look(mkRun("thr-gone-2"))
  eq(l.state, "failed", "was-not-found state")
  eq(l.gone, "agent", "was-not-found gone")
  eq(l.why, "The agent is gone.", "was-not-found plain why")
}

// 3. Missing-agent form in failed-turn diagnostic (d.error).
{
  setMode({ show: { "thr-err-gone": okThread({ status: "failed" }) } })
  setMode({
    show: {
      "thr-err-gone": {
        code: 0,
        out: {
          thread: { status: "failed", link: "t3://trial/x", updatedAt: new Date().toISOString(), runCount: 1 },
          messages: [],
          error: { message: "The thread was not found." },
        },
      },
    },
  })
  const l = await t3.look(mkRun("thr-err-gone"))
  eq(l.state, "failed", "failed-turn gone state")
  eq(l.gone, "agent", "failed-turn gone classification")
  eq(l.why, "The agent is gone.", "failed-turn gone plain why")
}

// 4. Removed server is detected BEFORE consulting cached hearing.
{
  const removedRun = mkRun("thr-cached-removed", "removed-srv")
  const tempSrv = store.save("server", { id: "removed-srv", ssh: null, on: true })
  const heardSpy = spyOn(hear, "heard").mockReturnValue({ state: "busy", runs: 1, at: Date.now() })
  store.remove("server", tempSrv.id)
  try {
    const l = await t3.look(removedRun)
    eq(heardSpy.mock.calls.length, 0, "look() must check removed server before consulting cached hearing")
    eq(l.state, "failed", "removed server look state")
    eq(l.gone, "server", "removed server look gone")
    eq(l.why, "The server removed-srv is gone.", "removed server look why")
  } finally {
    heardSpy.mockRestore()
  }

  const err = await catchSend(() => t3.send(removedRun, "hello"))
  eq((err as { gone?: unknown }).gone, "server", "removed server send gone")
  eq(err.message, "The server removed-srv is gone.", "removed server send message")
  need(err instanceof t3.AgentFailure, "removed server send must throw AgentFailure")
}

// 5. Temporary failures, malformed JSON, and unrelated missing resources do NOT set gone.
{
  setMode({
    show: {
      "thr-temp": { code: 1, err: "ssh: connection reset by peer" },
      "thr-malformed": { code: 0, out: "{not json" },
      "thr-file-miss": { code: 1, err: "Error: file was not found in workspace" },
    },
  })
  for (const id of ["thr-temp", "thr-malformed", "thr-file-miss"]) {
    const l = await t3.look(mkRun(id))
    eq(l.state, "unknown", `${id} must return unknown`)
    eq(l.gone, undefined, `${id} must not set gone`)
    eq(l.why, "The server local did not answer.", `${id} must use plain lookup why`)
  }
}

// 6. Send errors: missing agent, misleading text, permission approval, multi-question count, temporary transport error.
{
  // 6a. Missing agent in send response
  setMode({
    show: { "thr-s-gone": okThread() },
    send: { "thr-s-gone": { code: 1, err: "The thread is no longer available." } },
  })
  const eGone = await catchSend(() => t3.send(mkRun("thr-s-gone"), "hi"))
  need(eGone instanceof t3.AgentFailure, "send gone must be AgentFailure")
  eq(eGone.gone, "agent", "send gone classification")
  eq(eGone.message, "The agent is gone.", "send gone message")

  // 6b. Misleading unrelated missing resource on send response
  setMode({
    show: { "thr-s-miss": okThread() },
    send: { "thr-s-miss": { code: 1, err: "Error: helper file was not found in T3 Code" } },
  })
  const eMiss = await catchSend(() => t3.send(mkRun("thr-s-miss"), "hi"))
  need(eMiss instanceof t3.AgentFailure, "misleading send failure must be AgentFailure")
  eq(eMiss.gone, undefined, "misleading send failure must not set gone")
  eq(eMiss.message, "The server local did not take the message.", "misleading send failure plain message")

  // 6c. Permission approval refusal (with answers: true)
  setMode({
    show: { "thr-s-app": okThread({ status: "running", pendingRequestCount: 1 }) },
    send: { "thr-s-app": { code: 1, err: "Thread thr-s-app is waiting on a permission approval. Answer it in T3 Code." } },
  })
  const eApp = await catchSend(() => t3.send(mkRun("thr-s-app"), "hi", { answers: true }))
  need(eApp instanceof t3.AgentFailure, "approval refusal must be AgentFailure")
  eq(eApp.gone, undefined, "approval refusal must not set gone")
  eq(eApp.refusal, "approval", "approval refusal type")
  need(!/t3 code|\bthread\b/i.test(eApp.message), `approval message not plain: ${eApp.message}`)

  // 6d. Multi-question refusal with count
  setMode({
    show: { "thr-s-mq": okThread({ status: "running", pendingRequestCount: 3, pendingQuestionRequestIds: ["q1", "q2", "q3"] }) },
    send: { "thr-s-mq": { code: 1, err: "Thread thr-s-mq is waiting on 3 questions. Answer them in T3 Code." } },
  })
  const eMq = await catchSend(() => t3.send(mkRun("thr-s-mq"), "hi", { answers: true }))
  need(eMq instanceof t3.AgentFailure, "multi-question refusal must be AgentFailure")
  eq(eMq.gone, undefined, "multi-question refusal must not set gone")
  eq(eMq.refusal, "questions", "multi-question refusal type")
  eq(eMq.questionCount, 3, "multi-question refusal count")
  need(!/t3 code|\bthread\b/i.test(eMq.message), `multi-question message not plain: ${eMq.message}`)

  // 6e. Asking metadata preserved when !answers
  setMode({
    show: {
      "thr-s-ask": okThread({
        status: "running",
        pendingRequestCount: 1,
        pendingApprovalCount: 1,
        pendingQuestionRequestIds: [],
      }),
    },
  })
  const eAsk = await catchSend(() => t3.send(mkRun("thr-s-ask"), "hi"))
  need(eAsk instanceof t3.Asking, "must preserve Asking")
  eq(eAsk.approval, true, "must preserve approval metadata on Asking")
}

// 7. Model-limit detection & reset time preserved via diagnostic without leaking raw error in why.
{
  setMode({
    show: {
      "thr-limit": {
        code: 0,
        out: {
          thread: { status: "failed", link: "t3://trial/lim", updatedAt: new Date().toISOString(), runCount: 1 },
          messages: [],
          error: "OpenAI rate limit exceeded, resets in 43m44s",
        },
      },
    },
  })
  const l = await t3.look({ ...mkRun("thr-limit"), model: "codex/gpt-5" })
  eq(l.state, "failed", "limit look state")
  eq(l.gone, undefined, "limit look must not set gone")
  eq(l.why, "The model reached its limit.", "limit look plain why")
  need(models.limitHit(l), "limitHit must detect limit from diagnostic")
  const reset = models.resetAt(models.limitSaid(l))
  need(reset !== undefined && reset > Date.now() + 40 * 60_000, `resetAt lost from diagnostic: ${reset}`)
  need(!/OpenAI|43m44s/i.test(l.why ?? ""), `raw provider error leaked to why: ${l.why}`)
}

// 8. A lost reply to the words fallback is reconciled without sending twice.
{
  const thread = "thr-sound"
  const fallbackMessage = "fallback words"
  const sound = {
    attachments: [{ path: "/tmp/nonexistent-audio.wav", name: "a.wav", mimeType: "audio/wav", sizeBytes: 10 }],
    fallbackMessage,
    onFallback: () => { fallbackCount++ },
  }
  const fallbackSends = () => calls().filter(c => c.startsWith(`thread send ${thread} `)).length
  let fallbackCount = 0

  // Audio preparation fails before sending. The CLI send then loses its response, and no acceptance is visible.
  clearLog()
  setMode({
    show: { [thread]: okThread() },
    send: { [thread]: { code: 1, err: "Error: bad gateway" } },
  })
  const eSound = await catchSend(() => t3.send(mkRun(thread), "words", srv, sound))
  need(eSound instanceof t3.SoundDeliveryUnknown, "unconfirmed sound fallback must report unknown delivery")
  eq(eSound.gone, undefined, "unknown delivery must not mark the agent gone")
  eq(eSound.message, "Sound delivery is unknown. Check the T3 thread before trying again.", "unknown delivery explanation")
  need(eSound.clientRequestId.startsWith("ichor-send-"), "unknown delivery retains its request identity")
  eq(fallbackCount, 1, "one words fallback when audio never sent")
  eq(fallbackSends(), 1, "no resend without proof of non-delivery")

  // The same lost response can follow an accepted send. The fresh turn and exact words confirm delivery.
  clearLog()
  fallbackCount = 0
  const before = okThread()
  const sent = okThread({ runCount: 2 })
  const after = { ...sent, out: { ...sent.out, messages: [
    { role: "user", text: fallbackMessage, runId: "accepted-fallback" },
  ] } }
  setMode({
    showSteps: [before, before, after],
    show: { [thread]: after },
    send: { [thread]: { code: 1, err: "Error: bad gateway" } },
  })
  await t3.send(mkRun(thread), "words", srv, sound)
  eq(fallbackCount, 1, "one words fallback after a pre-send audio failure")
  eq(fallbackSends(), 1, "lost reply to accepted words must never send again")
}

console.log("All agent-failures adapter tests passed.")
