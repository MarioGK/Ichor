/** Call before importing any server module. No service, home directory or real session is reused. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../src/types.ts"

export async function capabilityFixture() {
  const home = mkdtempSync(join(tmpdir(), "ichor-capabilities-"))
  const close = () => rmSync(home, { recursive: true, force: true })
  process.once("exit", close)
  Object.assign(process.env, { ICHOR_HOME: home, ICHOR_OWNER: "root@example.invalid", TS_KEY: "", TS_KEY_FILE: "", SPEECH: "", SPEECH_FILE: "" })
  const store = await import("../src/store.ts")
  if (store.db || store.home !== home) throw Error("Start the fixture in a fresh process.")
  const { privateTable } = await import("../src/private-store.ts")
  const { live, sha } = await import("../src/auth.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const now = Date.now()
  function account(id: string) {
    const email = id + "@example.invalid", hash = sha(id + home)
    store.save("user", { id, name: id, email, role: id === "root" ? "owner" : "guest", at: now })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: now + 600_000 })
    return live(hash)!
  }
  const owner = account("root"), member = account("member"), manager = account("manager"), guest = account("guest")
  const canary = "sk_live_1234567890abcdef"
  const project: Project = {
    id: "harbor", name: "Harbor", branch: "main", url: "https://example.invalid/" + canary,
    rule: "any", servers: [], push: "ask", fallback: "auto", members: [member.id, manager.id],
    routing: canary, memory: [{ id: "memo", at: now, text: canary }],
    models: { god: "codex/gpt-5", leader: "codex/gpt-5", party: "codex/gpt-5", judge: "codex/gpt-5", helper: "codex/gpt-5" },
  }
  store.save("project", project)
  store.savePeople(project.id, project.members!, [], [manager.id], 0)
  store.save("project", { ...project, id: "dock", name: "Dock", members: [manager.id] })
  store.save("project", { ...project, id: "foreign", name: "Quarry", members: [], fallback: "ask" })
  const quest: Quest = { id: "h1", project: project.id, n: 1, title: "Pier", goal: canary, state: "asking", round: 1, at: now, by: member.id }
  store.save("quest", quest)
  store.save("quest", { ...quest, id: "q1", project: "foreign", title: "Quarry" })
  store.save("server", { id: "worker", ssh: "deploy@10.0.0.1", on: true,
    load: { at: now - 1000, online: false, cores: 8, load1: 0, freeGb: 8, totalGb: 16, error: canary } })
  store.save("server", { id: "hidden-worker", ssh: null, on: true,
    rented: { project: "foreign", instance: canary, made: now, state: "awake" } })
  const access = await import("../src/capabilities/access.ts")
  const read = await import("../src/capabilities/read.ts")
  return { store, sessions, owner, member, manager, guest, project: store.get("project", project.id)!, quest, canary, close, ...access, ...read }
}
