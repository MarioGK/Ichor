/**
 * Regression tests for Q203 reviewer findings:
 * 1. WS and API `say` normalize text (trim + hide) consistently with god.wish so trailing whitespace
 *    like "List " mints an owner receipt, while refusing caller substitution and staying conservative
 *    when deferred voice appends text (including unclosed PRIVATE KEY edge case).
 * 2. Owner browser and bearer API projections strip ownerAction, repeat, answerRevision, correction,
 *    and repeatEligible on quest questions and messages (while bearer API preserves Run.link).
 * 3. bindOwnerMemory verifies ctx.textHash (with memory normalization); commitCanonicalOwnerAnswer
 *    passes question into noteMatchesAnswer for canonicalized retry on unread/approval questions.
 */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Re-exec in an isolated temp dir for unit tests (so owner-actions.db and auth.db never touch the repo/home).
if (!process.env.ICHOR_OP_CHILD) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-owner-provenance-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: tmp,
        ICHOR_HOME: tmp,
        T3CODE_HOME: join(tmp, "t3"),
        ICHOR_TEST: "1",
        ICHOR_OP_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode ?? 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const store = await import("../../src/store.ts")
const ask = await import("../../src/ask.ts")
const god = await import("../../src/god.ts")
const oa = await import("../../src/owner-action.ts")
const ov = await import("../../src/owner-view.ts")
const sayOrders = await import("../../src/orders/say.ts")
const memOrders = await import("../../src/orders/memory.ts")
const { testOwnerSession } = await import("../owner-fixture.ts")
import type { Media, Message, Project, Quest, Question, Run } from "../../src/types.ts"

const INTERNAL_KEYS = ["ownerAction", "repeat", "answerRevision", "correction", "repeatEligible"] as const
const assertNoInternalKeys = (obj: Record<string, unknown>, label: string) => {
  for (const k of INTERNAL_KEYS) {
    assert.equal(k in obj, false, `${label} leaked internal key "${k}"`)
  }
}

// =========================================================================
// Part 1: Direct unit regressions
// =========================================================================
ask.setAnswerHandler(undefined)
const ownerMe = testOwnerSession()
const models = { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }
const p: Project = store.save("project", {
  id: "proj-op",
  name: "ProvProj",
  url: "https://example.invalid/prov.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
})
store.save("user", { id: ownerMe.id, name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })

// 1a. bindOwnerNote normalizes "List " -> "List", rejects missing textHash and substituted text.
{
  const trimmed = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "List " }, () =>
    god.wish(p, { id: "note-unit-trim", text: "List", by: ownerMe.id }),
  )
  assert.equal(oa.verifiedOwnerNote(trimmed.id, p.id), true, "normalized trailing space should mint verified receipt")

  const secretKey = `sk_${"live_"}1234567890abcdef1234567890`
  const withSecret = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: `Use ${secretKey} ` }, () =>
    god.wish(p, { id: "note-unit-sec", text: `Use ${secretKey}`, by: ownerMe.id }),
  )
  assert.equal(withSecret.text, "Use (hidden)")
  assert.equal(oa.verifiedOwnerNote(withSecret.id, p.id), true, "secret-redacted normalized text should mint verified receipt")

  const missingHash = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id }, () =>
    god.wish(p, { id: "note-unit-nohash", text: "Invented", by: ownerMe.id }),
  )
  assert.equal(oa.verifiedOwnerNote(missingHash.id, p.id), false, "missing textHash must fail closed")

  const substituted = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "List " }, () =>
    god.wish(p, { id: "note-unit-sub", text: "Table", by: ownerMe.id }),
  )
  assert.equal(oa.verifiedOwnerNote(substituted.id, p.id), false, "substituted text must fail closed")
}

