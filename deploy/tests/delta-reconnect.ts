/** Replay the two independent channels in a disposable home, without contacting the fleet. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentSocketData } from "../../src/agents/machine-state.ts"

if (!process.env.DELTA_REPLAY) {
  const home = mkdtempSync("/tmp/ichor-reconnect-")
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        HOME: home, PATH: `${home}:${process.env.PATH}`, ICHOR_HOME: home, DELTA_REPLAY: home,
        ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_ORIGIN: "https://replay.invalid",
        ICHOR_AGENT_PING_MS: "1000", ICHOR_AGENT_RETRY_MS: "150",
      },
      stdout: "inherit", stderr: "inherit", timeout: 28_000,
    })
    assert.equal(child.exitCode, 0, "isolated reconnect replay")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

const home = process.env.DELTA_REPLAY
const { save, get } = await import("../../src/store.ts")
const { byAgent, heardLoad, run } = await import("../../src/servers.ts")
const { take } = await import("../../src/hear.ts")
const { usable, measured } = await import("../../src/startup-memory.ts")
const { onOpen, onMessage, onClose } = await import("../../src/agents/machine-socket.ts")
const { conns, keysTable, pending } = await import("../../src/agents/machine-state.ts")
const { connected, stop } = await import("../../src/agents/machine.ts")
const { checkMachineAgents } = await import("../../src/agents/machine-auto.ts")

// Freeze receipt time. Run the actual helper sampler with a deterministic wall clock
// and one second of elapsed monotonic time since receiving the controller's hello.
function clocks() {
  const real = Date.now
  let now = real()
  Date.now = () => now
  try {
    for (const skew of [0, 67, 66, -67]) {
      const id = "clock-" + skew
      save("server", { id, ssh: null, on: true })
      let sent: number | undefined
      const line = { server: id, last: 0, open: false, proven: false, wrong: 0, end() {},
        send(x: object) { if ("clock" in x && typeof x.clock === "number") sent = x.clock } }
      take(id, line, '{"hi":"replay"}')
      for (let i = 0; i < 2; i++) {
        now += i === 0 ? 1000 : 900
        const sample = Bun.spawnSync(["python3", "-I", "-c", `
import inspect
exec(open("src/hear.py").read().split("def main():")[0])
time.time_ns = lambda: ${now + skew} * 1000000
time.monotonic_ns = lambda: 1000000000
if len(inspect.signature(load).parameters) == 1: load(ticks())
else: load(ticks(), (${sent ?? 0}, 0))
`], { cwd: join(import.meta.dir, "../..") })
        assert.equal(sample.exitCode, 0, sample.stderr.toString())
        const raw = JSON.parse(sample.stdout.toString()).load
        take(id, line, sample.stdout.toString())
        const load = get("server", id)!.load!
        assert.ok(load.online, `healthy worker ${skew} ms ahead marked away, sample minus receipt ${raw.sampledAt - now} ms`)
        assert.equal(load.at, now)
        assert.equal(measured(id, load, now - 100, now), false)
        assert.ok(usable(load, now + 59_999))
        assert.ok(!usable(load, now + 60_000))
        if (i === 0) {
          now += 100
          heardLoad(id, { ...raw, sampledAt: now, t3: false })
          assert.equal(get("server", id)?.load?.online, false)
        } else {
          now += 60_001
          heardLoad(id, raw)
          assert.equal(get("server", id)?.load?.online, false)
        }
      }
      save("server", { id, ssh: null, on: false })
    }
  } finally { Date.now = real }
  console.log("Clock offsets 0, +67, +66 and -67 ms stayed eligible. T3 failure and expired samples did not.")
}

async function until(label: string, ready: () => boolean) {
  const end = performance.now() + 8000
  while (!ready()) {
    assert.ok(performance.now() < end, label)
    await Bun.sleep(20)
  }
}

clocks()

const id = "replay"
const server = save("server", { id, ssh: null, on: true })
const dir = join(home, ".ichor/agent")
mkdirSync(dir, { recursive: true })
keysTable.set(id, { server: id, hash: "fixture", joined: Date.now() })
let muted: Parameters<typeof onOpen>[0] | undefined
let dropped = false, recovered = false, running = false, beats = 0
let command = ""
const lostIds = new Set<string>()
const helloDone = new Set<string>()
let lastMetrics: Record<string, unknown> | undefined
const listener = Bun.serve<AgentSocketData>({
  hostname: "127.0.0.1", port: 0,
  fetch(req, s) {
    if (!s.upgrade(req, { data: { kind: "agent", server: id, keyHash: "fixture", ip: "127.0.0.1" } })) return new Response(null, { status: 400 })
  },
  websocket: {
    open: onOpen, close: onClose,
    message(ws, data) {
      if (ws === muted) return
      const m = JSON.parse(String(data))
      if (m.t === "ping" || m.t === "pong") {
        beats++
        if (m.t === "pong" && m.metrics) lastMetrics = m.metrics
      }
      if (m.t === "run.lost" && typeof m.id === "string") lostIds.add(m.id)
      if (m.t === "run.ack" && !command) {
        command = m.id
        ws.terminate() // lost acknowledgement after spawn
        return
      }
      if (m.t === "hello" && Array.isArray(m.done)) {
        for (const d of m.done) if (typeof d === "string") helloDone.add(d)
      }
      if (m.t === "hello" && command) {
        if (m.running.includes(command)) running = true
        if (m.done.includes(command)) recovered = true
      }
      if (m.t === "res.start" && m.id === command && !dropped) {
        dropped = true
        muted = ws
        ws.terminate() // result is on disk, no result parts accepted
        return
      }
      onMessage(ws, data)
    },
  },
})
mkdirSync(join(dir, "journal"), { recursive: true })
mkdirSync(join(dir, "results"), { recursive: true })
const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000)
const tenMinAgo = new Date(Date.now() - 10 * 60_000)
const oldAcked = join(dir, "journal", "old-acked.acked")
const recentAcked = join(dir, "journal", "recent-acked.acked")
const oldStarted = join(dir, "journal", "old-started.started")
const oldResult = join(dir, "results", "old-result.json")
for (const [f, t] of [[oldAcked, threeHoursAgo], [recentAcked, tenMinAgo], [oldStarted, threeHoursAgo], [oldResult, threeHoursAgo]] as const) {
  writeFileSync(f, "1\n")
  utimesSync(f, t, t)
}
writeFileSync(join(dir, "config.json"), JSON.stringify({ server: id, origin: `http://127.0.0.1:${listener.port}` }))
writeFileSync(join(dir, "key"), "fixture")
const agent = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/agent.ts"), "work"], {
  stdout: "ignore", stderr: "inherit",
})
try {
  await until("no healthy heartbeat", () => connected(id) && beats > 0)
  await until("old acked file not swept", () => !existsSync(oldAcked))
  assert.ok(existsSync(recentAcked), "recent .acked was swept too early")
  assert.ok(existsSync(oldStarted), "3h-old .started was swept too early")
  assert.ok(helloDone.has("old-result"), "3h-old .json result was swept before hello reported it")
  console.log("Async sweepJournal pruned 3h-old .acked and kept recent .acked, .started, and .json.")

  const first = conns.get(id)!
  const count = join(home, "count"), gate = join(home, "continue")
  const result = run(server, 'echo one >> "$COUNT"; while [ ! -f "$GATE" ]; do sleep .05; done; echo saved',
    { COUNT: count, GATE: gate }, "", 10_000)
  await until("no running journal entry", () => running && existsSync(count))
  onClose(first.ws)
  onMessage(first.ws, JSON.stringify({ t: "run.lost", id: command }))
  assert.ok(connected(id) && pending.has(command))
  writeFileSync(gate, "")
  await until("no pending result replay", () => recovered && !pending.has(command))
  const answer = await result
  assert.ok(answer.ok && answer.out.trim() === "saved", answer.err)
  await until("result not acknowledged", () => existsSync(join(dir, "journal", command + ".acked")))
  assert.equal(readFileSync(count, "utf8"), "one\n")
  assert.ok(dropped)
  const current = conns.get(id)!
  muted = current.ws
  await until("silent connection retained", () => conns.get(id) !== current)
  await until("no reconnect after silence", () => connected(id))
  console.log("Lost run acknowledgement, running reconnect, saved result replay, one append and genuine silence recovered.")

  // Invalid run.part payload sends run.lost instead of silently swallowing.
  const badJsonId = "bad-json-1"
  const badScriptId = "bad-script-1"
  const live = conns.get(id)!
  live.ws.send(JSON.stringify({ t: "run.start", id: badJsonId, ms: 1000, parts: 1 }))
  live.ws.send(JSON.stringify({ t: "run.part", id: badJsonId, seq: 0, d: Buffer.from("{bad", "utf8").toString("base64") }))
  live.ws.send(JSON.stringify({ t: "run.start", id: badScriptId, ms: 1000, parts: 1 }))
  live.ws.send(JSON.stringify({ t: "run.part", id: badScriptId, seq: 0, d: Buffer.from(JSON.stringify({ env: {} }), "utf8").toString("base64") }))
  await until("corrupt run.part did not send run.lost", () => lostIds.has(badJsonId) && lostIds.has(badScriptId))
  console.log("Corrupt run.part JSON and missing script sent run.lost.")

  // Flush TextDecoder on EOF (truncated trailing UTF-8 byte becomes U+FFFD).
  const flushed = await run(server, "printf '\\303'", {}, "", 5_000)
  assert.ok(flushed.ok && flushed.out === "\uFFFD", `expected flushed U+FFFD, got ${JSON.stringify(flushed.out)}`)
  console.log("drain() flushed TextDecoder at EOF.")

  // Exit 137 without timeout must not be reported as a timeout or increment timeouts.
  const pingBefore = Date.now()
  live.ws.send(JSON.stringify({ t: "ping", at: pingBefore }))
  await until("no pong metrics", () => !!lastMetrics)
  const { machineMetrics } = await import("../../src/agents/machine-metrics.ts")
  const timeoutsBefore = (lastMetrics!.timeouts as number) ?? 0
  const killed = await run(server, "kill -9 $$", {}, "", 10_000)
  assert.ok(!killed.ok && killed.err === "Process was killed (exit 137 / possible OOM).", `unexpected 137 err: ${JSON.stringify(killed.err)}`)
  lastMetrics = undefined
  const pingAfter = Date.now()
  live.ws.send(JSON.stringify({ t: "ping", at: pingAfter }))
  await until("no pong metrics after exit 137", () => !!lastMetrics)
  const parsedMetrics = machineMetrics(lastMetrics, pingAfter, Date.now() + 100)
  assert.ok(parsedMetrics, "machineMetrics rejected pong metrics (e.g. non-integer loopLagMs)")
  assert.equal(parsedMetrics.timeouts, timeoutsBefore, "exit 137 incremented timeouts")
  console.log("Exit 137 reported possible OOM without incrementing timeouts; pong metrics passed validation.")

  // Genuine timeout (exit 124) still reports timeout and increments timeouts.
  const timedOut = await run(server, "sleep 5", {}, "", 1_000)
  assert.ok(!timedOut.ok && timedOut.err === "It took too long.", `unexpected 124 err: ${JSON.stringify(timedOut.err)}`)
  lastMetrics = undefined
  const pingAfterTimeout = Date.now()
  live.ws.send(JSON.stringify({ t: "ping", at: pingAfterTimeout }))
  await until("no pong metrics after timeout", () => !!lastMetrics)
  assert.equal(lastMetrics!.timeouts, timeoutsBefore + 1, "exit 124 did not increment timeouts")
  console.log("Exit 124 reported timeout and incremented timeouts.")
} finally {
  agent.kill()
  await agent.exited
  stop()
  await listener.stop(true)
}

// Replay missing inventory on a replacement transport with and without run.ack.
// The wire discards frames. Only an unsafe local fallback can append a second line.
function replacement() {
  const ws = {
    data: { kind: "agent", server: id, keyHash: "fixture", ip: "127.0.0.1" },
    send(data: string) { return data.length }, close() {},
  } as unknown as Parameters<typeof onOpen>[0]
  onOpen(ws)
  onMessage(ws, JSON.stringify({ t: "hello", install: "same", version: "test", running: [], done: [], lost: [] }))
  return ws
}
for (const ack of [false, true]) {
  const previous = replacement()
  const count = join(home, "count")
  const uncertain = run(server, 'echo duplicate >> "$COUNT"', { COUNT: count })
  const [request] = pending.keys()
  assert.ok(request)
  if (ack) onMessage(previous, JSON.stringify({ t: "run.ack", id: request, seq: 0 }))
  const next = replacement()
  onClose(previous)
  assert.ok(connected(id))
  assert.equal((await uncertain).lost, true, "missing inventory after complete send permitted fallback")
  assert.equal(readFileSync(count, "utf8"), "one\n")
  onClose(next)
}
save("server", { ...server, on: false })
let attempts = 0
byAgent.run = async () => {
  attempts++
  return { ok: false, out: "", err: "offline" }
}
save("server", { id: "setup", on: true, ssh: "fixture" })
for (let i = 0; i < 6; i++) await checkMachineAgents(Date.now() + i * 600_000)
assert.equal(attempts, 3)
assert.match(get("server", "setup")?.agent?.why ?? "", /three attempts/)
save("server", { id: "setup", on: true, ssh: "other" })
await checkMachineAgents()
assert.equal(attempts, 4)
console.log("Six monitoring rounds allowed three automatic setup attempts. A new destination reset the limit.")
