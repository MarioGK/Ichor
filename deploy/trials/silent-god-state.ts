import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { tick } from "../../src/quests.ts"
import { stuck } from "../../src/engine/say.ts"
import { all, get, save } from "../../src/store.ts"
import { stuckHelp } from "../../src/stuck.ts"
import type { ScenarioContext, Trial } from "../trial-kit.ts"
import { need, root } from "../trial-root.ts"

function setup(c: ScenarioContext) {
  const source = c.project({ name: "Workshop" })
  const requester = c.project({ name: "Harbor" })
  c.project({ name: "Elsewhere" })
  return c.post(source, { title: "Repair the gate", goal: "The gate closes.", by: requester.id })
}

function verify(id: string, state: "stopped" | "stuck", count: number) {
  const q = get("quest", id)
  need(q?.state === state, `Expected ${state}, got ${q?.state}`)
  const messages = all("message")
  const remote = messages.filter(m => m.project === q.by)
  need(remote.length === count, `Expected ${count} reports, got ${JSON.stringify(remote)}`)
  for (const m of remote) {
    need(["Workshop", String(q.n), q.title, state].every(s => m.text.includes(s)), m.text)
    need(!m.asks && !/[\r\n]|private detail/.test(m.text), `Unsafe report: ${m.text}`)
  }
  const local = messages.filter(m => m.project === q.project)
  need(local.length === (state === "stuck" ? count : 0), `Unexpected local messages: ${JSON.stringify(local)}`)
  need(local.every(m => m.id.startsWith("stuck-") && m.quest === id), "Extra local alert")
  need(messages.length === local.length + remote.length, "An unrelated workspace heard the report")
}

function child(code: string) {
  const path = join(root, "restart-god-state.ts")
  writeFileSync(path, code)
  const result = Bun.spawnSync([process.execPath, path], { env: { ...process.env } })
  need(result.exitCode === 0, result.stderr.toString() || result.stdout.toString())
}

export function restarted(id: string, state: "stopped" | "stuck", count: number) {
  stuckHelp.on = false
  tick()
  tick()
  verify(id, state, count)
}

function restart(id: string, state: "stopped" | "stuck", count: number) {
  child(`import { restarted } from ${JSON.stringify(import.meta.path)}
restarted(${JSON.stringify(id)}, "${state}", ${count})
process.exit(0)`)
}

export default async ({ scenario }: Trial) => {
  await scenario("silent god state: stuck again after recovery, once each across restarts", async c => {
    const q = setup(c)
    for (const count of [1, 2]) {
      if (count === 2) c.act(q, "again")
      stuck(get("quest", q.id)!, "private detail", "error")
      verify(q.id, "stuck", count)
      save("quest", { ...get("quest", q.id)!, why: "changed private detail", events: [] })
      tick()
      tick()
      verify(q.id, "stuck", count)
      restart(q.id, "stuck", count)
    }
  })

  await scenario("silent god state: stop, retry and stop again survive repeated saves and restarts", async c => {
    const q = setup(c)
    for (const count of [1, 2]) {
      if (count === 2) c.act(q, "again")
      c.act(q, "stop")
      verify(q.id, "stopped", count)
      save("quest", { ...get("quest", q.id)!, why: "private detail" })
      restart(q.id, "stopped", count)
    }
  })

  await scenario("silent god state: restart catches a direct stop saved before the observer ran", async c => {
    const q = setup(c)
    // A store-only process exits in the gap between persisting the quest and writing the chat.
    child(`import { get, save } from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
const q = get("quest", ${JSON.stringify(q.id)})
save("quest", { ...q, state: "stopped", ended: Date.now() })`)
    restart(q.id, "stopped", 1)
    restart(q.id, "stopped", 1)
  })

  await scenario("silent god state: a historical stop stays quiet on upgrade", async c => {
    const q = setup(c)
    // A pre-upgrade document has no episode id, even after cleanup saves it again.
    const old = c.store.saveQuiet("quest", { ...q, state: "stopped", ended: Date.now() })
    save("quest", { ...old, cleaned: true })
    restart(q.id, "stopped", 0)
  })
}