// 1b. bindOwnerMemory strictly verifies ctx.textHash (normalized to match orders/memory.ts).
{
  const noHash = oa.runWithOwnerSocket(ownerMe, "memory.add", { project: p.id }, () =>
    oa.bindOwnerMemory(p.id, "mem-nohash", "Always use list"),
  )
  assert.equal(noHash, undefined, "bindOwnerMemory must reject missing ctx.textHash")

  const wrongText = oa.runWithOwnerSocket(ownerMe, "memory.add", { project: p.id, text: "Always use list" }, () =>
    oa.bindOwnerMemory(p.id, "mem-wrong", "Always use table"),
  )
  assert.equal(wrongText, undefined, "bindOwnerMemory must reject mismatched text")

  const rawMem = "  Always   use\n\tlist  "
  oa.runWithOwnerSocket(ownerMe, "memory.add", { project: p.id, text: rawMem }, () =>
    memOrders.orders["memory.add"]({ project: p.id, text: rawMem }, ownerMe),
  )
  const savedMem = store.get("project", p.id)?.memory?.at(-1)
  assert.ok(savedMem && savedMem.text === "Always use list")
  assert.ok(oa.verifiedMemoryEntry(p.id, savedMem.id, savedMem.text), "normalized memory.add should verify")

  const memSecret = `sk_${"live_"}9876543210abcdef1234567890`
  const rawSecMem = `  Avoid ${memSecret} in logs `
  oa.runWithOwnerSocket(ownerMe, "memory.add", { project: p.id, text: rawSecMem }, () =>
    memOrders.orders["memory.add"]({ project: p.id, text: rawSecMem }, ownerMe),
  )
  const savedSecMem = store.get("project", p.id)?.memory?.at(-1)
  assert.ok(savedSecMem && savedSecMem.text === "Avoid (hidden) in logs")
  assert.ok(oa.verifiedMemoryEntry(p.id, savedSecMem.id, savedSecMem.text), "secret-redacted memory.add should verify")
}

// 1c. commitCanonicalOwnerAnswer passes question into noteMatchesAnswer for unread/approval retry.
{
  const run: Run = { server: "alpha", thread: "thr-retry-1", link: "https://t3.codes/t/r1", model: "m", started: Date.now() }
  const qUnread: Quest = store.save("quest", {
    id: "q-unread", n: 1, project: p.id, title: "Unread Q", goal: "g", state: "asking", round: 1, at: Date.now(), leader: run,
    questions: [{
      id: "q-unread-1", n: 1, who: "leader", thread: run.thread, server: run.server, at: Date.now(),
      parts: [{ text: "Could not read question", choices: ["Try again"] }], about: "other", kind: "unread", state: "open",
    }],
  })
  const qApproval: Quest = store.save("quest", {
    id: "q-approval", n: 2, project: p.id, title: "Approval Q", goal: "g", state: "asking", round: 1, at: Date.now(), leader: run,
    questions: [{
      id: "q-approval-1", n: 1, who: "leader", thread: run.thread, server: run.server, at: Date.now(),
      parts: [{ text: "Needs permission", choices: ["Try again"] }], about: "other", kind: "approval", state: "open",
    }],
  })
  const qAsked: Quest = store.save("quest", {
    id: "q-asked", n: 3, project: p.id, title: "Asked Q", goal: "g", state: "asking", round: 1, at: Date.now(), leader: run,
    questions: [{
      id: "q-asked-1", n: 1, who: "leader", thread: run.thread, server: run.server, at: Date.now(),
      parts: [{ text: "Which layout?", choices: ["List", "Table"] }], about: "other", kind: "asked", state: "open",
    }],
  })
  const retryNoteUnread = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "Please go ahead and retry" }, () =>
    god.wish(p, { id: "note-retry-1", text: "Please go ahead and retry", by: ownerMe.id }),
  )
  const retryNoteApproval = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "Please go ahead and retry" }, () =>
    god.wish(p, { id: "note-retry-2", text: "Please go ahead and retry", by: ownerMe.id }),
  )
  const retryNoteAsked = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "Please go ahead and retry" }, () =>
    god.wish(p, { id: "note-retry-3", text: "Please go ahead and retry", by: ownerMe.id }),
  )
  assert.ok(oa.verifiedOwnerNote(retryNoteUnread.id, p.id))
  const unreadReceipt = oa.commitCanonicalOwnerAnswer(qUnread.id, "q-unread-1", "try again.", "Try again", retryNoteUnread.id)
  assert.ok(unreadReceipt, "commitCanonicalOwnerAnswer should accept retry note on unread question")
  const replayReceipt = oa.commitCanonicalOwnerAnswer(qApproval.id, "q-approval-1", "try again.", "Try again", retryNoteUnread.id)
  assert.equal(replayReceipt, undefined, "replaying the same note on another question must be rejected")
  const approvalReceipt = oa.commitCanonicalOwnerAnswer(qApproval.id, "q-approval-1", "try again.", "Try again", retryNoteApproval.id)
  assert.ok(approvalReceipt, "commitCanonicalOwnerAnswer should accept retry note on approval question")
  const askedReceipt = oa.commitCanonicalOwnerAnswer(qAsked.id, "q-asked-1", "try again.", "Try again", retryNoteAsked.id)
  assert.equal(askedReceipt, undefined, "commitCanonicalOwnerAnswer must reject mismatched note on asked question")
}

