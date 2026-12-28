/** Replace the socket twice, either before or after the last command frame. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { ServerWebSocket } from "bun"
import type { AgentSocketData } from "../../src/agents/machine-state.ts"

const home = mkdtempSync("/tmp/ichor-unsent-")
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { save } = await import("../../src/store.ts")
  const { conns, keysTable, pending, program, pumpOutbound, sendFrame } = await import("../../src/agents/machine-state.ts")
  const { onOpen, onMessage } = await import("../../src/agents/machine-socket.ts")
  const { runOnAgent, stop } = await import("../../src/agents/machine.ts")
  const id = "a37-123abc"
  const server = save("server", { id, on: true, ssh: null, agent: { only: true, joined: Date.now() },
    rented: { instance: "fixture", made: Date.now(), project: "p", state: "awake" } })
  keysTable.set(id, { server: id, hash: "fixture", joined: Date.now() })
  let sent = 0
  function makeWs(onSend?: (data: string) => number) {
    return { data: { server: id, keyHash: "fixture", ip: "127.0.0.1", kind: "agent" },
      send(data: string) {
        if (onSend) return onSend(data)
        if (JSON.parse(data).t === "run.start") sent++
        return data.length
      }, close() {},
    } as unknown as ServerWebSocket<AgentSocketData>
  }
  function replace(hello = true) {
    const ws = makeWs()
    onOpen(ws)
    if (hello) onMessage(ws, JSON.stringify({ t: "hello", version: program().sha, install: "same" }))
    return ws
  }
  replace()
  const partial = runOnAgent(server, "true", {}, "x".repeat(500_000), 1000)
  assert.equal([...pending.values()][0]?.sentAll, false)
  replace()
  await Bun.sleep(0)
  assert.equal(sent, 2)
  assert.equal([...pending.values()][0]?.sentAll, false)
  replace()
  const result = await partial
  assert.ok(result && !result.ok && !result.lost && result.notStarted)
  assert.equal(pending.size, 0)
  assert.equal(sent, 2)
  console.log("Two interrupted transfers before the final frame proved the command never started.")
  const complete = runOnAgent(server, "true", {}, "", 1000)
  assert.equal([...pending.values()][0]?.sentAll, true)
  replace()
  const unknown = await complete
  assert.ok(unknown?.lost && !unknown.notStarted)
  assert.equal(sent, 3)
  assert.equal(pending.size, 0)
  assert.equal(conns.size, 1)
  console.log("An unacknowledged complete send stayed protected without another command.")
  const connection = conns.get(id)!
  connection.updating = true
  const deferred = await runOnAgent(server, "true", {}, "", 15)
  assert.ok(deferred?.notStarted && !deferred.lost)
  assert.equal(sent, 3)
  assert.equal(pending.size, 0)
  connection.updating = false
  const interrupted = runOnAgent(server, "true", {}, "x".repeat(500_000), 1000)
  assert.equal([...pending.values()][0]?.sentAll, false)
  replace()
  conns.get(id)!.updating = true
  const declined = await interrupted
  assert.ok(declined?.notStarted && !declined.lost)
  assert.equal(sent, 4)
  assert.equal(pending.size, 0)
  console.log("A drain before the first send or before an incomplete retry returned an explicit non-start.")
  conns.delete(id)
  const { run } = await import("../../src/servers.ts")
  assert.equal((await run(server, "true")).notStarted, true)
  save("server", { ...server, rented: { ...server.rented!, state: "asleep" } })
  assert.equal((await run(server, "true")).notStarted, true)
  assert.equal(sent, 4)
  console.log("An offline agent-only worker and sleeping rental sent no command.")

  // sendFrame returns false on dropped/throwing send, leaving sentAll false.
  save("server", { ...server, rented: { ...server.rented!, state: "awake" } })
  let failSend = false
  const failingWs = makeWs(data => {
    if (failSend) return 0
    if (JSON.parse(data).t === "run.start") sent++
    return data.length
  })
  onOpen(failingWs)
  onMessage(failingWs, JSON.stringify({ t: "hello", version: program().sha, install: "same" }))
  const failConn = conns.get(id)!
  assert.equal(sendFrame(failConn, { t: "ping", at: 1 }), true)
  failSend = true
  assert.equal(sendFrame(failConn, { t: "ping", at: 2 }), false)
  const unsentOut = { id: "unsent-1", b64: Buffer.from("{}").toString("base64"), parts: 1, nextSeq: 0, inFlight: new Set<number>(), sentAll: false }
  failConn.outbound.set(unsentOut.id, unsentOut)
  pending.set(unsentOut.id, { id: unsentOut.id, server: id, install: "same", sentAll: false, timer: setTimeout(() => {}, 60_000), resolve() {} })
  pumpOutbound(failConn, unsentOut)
  assert.equal(unsentOut.sentAll, false)
  assert.equal(pending.get(unsentOut.id)?.sentAll, false)
  assert.equal(unsentOut.nextSeq, 0)
  clearTimeout(pending.get(unsentOut.id)!.timer)
  pending.delete(unsentOut.id)
  failConn.outbound.delete(unsentOut.id)
  const throwingWs = makeWs(() => { throw new Error("closed") })
  onOpen(throwingWs)
  assert.equal(sendFrame(conns.get(id)!, { t: "ping", at: 3 }), false)
  console.log("sendFrame returned false on 0/throw and kept sentAll false.")

  // Replacing a socket before hello promptly resolves unsent commands as never-started.
  replace()
  const stalledPromise = runOnAgent(server, "true", {}, "x".repeat(500_000), 10_000)
  assert.equal([...pending.values()][0]?.sentAll, false)
  const startedAt = performance.now()
  replace(false) // open only, no hello
  const stalledResult = await stalledPromise
  assert.ok(performance.now() - startedAt < 2_000, "replacement without hello stranded unsent command")
  assert.ok(stalledResult && !stalledResult.ok && stalledResult.notStarted && !stalledResult.lost)
  assert.equal(pending.size, 0)
  console.log("Replacing a socket before hello promptly resolved unsent commands as never-started.")

  // Corrupt res.part JSON still sends res.done so the agent deletes the corrupt result file.
  const sentTypes: string[] = []
  const corruptWs = makeWs(data => {
    const m = JSON.parse(data)
    sentTypes.push(`${m.t}:${m.id ?? ""}`)
    return data.length
  })
  onOpen(corruptWs)
  onMessage(corruptWs, JSON.stringify({ t: "hello", version: program().sha, install: "same" }))
  const cid = "corrupt-res-1"
  let resolvedCorrupt: unknown
  pending.set(cid, {
    id: cid, server: id, install: "same", sentAll: true,
    timer: setTimeout(() => {}, 10_000),
    resolve(o) { resolvedCorrupt = o },
  })
  onMessage(corruptWs, JSON.stringify({ t: "res.start", id: cid, parts: 1 }))
  onMessage(corruptWs, JSON.stringify({ t: "res.part", id: cid, seq: 0, d: Buffer.from("{not-json", "utf8").toString("base64") }))
  assert.ok(sentTypes.includes(`res.done:${cid}`), `expected res.done for corrupt payload, got ${sentTypes.join(",")}`)
  assert.ok(resolvedCorrupt && typeof resolvedCorrupt === "object" && (resolvedCorrupt as { lost?: boolean }).lost === true)
  assert.equal(pending.size, 0)
  console.log("Corrupt res.part sent res.done and resolved pending as lost.")
  stop()
} finally {
  rmSync(home, { recursive: true, force: true })
}
