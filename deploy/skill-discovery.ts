/** Run only against a disposable receiver HOME. No model request, inherited auth or client logs. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

type Skill = { name: string; description?: string; path: string; enabled?: boolean; content?: string }

export async function discover(home: string, name: string, description: string, expected: string) {
  const cwd = join(home, "work")
  const file = join(home, ".agents/skills", name, "SKILL.md")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(home, ".codex"), { recursive: true })
  const env = {
    HOME: home, PATH: process.env.PATH!, CODEX_HOME: join(home, ".codex"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"), XDG_STATE_HOME: join(home, ".local/state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
  }
  function verify(client: string, list: Skill[]) {
    const matches = list.filter(s => s.name === name)
    const entry = matches[0]
    if (!entry) throw new Error(`${client}: skill missing from listing`)
    if (matches.length !== 1) throw new Error(`${client}: ambiguous skill`)
    if (entry.enabled === false) throw new Error(`${client}: disabled skill`)
    if (entry.description !== description) throw new Error(`${client}: stale skill description`)
    if (!entry.path || realpathSync(entry.path) !== realpathSync(file)) throw new Error(`${client}: wrong skill path`)
    if (readFileSync(entry.path, "utf8") !== expected) throw new Error(`${client}: stale skill file`)
    if (client === "OpenCode" && entry.content?.trim() !== expected.slice(expected.indexOf("\n---\n") + 5).trim()) {
      throw new Error("OpenCode: stale listed skill body")
    }
    console.log(client, "discovered", name, description)
  }

  const opencode = Bun.which("opencode")
  if (!opencode) console.log("OpenCode unavailable, discovery unverified")
  else {
    const password = crypto.randomUUID()
    const p = Bun.spawn([opencode, "serve", "--stdio", "--port", "0"], {
      cwd, env: { ...env, OPENCODE_PASSWORD: password }, stdout: "pipe", stderr: "ignore", stdin: "pipe",
    })
    const timeout = setTimeout(() => p.kill("SIGKILL"), 25_000)
    try {
      const reader = p.stdout.getReader()
      let output = ""
      let address = ""
      while (!address) {
        const chunk = await reader.read()
        if (chunk.done) break
        output += Buffer.from(chunk.value).toString()
        address = /"url":"(http:\/\/127\.0\.0\.1:\d+)\/?"/.exec(output)?.[1] ?? ""
      }
      reader.releaseLock()
      if (!address) throw new Error("OpenCode listing service unavailable")
      // The listener can answer before the compatibility plugin registers ~/.agents/skills.
      // Retry absence only. A listed but stale or conflicting revision fails immediately.
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(address + "/api/skill", {
          headers: { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") },
          signal: AbortSignal.timeout(15_000), redirect: "error",
        })
        if (!response.ok) throw new Error(`OpenCode skill listing failed (${response.status})`)
        const result = await response.json() as { data: Skill[] }
        if (result.data.some(skill => skill.name === name) || attempt === 3) {
          verify("OpenCode", result.data)
          break
        }
        await Bun.sleep(1000 * 2 ** attempt)
      }
    } finally {
      clearTimeout(timeout)
      p.kill("SIGKILL")
      await p.exited
    }
  }

  const codex = Bun.which("codex")
  if (!codex) console.log("Codex unavailable, discovery unverified")
  else {
    const p = Bun.spawn([codex, "app-server"], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    const timeout = setTimeout(() => p.kill("SIGKILL"), 20_000)
    const send = (message: object) => {
      p.stdin.write(JSON.stringify(message) + "\n")
      void p.stdin.flush()
    }
    try {
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "ichor", version: "1" } } })
      let pending = ""
      const reader = p.stdout.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        const lines = (pending + decoder.decode(chunk.value, { stream: true })).split("\n")
        pending = lines.pop()!
        for (const line of lines) {
          const reply = JSON.parse(line)
          if (reply.error) throw new Error("Codex skill listing failed")
          if (reply.id === 1) {
            send({ method: "initialized" })
            send({ id: 2, method: "skills/list", params: { cwds: [cwd], forceReload: true } })
          } else if (reply.id === 2) {
            verify("Codex", reply.result.data.find((row: { cwd: string }) => row.cwd === cwd)?.skills ?? [])
            return
          }
        }
      }
      throw new Error("Codex closed before skills/list")
    } finally {
      clearTimeout(timeout)
      p.kill("SIGKILL")
      await p.exited
    }
  }
}

if (import.meta.main) {
  const home = mkdtempSync("/tmp/ichor-discovery-")
  try {
    const name = "ichor-probe"
    const description = "Check " + crypto.randomUUID()
    const body = `---\nname: ${name}\ndescription: ${description}\n---\nRead the fixture.\n`
    mkdirSync(join(home, ".agents/skills", name), { recursive: true })
    writeFileSync(join(home, ".agents/skills", name, "SKILL.md"), body)
    mkdirSync(join(home, ".claude/skills"), { recursive: true })
    symlinkSync("../../.agents/skills/" + name, join(home, ".claude/skills", name))
    await discover(home, name, description, body)
    if (!Bun.which("codex") || !Bun.which("opencode")) process.exitCode = 2
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