// 1d. orders/say stays conservative when voice.withText appends text.
{
  const voiceMedia: Media = store.save("media", {
    id: "m-voice-unit", name: "v.wav", type: "audio/wav", size: 100, by: ownerMe.id, at: Date.now(), project: p.id,
    voice: { by: ownerMe.id, owner: true, project: p.id, since: Date.now(), text: "Table" },
  })
  const voiceUnitId = "aa0000000000000000000001"
  await oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "List " }, () =>
    sayOrders.orders.say({ id: voiceUnitId, project: p.id, text: "List ", media: [voiceMedia.id] }, ownerMe),
  )
  const voiceMsg = store.get("message", voiceUnitId)
  assert.ok(voiceMsg && voiceMsg.text === "List\n\nTable")
  assert.equal(oa.verifiedOwnerNote(voiceMsg.id, p.id), false, "voice-appended message must not mint owner receipt")
}

// 1e. forOwner & forOwnerApi strip all 5 internal fields (even falsy/undefined); forOwnerApi preserves Run.link.
{
  const qSample: Quest = {
    id: "q-proj", n: 9, project: p.id, title: "T", goal: "G", state: "planning", round: 1, at: 1,
    leader: { server: "alpha", thread: "thr-p", link: "https://t3.codes/t/p", model: "m", started: 1 },
    questions: [{
      id: "q-proj-1", n: 1, who: "leader", thread: "thr-p", server: "alpha", at: 1,
      parts: [{ text: "Q?", choices: ["List"] }], about: "other", kind: "asked", state: "answered",
      answer: "List", by: "owner",
      ownerAction: "oa-secret",
      repeat: undefined,
      answerRevision: 0,
      correction: { note: "n1", text: "List", revision: 1 },
      repeatEligible: false,
    }],
  }
  const mSample = {
    id: "m-proj", project: p.id, from: "you" as const, by: ownerMe.id, text: "List", at: 1,
    ownerAction: "oa-msg",
    repeat: undefined,
    answerRevision: 0,
    correction: { note: "n1", text: "List", revision: 1 },
    repeatEligible: false,
  } as Message
  const browserQ = ov.forOwner("quest", qSample)
  const apiQ = ov.forOwnerApi("quest", qSample)
  assertNoInternalKeys(browserQ.questions![0]! as unknown as Record<string, unknown>, "forOwner quest.questions[0]")
  assertNoInternalKeys(apiQ.questions![0]! as unknown as Record<string, unknown>, "forOwnerApi quest.questions[0]")
  assert.equal(browserQ.leader?.link, undefined, "forOwner strips Run.link")
  assert.equal(apiQ.leader?.link, "https://t3.codes/t/p", "forOwnerApi preserves Run.link")
  assertNoInternalKeys(ov.forOwner("message", mSample) as unknown as Record<string, unknown>, "forOwner message")
  assertNoInternalKeys(ov.forOwnerApi("message", mSample) as unknown as Record<string, unknown>, "forOwnerApi message")
}

// =========================================================================
// Part 2: Live local HTTP API + WebSocket server regression checks
// =========================================================================
const liveTmp = mkdtempSync(join(tmpdir(), "ichor-op-live-"))
const pickPort = () => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = s.port!
  s.stop(true)
  return port
}
const port = pickPort()
const url = `http://127.0.0.1:${port}`
const wsUrl = `ws://127.0.0.1:${port}`

const startServer = () => Bun.spawn([process.execPath, "src/main.ts"], {
  env: {
    PATH: process.env.PATH ?? "",
    HOME: liveTmp,
    ICHOR_HOME: liveTmp,
    T3CODE_HOME: join(liveTmp, "t3"),
    ICHOR_PORT: String(port),
    ICHOR_ORIGIN: url,
    ICHOR_EMPTY: "1",
    ICHOR_TEST: "1",
    ICHOR_NO_PUSH: "1",
  },
  stdout: "pipe",
  stderr: "pipe",
})

