/** Offline Q201 trials for durable God wait episodes across restarts, reason changes, recovery, and queued lanes. */
import { join } from "node:path"
import { clearGodWait, recordGodWait } from "../../src/god-waits.ts"
import { defaultModels, god, models, needsMod, origWaitTiming, rig, scenario, store, syncServerLoads, waitsMod } from "../trial-kit.ts"
import { need } from "../trial-root.ts"

const owner = () => store.save("user", { id: "owner-u", name: "Owner", email: "o@example.invalid", role: "owner", at: Date.now() })
const guest = () => store.save("user", { id: "guest-u", name: "Guest", email: "g@example.invalid", role: "guest", at: Date.now() })

await scenario("silent god: missing server persists one durable wait notice across restart", async c => {
  const prevDelay = waitsMod.waitTiming.delayMs
  const prevNow = Date.now
  try {
    waitsMod.waitTiming.delayMs = 100
    owner()
    const p = c.project({ name: "Harbour", rule: "only", servers: ["alpha"], models: { ...defaultModels } })
    const n1 = god.wish(p, { text: "Check the pier", by: "owner-u" })
    const n2 = god.wish(p, { text: "Paint the rail", by: "owner-u" })
    rig.customLoad = () => ({ online: false, freeGb: 0, load1: 0, cores: 0, totalGb: 0, at: Date.now() })
    syncServerLoads()
    await god.godStep(store.get("project", p.id)!)
    need(store.all("message").filter(m => m.id.startsWith("waits-")).length === 0, "Temporary outage posted before delay")

    const t0 = prevNow()
    Date.now = () => t0 + 200
    rig.customLoad = () => ({ online: false, freeGb: 0, load1: 0, cores: 0, totalGb: 0, at: t0 + 200 })
    syncServerLoads()
    await god.godStep(store.get("project", p.id)!)
    const notices = store.all("message").filter(m => m.id.startsWith("waits-"))
    need(notices.length === 1, `Expected 1 wait notice, got ${notices.length}`)
    need(!notices[0]!.asks && notices[0]!.text.includes("2 messages"), `Expected plural non-asking notice: ${notices[0]!.text}`)
    need(!notices[0]!.text.includes(n1.text) && !notices[0]!.text.includes(n2.text), "Wait notice leaked note excerpt")

    const child = Bun.spawnSync([process.execPath, "-e", `
      import { all, get } from "./src/store.ts"
      import { recordGodWait } from "./src/god-waits.ts"
      const p = get("project", ${JSON.stringify(p.id)})!
      const n1 = get("message", ${JSON.stringify(n1.id)})!
      const n2 = get("message", ${JSON.stringify(n2.id)})!
      recordGodWait(p.id, [n1, n2], "server:room", "No server answers right now.", false)
      const notices = all("message").filter(m => m.project === p.id && m.id.startsWith("waits-"))
      if (notices.length !== 1) throw Error("Expected 1 notice after restart, got " + notices.length)
      if (notices[0]!.id !== ${JSON.stringify(notices[0]!.id)}) throw Error("Notice ID changed across restart")
      process.exit(0)
    `], { cwd: join(import.meta.dir, "../.."), env: { ...process.env } })
    need(child.exitCode === 0, child.stderr.toString() || child.stdout.toString())
  } finally {
    Date.now = prevNow
    waitsMod.waitTiming.delayMs = prevDelay
    rig.customLoad = undefined
    syncServerLoads()
  }
})

await scenario("silent god: missing model asks immediately and recovery retires the need", async c => {
  owner()
  const p = c.project({ name: "Lighthouse", models: { ...defaultModels, god: "" } })
  const n = god.wish(p, { text: "Fix the lamp", by: "owner-u" })
  await god.godStep(store.get("project", p.id)!)
  const notices = store.all("message").filter(m => m.id.startsWith(`waits-${n.id}-`))
  need(notices.length === 1 && notices[0]!.asks === true && notices[0]!.about === n.id, "Expected immediate owner-only wait")
  const needs = needsMod.openNeeds({ quests: [], messages: store.all("message"), projects: store.all("project"), users: store.all("user") })
  need(needs.length === 1 && needs[0]!.kind === "unread", `Expected 1 unread need, got ${JSON.stringify(needs)}`)

  await god.godStep(store.get("project", p.id)!)
  need(store.all("message").filter(m => m.id.startsWith("waits-")).length === 1, "Repeated poll duplicated owner wait")

  clearGodWait(p.id)
  need(!store.get("message", notices[0]!.id)?.asks, "Recovery did not retire actionable flag")
  need(!!store.get("message", notices[0]!.id)?.text, "Recovery erased historical wait text")
  const afterNeeds = needsMod.openNeeds({ quests: [], messages: store.all("message"), projects: store.all("project"), users: store.all("user") })
  need(afterNeeds.length === 0, `Expected 0 needs after recovery, got ${JSON.stringify(afterNeeds)}`)
})

