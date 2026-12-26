/** A quest that stands still says so once. */
import * as elasticMod from "../../src/elastic.ts"
import * as quests from "../../src/quests.ts"
import * as provingMod from "../../src/proving.ts"
import * as needsMod from "../../src/needs.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const rig = t.rig
  const { scenario } = t
  const { syncServerLoads, defaultModels } = t.rig

  await scenario("silent wait: renting not allowed (money limit and renting off) and owner waits through pickServer", async c => {
    const barred = quests.gitWait("This project allows no server that is on.")
    need(barred.cause === "owner" && barred.owner === true,
      `No allowed server must require the owner, got ${JSON.stringify(barred)}`)
    const waitsMod = await import("../../src/waits.ts")
    // Large delayMs proves owner-action waits are told AT ONCE, not after 10 minutes.
    waitsMod.waitTiming.delayMs = 60_000

    const openNeedsNow = () => needsMod.openNeeds({
      quests: c.store.all("quest"),
      tasks: c.store.all("task"),
      messages: c.store.all("message"),
      projects: c.store.all("project"),
      users: c.store.all("user"),
      settings: c.store.get("settings", "main"),
    })

    // Part A: renting monthly limit reached while a quest needs a server -> immediate asks:true message + 1 money need.
    {
      const p1 = c.project({ push: "alone" })
      rig.fullServers = true
      syncServerLoads()
      c.store.save("settings", {
        id: "main",
        rent: { ...elasticMod.defaults, on: true },
        rent_state: { at: Date.now(), day_usd: 1, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true, since: Date.now() },
      })
      const q1 = c.post(p1, { title: "Rent limit quest", goal: "g" })
      const msg = await c.waitUntil("immediate rent limit message", () =>
        c.store.all("message").find(m => m.project === p1.id && m.id.startsWith("wait-")), 15_000)
      need(msg.asks === true, "Monthly rent limit wait must have asks:true.")
      need(msg.text.toLowerCase().includes("monthly limit") && !/t3 code|\bthread\b/i.test(msg.text),
        `Unexpected rent limit text: ${msg.text}`)
      const moneyNeeds = openNeedsNow().filter(n => n.kind === "money")
      need(moneyNeeds.length === 1, `Expected 1 money need, got ${moneyNeeds.length}`)
      c.store.save("quest", { ...c.store.get("quest", q1.id)!, state: "stopped", ended: Date.now(), closed: true, cleaned: true })
    }

    // Part B: renting turned off while a quest needs an asleep rented server -> immediate asks:true + needsYou=true + 1 owner need.
    {
      const p2 = c.project({ push: "alone" })
      c.store.save("server", {
        id: "a37-trial-sleep", ssh: null, on: false,
        rented: { instance: "i-trial-sleep", state: "asleep", made: Date.now() - 60_000, idle_since: Date.now() - 30_000 },
      })
      c.store.save("settings", { id: "main", rent: { ...elasticMod.defaults, on: false } })
      const q2 = c.store.save("quest", {
        id: c.store.newId(), n: 20, project: p2.id, title: "Asleep rented quest", goal: "g",
        state: "working", round: 1, at: Date.now() - 5_000, events: [{ at: Date.now() - 5_000, what: "posted" }],
      })
      const t2 = c.store.save("task", {
        id: `${q2.id}-1`, quest: q2.id, n: 1, title: "Build", brief: "b", role: "builder", after: [], state: "running", tries: 1,
        run: { server: "a37-trial-sleep", thread: "thr-a37-sleep", link: "t3://a37", model: defaultModels.party, started: Date.now() - 4_000 },
      })
      quests.tick()
      const msg = c.store.all("message").find(m => m.quest === q2.id && m.id.startsWith("wait-"))
      need(!!msg && msg.asks === true, `Expected immediate asks:true message for renting off, got ${JSON.stringify(msg)}`)
      need(msg.text.toLowerCase().includes("renting") && !/t3 code|\bthread\b/i.test(msg.text), `Unexpected rent-off text: ${msg.text}`)
      need(needsMod.needsYou(c.store.get("quest", q2.id)!), "Renting off while quest needs asleep rented server must have needsYou=true.")
      need(openNeedsNow().filter(n => n.quest === q2.id).length === 1, "Expected exactly 1 owner need for rent-off quest.")

      c.store.save("settings", { id: "main", rent: { ...elasticMod.defaults, on: true } })
      quests.tick()
      need(!needsMod.needsYou(c.store.get("quest", q2.id)!), "Turning renting back on must clear needsYou.")
      c.store.remove("task", t2.id)
      c.store.remove("quest", q2.id)
      c.store.remove("server", "a37-trial-sleep")
    }

    // Part C: "no server is allowed" and "disk is full" reach the owner immediately through git, place, AND pickServer.
    {
      rig.fullServers = false
      syncServerLoads()
      const pNoSrv = c.project({ push: "alone", rule: "only", servers: [] })
      const commitNoSrv = c.mainCommit(pNoSrv)
      const proveNoSrv = await provingMod.prove(pNoSrv, { commit: commitNoSrv, wants: [{ run: "true" }] })
      need("wait" in proveNoSrv && proveNoSrv.cause === "owner" && proveNoSrv.owner === true,
        `pickServer no allowed server must return owner:true: ${JSON.stringify(proveNoSrv)}`)
      const qNoSrv = c.post(pNoSrv, { title: "No server allowed", goal: "g" })
      const msgNoSrv = await c.waitUntil("immediate no-server-allowed message", () =>
        c.store.all("message").find(m => m.project === pNoSrv.id && m.id.startsWith("wait-")), 15_000)
      need(msgNoSrv.asks === true && needsMod.needsYou(c.store.get("quest", qNoSrv.id)!),
        "No server allowed must post asks:true at once and set needsYou=true.")
      c.store.save("quest", { ...c.store.get("quest", qNoSrv.id)!, state: "stopped", ended: Date.now(), closed: true, cleaned: true })

      const pDisk = c.project({ push: "alone" })
      const commitDisk = c.mainCommit(pDisk)
      rig.customLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 1 })
      syncServerLoads()
      const proveDisk = await provingMod.prove(pDisk, { commit: commitDisk, wants: [{ run: "true" }] })
      need("wait" in proveDisk && proveDisk.cause === "owner" && proveDisk.owner === true,
        `pickServer full disk must return owner:true: ${JSON.stringify(proveDisk)}`)
      const qDisk = c.post(pDisk, { title: "Disk full", goal: "g" })
      const msgDisk = await c.waitUntil("immediate disk-full message", () =>
        c.store.all("message").find(m => m.project === pDisk.id && m.id.startsWith("wait-")), 15_000)
      need(msgDisk.asks === true && needsMod.needsYou(c.store.get("quest", qDisk.id)!),
        "Disk full must post asks:true at once and set needsYou=true.")
      c.store.save("quest", { ...c.store.get("quest", qDisk.id)!, state: "stopped", ended: Date.now(), closed: true, cleaned: true })
    }
  })
}