const waitHealth = async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${url}/health`)
      if (r.ok) return
    } catch {}
    await Bun.sleep(100)
  }
  throw new Error("Local server did not become healthy")
}

const cookieOf = (r: Response, name: string) =>
  r.headers.getSetCookie().map(c => c.split(";")[0]!).find(c => c.startsWith(`${name}=`)) ?? ""

const connectWs = (cookie: string, since?: string) => {
  const qs = since !== undefined ? `?since=${encodeURIComponent(since)}` : ""
  const ws = new WebSocket(`${wsUrl}/live${qs}`, { headers: { cookie, origin: url } })
  const inbox: Record<string, any>[] = []
  const waiters: Array<() => void> = []
  ws.addEventListener("message", ev => {
    try {
      inbox.push(JSON.parse(String(ev.data)))
      while (waiters.length) waiters.shift()!()
    } catch {}
  })
  const until = async <T>(label: string, fn: (m: Record<string, any>) => T | undefined): Promise<T> => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      for (const m of inbox) {
        const hit = fn(m)
        if (hit !== undefined) return hit
      }
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, 100)
        waiters.push(() => { clearTimeout(t); resolve() })
      })
    }
    throw new Error(`WS timeout: ${label} (saw ${inbox.length} frames)`)
  }
  return {
    ws,
    inbox,
    until,
    order: (order: string, args: Record<string, unknown>) => ws.send(JSON.stringify({ order, ...args })),
    close: () => ws.close(),
  }
}

let app = startServer()
try {
  await waitHealth()
  const key = readFileSync(join(liveTmp, "key"), "utf8").trim()
  const authHeaders = { authorization: `Bearer ${key}`, "content-type": "application/json" }
  const openRes = await fetch(`${url}/open/${key}`, { redirect: "manual" })
  const ownerCookie = cookieOf(openRes, "ichor")
  assert.ok(ownerCookie, "failed to open owner session cookie")

  // Bootstrap project via WS.
  const ws0 = connectWs(ownerCookie)
  await ws0.until("hello", m => m.docs)
  ws0.order("project", { url: "https://example.invalid/live.git", name: "LiveProj" })
  const proj = await ws0.until("project created", m => m.kind === "project" && m.doc ? m.doc : undefined)
  ws0.close()
  app.kill()
  await app.exited

  // Seed DB docs: image media, two deferred voice media, and a quest with internal provenance fields.
  const ichorDb = new Database(join(liveTmp, "ichor.db"))
  const now = Date.now()
  const imgMedia: Media = { id: "m-img-live", name: "pic.png", type: "image/png", size: 10, by: "owner", at: now, project: proj.id }
  const voiceAppend: Media = {
    id: "m-voice-append", name: "v1.wav", type: "audio/wav", size: 10, by: "owner", at: now, project: proj.id,
    voice: { by: "owner", owner: true, project: proj.id, since: now, text: "Table" },
  }
  const voiceEmpty: Media = {
    id: "m-voice-empty", name: "v2.wav", type: "audio/wav", size: 10, by: "owner", at: now, project: proj.id,
    voice: { by: "owner", owner: true, project: proj.id, since: now, text: "List" },
  }
  const voicePk: Media = {
    id: "m-voice-pk", name: "v3.wav", type: "audio/wav", size: 10, by: "owner", at: now, project: proj.id,
    voice: { by: "owner", owner: true, project: proj.id, since: now, text: "injected -----END PRIVATE KEY-----" },
  }
  for (const m of [imgMedia, voiceAppend, voiceEmpty, voicePk]) {
    ichorDb.run("INSERT OR REPLACE INTO docs VALUES ('media', ?, ?)", [m.id, JSON.stringify(m)])
  }
  const seededQuest: Quest = {
    id: "q-live-1", n: 1, project: proj.id, title: "Live Q", goal: "Check stripping", state: "planning", round: 1, at: now,
    leader: { server: "alpha", thread: "thr-live-1", link: "https://t3.codes/t/live1", model: "m", started: now },
    questions: [{
      id: "q-live-1-q1", n: 1, who: "leader", thread: "thr-live-1", server: "alpha", at: now,
      parts: [{ text: "Which layout?", choices: ["List", "Table"] }], about: "other", kind: "asked", state: "answered",
      answer: "List", by: "owner",
      ownerAction: "oa-leak-test-q",
      repeat: {
        version: 1, source: "memory", sourceId: "mem-1", revision: "rev-1", project: proj.id, quest: "q-live-1",
        scope: "report-layout-v1", decision: "report-layout-v1",
        parts: [{ text: "Which layout?", choices: ["List", "Table"] }], answer: "List", reason: "ok",
      },
      answerRevision: 2,
      correction: { note: "n-1", text: "List", revision: 2 },
      repeatEligible: true,
    }],
  }
  ichorDb.run("INSERT OR REPLACE INTO docs VALUES ('quest', ?, ?)", [seededQuest.id, JSON.stringify(seededQuest)])
  ichorDb.close()

  // Restart server with seeded docs.
  app = startServer()
  await waitHealth()

  // 2a. Check WS hello strips internal fields on seeded quest question.
  const ws = connectWs(ownerCookie)
  const hello = await ws.until("hello", m => m.docs ? m : undefined)
  const helloQ = hello.docs.quest.find((q: any) => q.id === "q-live-1")
  assert.ok(helloQ, "hello should include seeded quest")
  assertNoInternalKeys(helloQ.questions[0], "WS hello quest.questions[0]")
  assert.equal(helloQ.leader.link, undefined, "WS hello strips Run.link")

  // 2b. Check real WS say scenarios and inspect owner-actions.db receipts directly.
  const cases = [
    { id: "bb0000000000000000000001", text: "List ", expectReceipt: true, expectStored: "List" },
    { id: "bb0000000000000000000002", text: "  List\n  ", expectReceipt: true, expectStored: "List" },
    { id: "bb0000000000000000000003", text: `Use sk_${"live_"}aaaabbbbccccdddd11112222 `, expectReceipt: true, expectStored: "Use (hidden)" },
    { id: "bb0000000000000000000004", text: "List ", media: ["m-img-live"], expectReceipt: true, expectStored: "List" },
    { id: "bb0000000000000000000005", text: "List ", media: ["m-voice-append"], expectReceipt: false, expectStored: "List\n\nTable" },
    { id: "bb0000000000000000000006", text: undefined, media: ["m-voice-empty"], expectReceipt: false, expectStored: "List" },
    { id: "bb0000000000000000000007", text: "-----BEGIN PRIVATE KEY-----", media: ["m-voice-pk"], expectReceipt: false, expectStored: "(hidden)" },
  ]
  for (const tc of cases) {
    ws.order("say", {
      id: tc.id,
      project: proj.id,
      ...(tc.text !== undefined && { text: tc.text }),
      ...(tc.media && { media: tc.media }),
    })
    await ws.until(`got ${tc.id}`, m => m.got === tc.id ? m : undefined)
    const msgFrame = await ws.until(`msg ${tc.id}`, m => m.kind === "message" && m.doc?.id === tc.id ? m.doc : undefined)
    assertNoInternalKeys(msgFrame, `WS live message ${tc.id}`)
    assert.equal(msgFrame.text, tc.expectStored, `WS stored text mismatch for ${tc.id}`)
  }

  // Verify WS older RPC strips internal fields too.
  ws.order("older", { project: proj.id, before: Date.now() + 60_000 })
  const olderRes = await ws.until("older", m => Array.isArray(m.older) ? m.older : undefined)
  for (const m of olderRes) assertNoInternalKeys(m, `WS older message ${m.id}`)
  ws.close()

  // Verify POST /api/say with trailing space mints a receipt and strips internal fields on both fresh and idempotent calls.
  const apiSayId = "cc0000000000000000000001"
  const sseMsgId = "cc0000000000000000000002"
  const apiSayRes = await fetch(`${url}/api/say`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ id: apiSayId, project: proj.id, text: "List " }),
  })
  assert.equal(apiSayRes.status, 200)
  const apiSayBody = await apiSayRes.json() as Record<string, unknown>
  assert.equal(apiSayBody.text, "List")
  assertNoInternalKeys(apiSayBody, "POST /api/say fresh")

  const apiSayDup = await fetch(`${url}/api/say`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ id: apiSayId, project: proj.id, text: "List " }),
  })
  assert.equal(apiSayDup.status, 200)
  assertNoInternalKeys(await apiSayDup.json() as Record<string, unknown>, "POST /api/say existing")

  // Verify GET /api/message, GET /api/quest, GET /api/state, POST /api/quest strip internal fields while keeping Run.link.
  const getMsgRes = await fetch(`${url}/api/message/bb0000000000000000000001`, { headers: authHeaders })
  assert.equal(getMsgRes.status, 200)
  assertNoInternalKeys(await getMsgRes.json() as Record<string, unknown>, "GET /api/message/bb0000000000000000000001")

  const getQuestRes = await fetch(`${url}/api/quest/q-live-1`, { headers: authHeaders })
  assert.equal(getQuestRes.status, 200)
  const apiQuest = await getQuestRes.json() as Record<string, any>
  assertNoInternalKeys(apiQuest.questions[0], "GET /api/quest/q-live-1 questions[0]")
  assert.equal(apiQuest.leader.link, "https://t3.codes/t/live1", "GET /api/quest preserves Run.link")

  const getStateRes = await fetch(`${url}/api/state`, { headers: authHeaders })
  assert.equal(getStateRes.status, 200)
  const apiState = await getStateRes.json() as { quests: any[] }
  const stateQ = apiState.quests.find(q => q.id === "q-live-1")
  assert.ok(stateQ)
  assertNoInternalKeys(stateQ.questions[0], "GET /api/state quest.questions[0]")

  const postQuestRes = await fetch(`${url}/api/quest/q-live-1`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ what: "pause" }),
  })
  assert.equal(postQuestRes.status, 200)
  const pausedQ = await postQuestRes.json() as Record<string, any>
  assertNoInternalKeys(pausedQ.questions[0], "POST /api/quest/q-live-1 questions[0]")

  // Verify GET /api/events SSE strips internal fields on live message events.
  const ac = new AbortController()
  const sseRes = await fetch(`${url}/api/events`, { headers: authHeaders, signal: ac.signal })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.getReader()
  const dec = new TextDecoder()
  // Trigger a new message event via POST /api/say while listening.
  await fetch(`${url}/api/say`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ id: sseMsgId, project: proj.id, text: "Check SSE " }),
  })
  let sseBuf = ""
  let sawSseMsg = false
  const sseDeadline = Date.now() + 5_000
  while (Date.now() < sseDeadline && !sawSseMsg) {
    const chunk = await reader.read()
    if (chunk.done) break
    sseBuf += dec.decode(chunk.value, { stream: true })
    for (const block of sseBuf.split("\n\n")) {
      if (!block.startsWith("data: ")) continue
      const parsed = JSON.parse(block.slice(6)) as { kind?: string; doc?: Record<string, unknown> }
      if (parsed.kind === "message" && parsed.doc?.id === sseMsgId) {
        assertNoInternalKeys(parsed.doc, "GET /api/events SSE message")
        sawSseMsg = true
      }
    }
  }
  ac.abort()
  assert.equal(sawSseMsg, true, `expected to observe ${sseMsgId} on GET /api/events`)

  // Directly inspect owner-actions.db receipts for all WS + API say calls.
  const oaDb = new Database(join(liveTmp, "owner-actions.db"), { readonly: true })
  const receiptFor = (targetId: string) =>
    oaDb.query<{ id: string; value_hash: string; revoked: number }, [string]>(
      "SELECT id, value_hash, revoked FROM receipts WHERE action = 'say' AND target_id = ?",
    ).get(targetId)
  const liveDb = new Database(join(liveTmp, "ichor.db"), { readonly: true })
  const storedOwnerAction = (msgId: string) => {
    const row = liveDb.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'message' AND id = ?").get(msgId)
    return row ? (JSON.parse(row.json) as { ownerAction?: string }).ownerAction : undefined
  }

  for (const tc of [...cases, { id: apiSayId, expectReceipt: true, expectStored: "List" }, { id: sseMsgId, expectReceipt: true, expectStored: "Check SSE" }]) {
    const r = receiptFor(tc.id)
    const oaField = storedOwnerAction(tc.id)
    if (tc.expectReceipt) {
      assert.ok(r && !r.revoked, `expected unrevoked say receipt for ${tc.id}`)
      assert.equal(oaField, r.id, `expected stored message.ownerAction to match receipt for ${tc.id}`)
    } else {
      assert.equal(r, null, `expected NO say receipt for ${tc.id}`)
      assert.equal(oaField, undefined, `expected NO stored message.ownerAction for ${tc.id}`)
    }
  }
  oaDb.close()
  liveDb.close()
} finally {
  app.kill()
  await app.exited
  rmSync(liveTmp, { recursive: true, force: true })
}

console.log("owner-provenance tests passed (unit + live WS + live HTTP API/SSE).")
