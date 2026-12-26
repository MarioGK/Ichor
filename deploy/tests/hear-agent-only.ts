/** Hearing skips servers that are reached only by their Ichor agent, while still trying servers with an agent and an ssh address. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Bun gives a child the environment that this process began with. So the test runs in a second process whose
// environment holds only made-up places and a fake `ssh` first on PATH.
const tmp = process.env.HEAR_AGENT_ONLY_TMP
if (!tmp) {
  const dir = mkdtempSync("/tmp/ichor-hear-agent-only-")
  const bin = join(dir, "bin")
  const calls = join(dir, "ssh-calls")
  mkdirSync(join(dir, "home"))
  mkdirSync(bin)
  writeFileSync(join(bin, "ssh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${calls}"\nexit 255\n`)
  chmodSync(join(bin, "ssh"), 0o755)
  const p = Bun.spawn([process.execPath, import.meta.path], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: join(dir, "home"),
      ICHOR_HOME: join(dir, "ichor"),
      T3CODE_HOME: join(dir, "t3"),
      ICHOR_TEST: "1",
      HEAR_AGENT_ONLY_TMP: dir,
    },
    stdout: "inherit",
    stderr: "inherit",
  })
  const late = setTimeout(() => p.kill("SIGKILL"), 30_000)
  let code = 1
  try { code = await p.exited } finally {
    clearTimeout(late)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(code)
}

const calls = join(tmp, "ssh-calls")
const readCalls = () => existsSync(calls) ? readFileSync(calls, "utf8") : ""

const { save, get } = await import("../../src/store.ts")
const { hearing } = await import("../../src/hear.ts")

let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => {
  console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`)
  if (!yes) bad++
}
const until = async (f: () => unknown, ms = 10_000) => {
  const at = performance.now()
  while (!f()) {
    if (performance.now() - at > ms) return -1
    await Bun.sleep(20)
  }
  return performance.now() - at
}

try {
  save("server", { id: "far", ssh: "far.invalid", on: true, agent: { joined: 1, only: true } })
  save("server", { id: "near", ssh: "near.example", on: true, agent: { joined: 1 } })
  void hearing()

  ok("ssh is called for the server with an ssh address", await until(() => readCalls().includes("near.example"), 10_000) >= 0)
  await Bun.sleep(2_000)

  const log = readCalls()
  ok("ssh is never called for the agent-only server", !log.includes("far.invalid"), log.includes("far.invalid") ? "far.invalid was passed to ssh" : "")
  ok("the agent-only server has no quiet warning", get("server", "far")?.quiet === undefined, get("server", "far")?.quiet ?? "")
  ok("the ssh server gets a quiet warning", !!get("server", "near")?.quiet, get("server", "near")?.quiet ?? "undefined")
} catch (e) {
  console.error(e)
  bad++
}
console.log(bad ? `FAIL: ${bad} wrong` : "Agent-only servers are not heard over ssh.")
process.exit(bad ? 1 : 0)
