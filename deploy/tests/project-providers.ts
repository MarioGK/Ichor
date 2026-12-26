import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-project-providers-"))
const clock = Date.now
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { canRun } = await import("../../src/catalog.ts")
  const model = "antigravity/gemini-4-neon:medium"
  const direct = "opencode/cliproxy/gemini-4-neon-medium"
  const astra = "codex/gpt-6.3-astra:medium"
  const p: Project = {
    id: "one", name: "Same title", url: "", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: astra, leader: astra, party: astra, helper: astra, judge: astra },
  }
  const other = { ...p, id: "one-more" }
  const a = save("server", {
    id: "a", ssh: null, on: true,
    rented: { instance: "a1", state: "awake", made: clock(), answers: { "antigravity/gemini-4-neon": clock() } },
  })
  const b = save("server", { id: "b", ssh: null, on: true, proxied: true })
  const data = (s: Server) => join(home, s.id, "t3", "userdata")
  const settings = (s: Server, value: unknown) => writeFileSync(join(data(s), "settings.json"), JSON.stringify(value))
  const config = (enabled: boolean) => ({
    providerInstances: {
      opencode: { driver: "opencode", enabled: true, environment: { PRIVATE: "fixture-only" } },
      antigravity: { driver: "antigravity", enabled: true },
      codex: { driver: "codex", enabled: false },
    },
    projectSettingsOverrides: {
      exact: { providerInstances: { opencode: { enabled }, codex: { enabled: true } } },
    },
  })
  for (const s of [a, b]) {
    mkdirSync(data(s), { recursive: true })
    const db = new Database(join(data(s), "statev2.sqlite"), { create: true })
    db.run("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT)")
    const add = db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?)")
    const root = join(home, s.id, "ichor", "projects")
    add.run("similar", join(root, other.id), null)
    add.run("deleted", join(root, p.id), "yesterday")
    add.run("exact", join(root, p.id), null)
    db.close()
    settings(s, config(s === b))
  }

  let calls = 0, leaked = false
  const hostHome = process.env.HOME
  const miseEnv = hostHome ? {
    MISE_DATA_DIR: process.env.MISE_DATA_DIR ?? join(hostHome, ".local/share/mise"),
    MISE_CONFIG_DIR: process.env.MISE_CONFIG_DIR ?? join(hostHome, ".config/mise"),
  } : {}
  byAgent.run = async (s, script, env) => {
    calls++
    const result = Bun.spawnSync(["bash", "-c", script], {
      env: { PATH: process.env.PATH, ...miseEnv, HOME: join(home, s.id), T3CODE_HOME: join(home, s.id, "t3"), ...env },
    })
    const out = result.stdout.toString(), err = result.stderr.toString()
    leaked ||= (out + err).includes("fixture-only")
    return { ok: result.exitCode === 0, out, err }
  }

  // The old selection path stops at canRun. Keep that path executable on the base revision.
  const permissions = existsSync(join(import.meta.dir, "../../src/project-providers.ts"))
    ? await import("../../src/project-providers.ts") : undefined
  assert.equal(canRun(a, model), true, "The rented model answered its probe")
  const eligible = canRun(a, model) && (!permissions || await permissions.projectProvider(a, p, model) !== "disabled")
  assert.equal(eligible, false, "A successful proxy probe cannot override this project's disabled instance")
  assert.ok(permissions)
  const { projectProvider, refuseProvider } = permissions
  assert.equal(await projectProvider(a, other, model), "enabled")
  assert.equal(await projectProvider(b, p, model), "enabled")
  assert.equal(await projectProvider(a, p, astra), "enabled")
  assert.equal(await projectProvider(a, other, astra), "disabled")
  assert.equal(await projectProvider(a, { ...p, id: "missing" }, model), "unknown")
  settings(b, config(false))
  assert.equal(await projectProvider(b, p, model), "disabled", "Proxied machines also translate the instance")
  assert.equal(await projectProvider({ ...b, proxied: undefined }, p, model), "enabled")

  settings(a, config(true))
  const before = calls
  assert.deepEqual(await Promise.all([projectProvider(a, p, model), projectProvider(a, p, direct)]), ["enabled", "enabled"])
  assert.equal(calls - before, 1, "Concurrent reads share the effective instance")
  settings(a, config(false))
  assert.equal(await projectProvider(a, p, model), "disabled", "A previous permission cannot mask an edit")
  settings(a, config(true))
  let now = clock()
  Date.now = () => now
  const stale = projectProvider(a, p, model)
  now += 60_000
  assert.equal(await stale, "unknown")
  const pending = projectProvider(a, p, model)
  refuseProvider(a, p, direct)
  assert.equal(await pending, "unknown")
  assert.equal(await projectProvider(a, p, model), "disabled")
  assert.equal(await projectProvider(a, other, model), "enabled")
  assert.equal(await projectProvider(a, p, astra), "enabled")
  now += 60_000
  assert.equal(await projectProvider(a, p, model), "enabled", "A fresh read permits recovery")
  settings(a, { ...config(true), projectSettingsOverrides: [] })
  assert.equal(await projectProvider(a, p, model), "unknown")
  settings(a, { providerInstances: { opencode: { driver: "opencode", enabled: true, config: { enabled: false } } } })
  assert.equal(await projectProvider(a, p, model), "disabled")
  settings(a, { providerInstances: {} })
  assert.equal(await projectProvider(a, p, model), "disabled")
  rmSync(join(data(a), "settings.json"))
  assert.equal(await projectProvider(a, p, astra), "unknown")
  rmSync(join(data(b), "statev2.sqlite"))
  assert.equal(await projectProvider(b, p, model), "unknown")
  assert.equal(leaked, false, "Provider environment never leaves the server")
  console.log("Project permissions override probes, isolate servers and checkouts, and recover after stale reads and refusals.")
} finally {
  Date.now = clock
  rmSync(home, { recursive: true, force: true })
}
