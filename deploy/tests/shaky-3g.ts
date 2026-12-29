/** Proves high-ping, connection-loss, idempotency, and flaky-3G hardening across client and server. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const REPO = join(import.meta.dir, "../..")

// 1. RTT EWMA, navigator.connection hint, adaptive timeouts, and chunk sizing
{
  const rtt = await import("../../src/web/rtt.ts")
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  try {
    rtt.resetRttForTest()
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { connection: { rtt: 400, effectiveType: "3g", downlink: 1.5, saveData: false } },
    })
    assert.equal(rtt.currentRttMs(), 400, "should seed from navigator.connection.rtt")
    assert.equal(rtt.uploadChunkBytes(), 256 * 1024, "3G must use 256 KiB upload chunks")
    assert.ok(rtt.pingTimeoutMs() >= 2_500, "pingTimeoutMs must never drop below 2,500 ms")

    // EWMA tracks high RTT samples smoothly
    rtt.resetRttForTest()
    rtt.recordRtt(1_200)
    assert.equal(rtt.currentRttMs(), 1_200)
    assert.equal(rtt.pingTimeoutMs(), 4_200, "1,200 ms RTT must wait 4,200 ms on wake ping")
    assert.equal(rtt.snapshotDeadlineMs(), 24_000, "1,200 ms RTT must give 24 s snapshot deadline")
    assert.equal(rtt.changeTimeoutMs(8_000), 14_400, "1,200 ms RTT must scale 8 s change timeout to 14.4 s")
    assert.equal(rtt.fetchTimeoutMs(15_000), 18_000, "1,200 ms RTT must scale 15 s fetch timeout to 18 s")

    rtt.recordRtt(400)
    assert.equal(rtt.currentRttMs(), 1_000, "EWMA (alpha=0.25): 0.75*1200 + 0.25*400 = 1000")

    // Fast link uses 2 MiB chunks
    rtt.resetRttForTest()
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { connection: { rtt: 40, effectiveType: "4g", downlink: 25, saveData: false } },
    })
    assert.equal(rtt.currentRttMs(), 40)
    assert.equal(rtt.pingTimeoutMs(), 2_500)
    assert.equal(rtt.uploadChunkBytes(), 2 * 1024 * 1024, "fast 4G link must use 2 MiB upload chunks")

    // saveData forces 256 KiB chunks even with low RTT
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { connection: { rtt: 40, effectiveType: "4g", downlink: 25, saveData: true } },
    })
    assert.equal(rtt.uploadChunkBytes(), 256 * 1024, "saveData must use 256 KiB upload chunks")

    // Low downlink forces 256 KiB chunks
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { connection: { rtt: 40, effectiveType: "4g", downlink: 1.8, saveData: false } },
    })
    assert.equal(rtt.uploadChunkBytes(), 256 * 1024, "low downlink must use 256 KiB upload chunks")
  } finally {
    rtt.resetRttForTest()
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
}

// 2. action-id.ts produces unique 24-hex client IDs
{
  const { makeActionId } = await import("../../src/web/action-id.ts")
  const a = makeActionId()
  const b = makeActionId()
  assert.match(a, /^[0-9a-f]{24}$/)
  assert.match(b, /^[0-9a-f]{24}$/)
  assert.notEqual(a, b)
}

// 3. High-ping WebSocket (800 ms RTT!) wakes up WITHOUT killing a healthy socket & defers diagnose()
{
  const rtt = await import("../../src/web/rtt.ts")
  rtt.resetRttForTest()
  const { connect } = await import("../../src/web/connection.ts")
  const prev = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    WebSocket: (globalThis as Record<string, unknown>).WebSocket,
    location: (globalThis as Record<string, unknown>).location,
    fetch: (globalThis as Record<string, unknown>).fetch,
    addEventListener: (globalThis as Record<string, unknown>).addEventListener,
    removeEventListener: (globalThis as Record<string, unknown>).removeEventListener,
  }
  const sockets: FakeWs[] = []
  let probeCalls = 0
  class FakeWs {
    readyState = 0
    onopen?: () => void
    onclose?: () => void
    onmessage?: (e: { data: string }) => void
    sent: string[] = []
    constructor() { sockets.push(this) }
    send(data: string) {
      this.sent.push(data)
      if (data === "?") {
        // Simulate an 800 ms RTT link: answer AFTER the old 600 ms timeout would have killed it!
        setTimeout(() => {
          if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ mark: "m2" }) })
        }, 800)
      }
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
  }
  const events = new EventTarget()
  const page = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } })
  Object.assign(globalThis, {
    window: globalThis,
    document: page,
    WebSocket: FakeWs,
    location: { protocol: "https:", host: "ichor.invalid", hash: "" },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    fetch: async () => { probeCalls++; return new Response("", { status: 400 }) },
  })
  try {
    let lostCount = 0
    connect({
      mark: () => "m1",
      receive: (_data, ready) => ready(),
      ready: () => {},
      lost: () => { lostCount++ },
      report: () => {},
    })
    const first = sockets[0]!
    assert.ok(first, "should open initial socket")
    first.readyState = 1
    first.onopen?.()
    first.onmessage?.({ data: JSON.stringify({ hello: "v1" }) })

    // Trigger wake ping on healthy 800 ms RTT socket
    page.dispatchEvent(new Event("visibilitychange"))
    assert.equal(first.sent[0], "?", "wake should send ping probe")

    await Bun.sleep(1_050)
    assert.equal(sockets.length, 1, "800 ms RTT healthy socket MUST NOT be killed on wake")
    assert.equal(lostCount, 0, "lost callback must not fire for healthy 800 ms RTT socket")
    assert.ok(rtt.currentRttMs() >= 700, `expected recorded RTT >= 700 ms, got ${rtt.currentRttMs()}`)

    // First transient disconnect must NOT fire extra GET /live diagnose probe
    first.close()
    await Bun.sleep(60)
    assert.equal(probeCalls, 0, "first transient disconnect must defer diagnose() HTTP probe")
    await Bun.sleep(550)
    const second = sockets[1]!
    second.readyState = 1
    second.onopen?.()
    second.onmessage?.({ data: JSON.stringify({ hello: "v2" }) })
    await Bun.sleep(1_050)
    assert.equal(probeCalls, 0, "a fresh snapshot must cancel the deferred HTTP probe")
    second.close()
    await Bun.sleep(1_650)
    assert.equal(probeCalls, 1, "a silent reconnect cannot defer the outage check until another disconnect")
    sockets[2]!.onmessage?.({ data: JSON.stringify({ hello: "v3" }) })
  } finally {
    for (const s of sockets) s.readyState = 3
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k]
      else (globalThis as Record<string, unknown>)[k] = v
    }
    rtt.resetRttForTest()
  }
}

// 4. live.ts: older ID correlation survives intervening { wrong, ask }, and ws.send throw is caught cleanly
{
  const sockets: FakeLiveWs[] = []
  let throwOnSend = false
  class FakeLiveWs {
    readyState = 0
    onopen?: () => void
    onclose?: () => void
    onmessage?: (e: { data: string }) => void
    sent: Record<string, unknown>[] = []
    constructor() { sockets.push(this) }
    send(data: string) {
      if (throwOnSend) throw new Error("socket broken")
      if (data === "?") return
      this.sent.push(JSON.parse(data) as Record<string, unknown>)
    }
    close() { this.readyState = 3; this.onclose?.() }
  }
  const ev = new EventTarget()
  const pg = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } })
  Object.assign(globalThis, {
    window: globalThis,
    document: pg,
    WebSocket: FakeLiveWs,
    location: { protocol: "https:", host: "ichor.invalid", hash: "" },
    addEventListener: ev.addEventListener.bind(ev),
    removeEventListener: ev.removeEventListener.bind(ev),
    fetch: async () => new Response("", { status: 400 }),
  })
  const live = await import(`../../src/web/live.ts?t=${Date.now()}`)
  const ws = sockets[0]!
  ws.readyState = 1
  ws.onopen?.()
  ws.onmessage?.({ data: JSON.stringify({ hello: "v1", mark: "m", me: { id: "o", role: "owner" }, docs: {} }) })

  const replies: { key: string; count: number; lost?: boolean }[] = []
  const off = live.onOlder((r: { key: string; count: number; lost?: boolean }) => replies.push({ key: r.key, count: r.count, lost: r.lost }))

  assert.equal(live.order("older", { project: "pA", before: 100 }), true)
  assert.equal(live.order("older", { project: "pB", before: 200 }), true)
  const askA = ws.sent[0]!.ask as string
  const askB = ws.sent[1]!.ask as string
  assert.ok(askA && askB && askA !== askB, "each older request must carry a unique ask id")

  // Intervening { wrong, ask: askA } must prune only pA without desyncing pB!
  ws.onmessage?.({ data: JSON.stringify({ wrong: "Failed older", ask: askA }) })
  ws.onmessage?.({
    data: JSON.stringify({
      older: [{ id: "mB", project: "pB", from: "you", text: "hi", at: 150 }],
      ask: askB,
    }),
  })
  off()

  assert.equal(replies.length, 2)
  assert.equal(replies[0]!.key, "pA")
  assert.equal(replies[0]!.lost, true)
  assert.equal(replies[1]!.key, "pB")
  assert.equal(replies[1]!.lost, undefined)
  assert.equal(replies[1]!.count, 1)

  // ws.send() throwing must NOT throw uncaught exception in order() or change()
  throwOnSend = true
  assert.equal(live.order("tavern", { project: "pA", text: "hello" }), false)
  const ans = await live.change("tavern", { project: "pA", text: "hello" })
  assert.equal(ans.ok, false)
  if (!ans.ok) assert.equal(ans.offline, true)
}

// 5. Server idempotency: tavern & quest.say clientId dedupe prevents duplicates, say.ts echoes ask
{
  const ts = fakeTs()
  try {
    const now = Date.now()
    const home = join(REPO, ".tmp-shaky-3g-home")
    Object.assign(process.env, ts.env, { ICHOR_HOME: home, ICHOR_PAUSED: "1" })
    const { save, all } = await import("../../src/store.ts")
    save("user", { id: "owner", name: "Owner", email: "o@e.x", role: "owner", at: now } as never)
    save("project", { id: "p-shaky", name: "Shaky", repo: "git@example.com:a/b.git", branch: "main", at: now } as never)
    save("quest", {
      id: "q-shaky",
      n: 1,
      project: "p-shaky",
      title: "Shaky Quest",
      goal: "Test dedupe",
      state: "working",
      words: [],
      at: now,
      round: 0,
      by: "owner",
    } as never)
    const { orders: tavernOrders } = await import("../../src/orders/tavern.ts")
    const { orders: questOrders } = await import("../../src/orders/quest.ts")
    const { orders: sayOrders } = await import("../../src/orders/say.ts")
    const me = { id: "owner", name: "Owner", owner: true, trying: false } as const

    const tClientId = "a1b2c3d4e5f6a1b2c3d4e5f6"
    const beforeTavern = all("tavern").length
    tavernOrders.tavern({ project: "p-shaky", text: "Only once!", clientId: tClientId }, me as never)
    tavernOrders.tavern({ project: "p-shaky", text: "Only once!", clientId: tClientId }, me as never)
    assert.equal(all("tavern").length, beforeTavern + 1, "tavern retry with same clientId must deduplicate")

    assert.throws(() => {
      tavernOrders.tavern({ project: "p-shaky", text: "Bad id", clientId: "bad!" }, me as never)
    }, "invalid tavern clientId must be rejected")

    const qClientId = "f6e5d4c3b2a1f6e5d4c3b2a1"
    const beforeMsgs = all("message").filter(m => m.text.includes("Note once!")).length
    questOrders.quest({ id: "q-shaky", what: "say", text: "Note once!", clientId: qClientId }, me as never)
    questOrders.quest({ id: "q-shaky", what: "say", text: "Note once!", clientId: qClientId }, me as never)
    const afterMsgs = all("message").filter(m => m.text.includes("Note once!")).length
    const afterWords = all("quest").find(x => x.id === "q-shaky")?.words?.length ?? 0
    assert.equal(afterMsgs + afterWords, beforeMsgs + 1, "quest.say retry with same clientId must deduplicate")

    const olderRes = sayOrders.older({ project: "p-shaky", before: now + 1000, ask: "o42" }, me as never) as { older: unknown[]; ask?: string }
    assert.equal(olderRes.ask, "o42", "older order must echo ask id")
    assert.ok(Array.isArray(olderRes.older))
  } finally {
    const { rmSync } = await import("node:fs")
    rmSync(join(REPO, ".tmp-shaky-3g-home"), { recursive: true, force: true })
    ts.close()
  }
}

// 6. outbox.ts: per-chat FIFO does not block chat B when chat A is in backoff
{
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
      removeItem: (k: string) => { storage.delete(k) },
      clear: () => { storage.clear() },
      key: (i: number) => [...storage.keys()][i] ?? null,
      get length() { return storage.size },
    },
  })
  const outbox = await import(`../../src/web/outbox.ts?t=${Date.now()}`)
  const sent: { id: string; project?: string; text: string }[] = []
  outbox.attach(
    (payload: object) => {
      sent.push(payload as { id: string; project?: string; text: string })
      return true
    },
    () => {},
  )
  outbox.onHello("u1")

  assert.equal(outbox.enqueue({ person: "u1", chat: "chatA", target: () => ({ project: "chatA" }), text: "A1", files: [] }).ok, true)
  assert.equal(outbox.enqueue({ person: "u1", chat: "chatA", target: () => ({ project: "chatA" }), text: "A2", files: [] }).ok, true)
  assert.equal(outbox.enqueue({ person: "u1", chat: "chatB", target: () => ({ project: "chatB" }), text: "B1", files: [] }).ok, true)

  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.text, "A1")

  // Back off A1 with again: true -> chat B (B1) must go immediately, and A2 must NOT jump ahead of A1!
  outbox.onRefused(sent[0]!.id, "Busy", true)
  assert.equal(sent.length, 2, "chat B must send immediately when chat A is backed off")
  assert.equal(sent[1]!.text, "B1", "A2 must NOT overtake backed-off A1 within chat A")
  outbox.onGot(sent[1]!.id)
  outbox.onClose()
}

// 7. sw.js keeps navigation timeout + preserves /eta, retired 404s, /share, and push
{
  const sw = readFileSync(join(REPO, "src/web/sw.js"), "utf8")
  assert.match(sw, /fetchWithTimeout\(request,\s*10_000\)/, "sw.js must bound navigation fetches to 10 s")
  assert.match(sw, /"eta"/, "sw.js must preserve /eta")
  assert.match(sw, /"share"/, "sw.js must preserve /share")
  assert.match(sw, /realm\|weather/, "sw.js must preserve retired image 404s")
  assert.match(sw, /addEventListener\("push"/, "sw.js must preserve push handler")
}

console.log("Shaky 3G hardening passed: RTT EWMA, high-ping wake, older ask correlation, clientId dedupe, outbox per-chat lanes, sw timeout.")
process.exit(0)
