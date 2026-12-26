/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Project } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { ichorHome, god, t3, readFakeThread, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("fresh start f: survives restart, server switch and model switch, and finishes leaving threads", async c => {
  t3.stopTiming.pollMs = 40
  const p = c.project({ rule: "only", servers: ["alpha"], push: "alone" })
  c.agent(byRole({
    god: t => {
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({ reply: `Reply from ${t.model}`, notes: tags.map(id => ({ id, became: "answer" })) })
    },
  }))

  const m1 = god.wish(p, { text: "PRE_RESTART_SECRET" })
  await c.waitUntil("first turn done", () => c.store.get("message", m1.id)?.note === "done" && c.store.get("project", p.id)?.god?.ended)
  const oldRun = c.store.get("project", p.id)!.god!

  // Start fresh WITHOUT ticking yet so oldRun stays persisted in leaving (as across a crash/restart).
  const line = god.startFresh({ project: p.id, after: "" })!
  need(c.store.get("project", p.id)?.leaving?.some(r => r.thread === oldRun.thread), "leaving must persist old thread.")

  // Verify both fresh and leaving are persisted in SQLite on disk.
  const { Database } = await import("bun:sqlite")
  const db = new Database(`${ichorHome}/ichor.db`, { readonly: true })
  const row = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'project' AND id = ?").get(p.id)!
  db.close()
  const onDisk = JSON.parse(row.json) as Project
  need(onDisk.fresh?.some(f => f.id === line.id) && onDisk.leaving?.some(r => r.thread === oldRun.thread),
    "Project.fresh and Project.leaving must be stored on disk.")

  // Switch to another server ("beta") and another model, then send a new message.
  const switched = c.store.save("project", {
    ...c.store.get("project", p.id)!,
    rule: "only",
    servers: ["beta"],
    models: { ...p.models, god: "claudeAgent/claude-sonnet-4-5:medium" },
  })
  const m2 = god.wish(switched, { text: "AFTER_SERVER_MODEL_SWITCH" })
  await c.waitUntil("switched turn answered and leaving settled", () =>
    c.store.get("message", m2.id)?.note === "done"
    && readFakeThread(oldRun.thread)?.settled === true
    && !c.store.get("project", p.id)?.leaving?.length)

  const switchedTurn = c.turns.at(-1)!
  need(switchedTurn.model === "claudeAgent/claude-sonnet-4-5:medium", `Expected new model, got ${switchedTurn.model}`)
  need(c.store.get("project", p.id)?.god?.server === "beta", `Expected new server beta, got ${c.store.get("project", p.id)?.god?.server}`)
  need(!switchedTurn.message.includes("PRE_RESTART_SECRET"),
    `After server/model switch, first turn leaked pre-line history:\n${switchedTurn.message}`)
})