await scenario("silent god: changed reason A to B to A creates distinct notices and retires prior asks", async c => {
  owner()
  const p = c.project({ name: "Bridge", models: { ...defaultModels, god: "" } })
  const n = god.wish(p, { text: "Check cables", by: "owner-u" })

  recordGodWait(p.id, [n], "model:missing", "Choose a God model.", true)
  const firstId = store.get("project", p.id)!.godWait!.notice!
  need(store.get("message", firstId)?.asks === true, "First owner wait must ask")

  recordGodWait(p.id, [n], "server:missing", "Allow a server.", true)
  const secondId = store.get("project", p.id)!.godWait!.notice!
  need(secondId !== firstId, "Changed reason reused old notice ID")
  need(!store.get("message", firstId)?.asks, "Changed reason did not retire first ask")
  need(store.get("message", secondId)?.asks === true, "Second owner wait must ask")

  recordGodWait(p.id, [n], "model:missing", "Choose a God model.", true)
  const thirdId = store.get("project", p.id)!.godWait!.notice!
  need(thirdId !== firstId && thirdId !== secondId, "Recurrence reused an old notice ID")
  need(!store.get("message", secondId)?.asks, "Recurrence did not retire second ask")
  need(store.get("message", thirdId)?.asks === true, "Third owner wait must ask")
})

await scenario("silent god: brief recovery before delay stays silent and queued notes behind other lanes are covered", async c => {
  const prevDelay = waitsMod.waitTiming.delayMs
  const prevNow = Date.now
  try {
    waitsMod.waitTiming.delayMs = 5_000
    owner()
    guest()
    const p = c.project({ name: "Dock", models: { ...defaultModels } })
    store.savePeople(p.id, ["guest-u"], [])
    const t0 = prevNow()
    Date.now = () => t0

    const gNote = god.wish(p, { text: "Guest question", by: "guest-u" })
    const oNote = god.wish(p, { text: "Owner private plan", by: "owner-u" })
    const hNote = god.wish(p, { text: "Daily check", by: "owner-u", habit: "h1" })
    const exhausted = store.save("message", {
      id: "exh-1", project: p.id, from: "you", by: "owner-u", note: "open", state: "failed", missed: 3, text: "Old failure", at: t0 - 10,
    })

    // Brief outage under delay recovers cleanly with zero notices.
    recordGodWait(p.id, [gNote, oNote, hNote, exhausted], "server:room", "All servers are full.", false)
    Date.now = () => t0 + 2_000
    clearGodWait(p.id)
    need(store.all("message").filter(m => m.id.startsWith("waits-")).length === 0, "Brief recovery posted a notice")

    // Outage longer than delay covers all 3 eligible notes (excludes exhausted), even with guest first.
    models.spent(defaultModels.god)
    Date.now = () => t0 + 3_000
    await god.godStep(store.get("project", p.id)!)
    const gw = store.get("project", p.id)!.godWait!
    need(gw.notes.includes(oNote.id) && gw.notes.includes(gNote.id) && gw.notes.includes(hNote.id), `Missing queued lanes: ${JSON.stringify(gw.notes)}`)
    need(!gw.notes.includes(exhausted.id), "Exhausted note should not be covered")
    Date.now = () => t0 + 9_000
    models.spent(defaultModels.god)
    await god.godStep(store.get("project", p.id)!)
    const notices = store.all("message").filter(m => m.id.startsWith("waits-"))
    need(notices.length === 1 && notices[0]!.text.includes("3 messages"), `Expected 1 notice covering 3 messages, got ${JSON.stringify(notices)}`)
  } finally {
    models.limited.clear()
    Date.now = prevNow
    waitsMod.waitTiming.delayMs = prevDelay
    Object.assign(waitsMod.waitTiming, origWaitTiming)
  }
})
