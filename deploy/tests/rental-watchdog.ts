/** A real supervised rental agent with isolated state. Nothing reaches Agent 37. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { machineMetrics } from "../../src/agents/machine-metrics.ts"
import type { AgentSocketData } from "../../src/agents/machine-state.ts"

if (!process.env.ICHOR_WATCH_TEST) {
  const home = mkdtempSync("/tmp/ichor-watch-")
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: { HOME: home, PATH: process.env.PATH, ICHOR_HOME: home, ICHOR_WATCH_TEST: home,
        ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_AGENT_PING_MS: "1000",
        ICHOR_AGENT_WELCOME_MS: "1200", ICHOR_AGENT_RETRY_MS: "100", ICHOR_AGENT_WATCH_MS: "2000" },
      stdout: "inherit", stderr: "inherit", timeout: 40_000,
    })
    assert.equal(child.exitCode, 0, "isolated watchdog")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

const home = process.env.ICHOR_WATCH_TEST
const { get, save } = await import("../../src/store.ts")
const { conns, keysTable } = await import("../../src/agents/machine-state.ts")
const { onOpen, onMessage, onClose } = await import("../../src/agents/machine-socket.ts")
const { runOnAgent, stop } = await import("../../src/agents/machine.ts")
const id = "a37-123abc"
const server = save("server", { id, on: false, ssh: null, rented: { instance: "fixture", made: Date.now(), project: "project", state: "awake", drain: true } })
keysTable.set(id, { server: id, hash: "fixture", joined: Date.now() })

async function until(what: string, ok: () => boolean, limit = 6000) {
  const end = performance.now() + limit
  while (!ok()) {
    assert.ok(performance.now() < end, what)
    await Bun.sleep(25)
  }
}

let upgrades = 0
const listener = Bun.serve<AgentSocketData>({
  hostname: "127.0.0.1", port: 0,
  async fetch(req, s) {
    if (req.headers.get("upgrade") !== "websocket") return new Response(null)
    if (++upgrades === 1) {
      await Bun.sleep(8000)
      return new Response(null, { status: 503 })
    }
    if (!s.upgrade(req, { data: { kind: "agent", server: id, keyHash: "fixture", ip: "127.0.0.1" } })) return new Response(null, { status: 400 })
  },
  websocket: { open: onOpen, close: onClose, message: onMessage },
})
const dir = join(home, ".ichor/agent")
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, "config.json"), JSON.stringify({ server: id, origin: `http://127.0.0.1:${listener.port}` }))
writeFileSync(join(dir, "key"), "fixture")
// Block the replacement's first journal sync longer than the test watchdog.
// Preload only in this installation so the production agent and its hash stay intact.
writeFileSync(join(home, "bunfig.toml"), 'preload = ["./slow-journal.ts"]')
writeFileSync(join(home, "slow-journal.ts"), `
import { mock } from "bun:test"
import * as fs from "node:fs"
if (process.argv[2] === "connect" && process.argv[3] === "1") {
  const sync = fs.fsyncSync
  mock.module("node:fs", () => ({ ...fs, fsyncSync(fd) {
    if (fs.readlinkSync("/proc/self/fd/" + fd).endsWith(".started")) {
      fs.writeFileSync("sync-started", "")
      Bun.sleepSync(3000)
    }
    sync(fd)
  } }))
}
`)
const keep = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/agent.ts"), "keep"], {
  cwd: home, stdout: "ignore", stderr: "inherit", detached: true,
})
try {
  await until("agent stuck waiting for the first WebSocket upgrade", () => !!conns.get(id)?.welcomed)
  console.log("The first upgrade never answered. The same installation reconnected.")
  const metrics = () => get("server", id)?.agent?.metrics
  await until("missing agent metrics", () => !!metrics())
  assert.equal(metrics()!.restarts, 0)
  assert.ok(metrics()!.rssBytes > 0 && metrics()!.roundTripMs >= 0)
  assert.equal(metrics()!.supervised, true)
  assert.equal(machineMetrics({ ...metrics(), running: -1 }, 5, 10), undefined)
  assert.equal(machineMetrics({ ...metrics(), secrets: "omit" }, 5, 10)?.roundTripMs, 5)
  assert.ok(!("secrets" in machineMetrics({ ...metrics(), secrets: "omit" }, 5, 10)!))
  const pid = Number((await runOnAgent(server, 'ps -o ppid= -p "$PPID"', {}, "", 2_000))?.out.trim())
  assert.ok(pid > 1)
  const proc = readFileSync(`/proc/${pid}/cmdline`, "utf8")
  assert.ok(proc.includes("agent.ts") && proc.includes("connect"), proc)
  const count = join(home, "count")
  const result = runOnAgent(server, 'echo x >> "$COUNT"; sleep 3; echo ready', { COUNT: count }, "", 10_000)
  await until("no live command count", () => existsSync(count) && metrics()?.running === 1 && metrics()!.completed >= 1)
  process.kill(pid, "SIGSTOP")
  // Lose only the socket while the draining agent still owns the command.
  const original = conns.get(id)!
  original.ws.terminate()
  await Bun.sleep(2800)
  process.kill(pid, "SIGCONT")
  const response = await result
  assert.equal(response?.out.trim(), "ready")
  assert.equal(readFileSync(count, "utf8"), "x\n")
  // Welcome clears the previous sample. A replayed result can beat the first pong.
  await until("missing heartbeat after command replay", () => metrics()?.completed === 2)
  assert.notEqual(conns.get(id), original)
  assert.equal(metrics()!.restarts, 0)
  console.log("A command longer than the watchdog interval finished once across a draining worker reconnect.")
  assert.ok(!get("server", id)!.on && !get("server", id)!.load)
  const first = conns.get(id)!
  save("server", { ...get("server", id)!, rented: { ...server.rented!, drain: undefined } })
  await until("owner sleep request did not disarm the watchdog", () => metrics()?.supervised === false)
  process.kill(pid, "SIGSTOP")
  await Bun.sleep(2800)
  process.kill(pid, "SIGCONT")
  save("server", { ...get("server", id)!, on: true })
  await until("agent did not resume supervision", () => metrics()?.supervised === true)
  assert.equal(metrics()?.restarts, 0)
  console.log("Owner-requested sleep disabled the watchdog.")
  process.kill(pid, "SIGSTOP")
  await until("the supervised frozen agent did not restart", () => conns.get(id) !== first && metrics()?.restarts === 1, 10_000)
  assert.ok(!existsSync(`/proc/${pid}`))
  const resumed = await runOnAgent(server, "echo resumed", {}, "", 3000)
  assert.ok(existsSync(join(home, "sync-started")), "journal delay was not exercised")
  assert.equal(resumed?.out.trim(), "resumed", resumed?.err)
  await until("the same replacement did not report completion", () => metrics()?.restarts === 1 && metrics()?.completed === 1)
  console.log("A slow journal sync outlasted the watchdog without a second restart.")
  assert.equal(readFileSync(count, "utf8"), "x\n")
  assert.equal(readFileSync(join(dir, "key"), "utf8"), "fixture")
  assert.equal(keep.exitCode, null)
  console.log("One frozen rental agent restarted. The same supervisor and key answered a new command.")
} finally {
  try { process.kill(-keep.pid, "SIGKILL") } catch {}
  await keep.exited
  stop()
  await listener.stop(true)
}
