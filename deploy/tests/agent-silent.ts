/**
 * Two faults of the Ichor agent, with real src/main.ts, src/agent.ts and install script, in isolated temp dirs:
 * 1. A foreign live pid in keep.pid (as after a fresh boot) must not count as the agent: the install starts it.
 * 2. A line that goes silent without closing ends at once, so a running command is answered in seconds, and runs once.
 * The agent reaches Ichor through a small TCP proxy that can fall silent. Both parts always run.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { connect, createServer, type Socket } from "node:net"
import { dirname, join } from "node:path"
import { freePort } from "../side.ts"

const ROOT = join(import.meta.dir, "../..")
const BASE_PATH = `${dirname(process.execPath)}:${process.env.PATH!}`
const SERVER = "silent-box"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function until(what: string, check: () => unknown, maxMs: number) {
  const end = Date.now() + maxMs
  while (Date.now() < end) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error(what)
}

// --- Isolated child re-exec so HOME/ICHOR_HOME/T3CODE_HOME are throwaway dirs before any src/* import ---

if (!process.env.ICHOR_AGENT_SILENT_CHILD) {
  const root = mkdtempSync("/tmp/ichor-agent-silent-")
  for (const name of ["own-home", "ichor", "t3", "agent-home"]) mkdirSync(join(root, name), { mode: 0o700 })
  let exit = 1
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      cwd: ROOT,
      env: {
        PATH: BASE_PATH,
        HOME: join(root, "own-home"),
        ICHOR_HOME: join(root, "ichor"),
        T3CODE_HOME: join(root, "t3"),
        ICHOR_TEST: "1",
        ICHOR_AGENT_SILENT_CHILD: "1",
        ICHOR_AGENT_SILENT_ROOT: root,
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    exit = child.exitCode ?? 1
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(exit)
}

const root = process.env.ICHOR_AGENT_SILENT_ROOT!
const agentHome = join(root, "agent-home")
const agentDir = join(agentHome, ".ichor/agent")
const keepPidFile = join(agentDir, "keep.pid")

// --- TCP proxy: silence() makes the pairs it has pass nothing on and close nothing; new pairs pass ---

const ichorPort = freePort()
const pairs = new Set<{ silent: boolean }>()
const sockets = new Set<Socket>()

const proxy = createServer({ allowHalfOpen: true }, client => {
  const upstream = connect({ host: "127.0.0.1", port: ichorPort, allowHalfOpen: true })
  const pair = { silent: false }
  pairs.add(pair)
  for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
    sockets.add(from)
    from.on("data", data => { if (!pair.silent) to.write(data) })
    from.on("end", () => { if (!pair.silent) to.end() })
    from.on("error", () => { if (!pair.silent) to.destroy() })
    from.on("close", () => { sockets.delete(from) })
  }
})
await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve))
const address = proxy.address()
need(address && typeof address === "object", "The proxy has no port.")
const origin = `http://127.0.0.1:${address.port}`

// --- Ichor in this process ---

Object.assign(process.env, {
  ICHOR_PORT: String(ichorPort),
  ICHOR_HOST: "127.0.0.1",
  ICHOR_ORIGIN: origin,
  ICHOR_OWNER: "owner@example.invalid",
  ICHOR_EMPTY: "1",
  ICHOR_DEV: "1",
  ICHOR_AGENT_PING_MS: "1000",
})

const store = await import("../../src/store.ts")
const servers = await import("../../src/servers.ts")
const agents = await import("../../src/agents.ts")
await import("../../src/main.ts")

// --- Processes: stop only what this test started ---

const sleeper = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" })
const keeps = new Set<number>()

function keepPid(): number | undefined {
  if (!existsSync(keepPidFile)) return undefined
  const pid = Number(readFileSync(keepPidFile, "utf8").trim())
  if (!Number.isInteger(pid) || pid <= 1) return undefined
  if (pid !== sleeper.pid) keeps.add(pid)
  return pid
}

function childPids(parent: number): number[] {
  if (!existsSync("/proc")) return []
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === parent
    } catch { return false }
  })
}

function stopKeeps() {
  for (const pid of keeps) {
    const all = [-pid, ...childPids(pid), pid]
    for (const target of all) try { process.kill(target, "SIGKILL") } catch {}
  }
  keeps.clear()
}

/** Runs the real install line, as the owner would paste it on the machine. */
async function install() {
  const p = Bun.spawn(["bash", "-c", agents.code(SERVER).line], {
    env: {
      PATH: BASE_PATH,
      HOME: agentHome,
      ICHOR_AGENT_NO_SERVICE: "1",
      ICHOR_AGENT_PING_MS: "1000",
      ICHOR_AGENT_RETRY_MS: "150",
      ICHOR_AGENT_RETRY_MAX_MS: "1000",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  })
  const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  keepPid()
  need(exit === 0, `The install line failed (${exit}): ${stdout}${stderr}`)
}

// --- The two parts ---

const failures: string[] = []

async function foreignPid() {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  writeFileSync(keepPidFile, `${sleeper.pid}\n`, { mode: 0o600 })
  await install()
  await until("the agent did not connect within 15 s", () => agents.connected(SERVER), 15_000)
  const first = keepPid()
  need(first && first !== sleeper.pid, `keep.pid still names the foreign program (${first})`)
  need(sleeper.exitCode === null && sleeper.signalCode === null, "the foreign program was stopped")
  await install()
  // A second agent would write its own pid as soon as it starts.
  await Bun.sleep(500)
  need(keepPid() === first, `installing again changed the agent's pid from ${first} to ${keepPid()}`)
  console.log(`Foreign pid in keep.pid: the agent started as ${first}, the other program still runs.`)
}

async function silentLine() {
  await until("the agent is not connected", () => agents.connected(SERVER), 15_000)
  const server = store.get("server", SERVER)
  need(server, "Ichor has no server for the joined agent")
  const counted = join(root, "count")
  const from = performance.now()
  const command = servers.run(server, 'echo x >> "$COUNT"; sleep 2; echo ok', { COUNT: counted })
  await Bun.sleep(300)
  for (const pair of pairs) pair.silent = true
  const ran = await Promise.race([command, Bun.sleep(45_000).then(() => undefined)])
  const ms = Math.round(performance.now() - from)
  need(ran, `no answer after ${ms} ms`)
  console.log(`Silent line: the 2 s command was answered after ${ms} ms.`)
  need(ran.ok && ran.out.trim() === "ok", `the command failed: ${JSON.stringify(ran)}`)
  need(ms < 15_000, `the answer took ${ms} ms, not under 15000 ms`)
  const lines = readFileSync(counted, "utf8").trim().split("\n").length
  need(lines === 1, `the command ran ${lines} times`)
}

try {
  try {
    await foreignPid()
  } catch (e) {
    failures.push(`The agent runs or not: ${e instanceof Error ? e.message : String(e)}`)
    // So that the second part has an agent.
    stopKeeps()
    rmSync(keepPidFile, { force: true })
    await install()
  }
  try {
    await silentLine()
  } catch (e) {
    failures.push(`Silent line: ${e instanceof Error ? e.message : String(e)}`)
  }
} catch (e) {
  failures.push(e instanceof Error ? e.message : String(e))
} finally {
  keepPid()
  stopKeeps()
  sleeper.kill("SIGKILL")
  agents.stop()
  for (const socket of sockets) socket.destroy()
  proxy.close()
}

for (const failure of failures) console.error(`FAILED. ${failure}`)
if (failures.length && existsSync(join(agentDir, "agent.log"))) {
  console.error(readFileSync(join(agentDir, "agent.log"), "utf8").slice(-2_000))
}
if (!failures.length) console.log("A silent line ends at once, and the agent really starts.")
process.exit(failures.length ? 1 : 0)
