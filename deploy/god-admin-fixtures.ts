import assert from "node:assert/strict"
import { capabilityFixture } from "./capability-fixture.ts"
import { isolatedPush } from "./admin-device-cases.ts"
import type { JourneyCase } from "./god-admin-cases.ts"
import type { Quest, Tier } from "../src/types.ts"
import { readDevice, readEffects, type PushPrefs } from "../src/device-preferences.ts"

const astra = "codex/gpt-6.3-astra", opus = "claudeAgent/claude-opus-5-6"
const states: Record<string, Partial<Quest>> = {
  "move.pause": { state: "asking" },
  "move.resume": { state: "paused", before: "asking" },
  "move.again": { state: "stopped" },
  "move.first": { state: "posted" },
  "move.anyway": { state: "posted" },
  "move.model": { state: "working", wants: { tier: "party", model: "waiting", models: [] } },
  "move.later": { state: "delivered", findings: [{ n: 1, open: true, rounds: [1], weight: "later", text: "Check labels" }] },
}

export async function journeyFixture(row: JourneyCase) {
  for (const key of Object.keys(process.env))
    if (/(?:^|_)(?:KEY|TOKEN|BEARER|SECRET|PASSWORD|OAUTH|CREDENTIALS)(?:_|$)/i.test(key)) delete process.env[key]
  process.env.ICHOR_EMPTY = "1"
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async () => { throw Error("External request") } })
  const storage = new Map([
    ["effects", JSON.stringify({ strength: "strong", anyway: false, sound: true, volume: 63, offered: true })],
    ["device", JSON.stringify({ read: "large", enter: "send" })], ["ichor.voice.speed", "1"],
  ])
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  } })
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: true }) })
  const f = await capabilityFixture()
  const { store: { get, save, all, home }, owner, member } = f
  const { defaults } = await import("../src/rent-sizes.ts")
  const { loadModelCache } = await import("../src/catalog.ts")
  const { privateTable } = await import("../src/private-store.ts")
  const { setSchedule } = await import("../src/schedules.ts")
  const at = Date.now(), project = "private"
  const load = { online: true, at, cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 }
  const { id, changes } = row
  if (id === "setting.ichor.voice.words") process.env.SPEECH = JSON.stringify({ url: "http://127.0.0.1:1" })
  for (const id of ["beta-gods", "delta", "worker"])
    save("server", { id, only: id === "beta-gods" ? "gods" : undefined, on: true, ssh: null, load,
      ...(id === "worker" && { quietThreads: { on: false, days: 7 } }) })
  // Only must retain a listed worker. Losing the model routes would introduce
  // additional dispatch effects that the single-setting preview must refuse.
  const listed = ["beta-gods", id === "setting.god.servers.rule" ? "worker" : "delta"]
  await Bun.write(home + "/models.json", JSON.stringify({ v: 1, servers: listed.map(id => ({
    id, at, goodAt: at, ok: true, more: 0,
    providers: [astra, opus].map(key => {
      const driver = key.split("/")[0]!
      return { id: driver, driver, canRun: true, more: 0, models: [{
        key, id: key.slice(driver.length + 1), name: key, maker: driver, levels: [], favorite: false,
      }] }
    }),
  })) }))
  loadModelCache()
  const memberOnly = id === "setting.ichor.notifications.called"
  const actor = memberOnly ? member : owner
  save("settings", { id: "main", rent: { ...defaults, on: false }, stars: [astra] })
  save("project", { id: project, name: "Private", branch: "main", url: "https://example.invalid/private.git",
    members: memberOnly ? [member.id] : [], peopleRev: 0, push: "ask", care: true, fallback: "auto",
    rule: "any", servers: id === "setting.god.servers.rule" ? ["worker"] : [],
    models: { god: astra, leader: astra, helper: astra,
      party: row.setup === "party-from-opus" ? opus : astra, judge: row.setup === "angel-from-opus" ? opus : astra },
    allowed: { god: [], party: [], leader: [], judge: [], helper: [] }, voiceDelivery: { [opus]: "audio" } })
  privateTable("gods_home_ready").set("beta-gods " + project, { at })
  const quest = "local"
  save("quest", { ...f.quest, id: quest, project, by: owner.id, goal: "Isolated", state: "working",
    ...states[row.setup] })
  save("habit", { id: "weekly", project, text: "Review", by: owner.id,
    on: false, when: { days: [1], at: "09:00" }, tz: "UTC", at })
  setSchedule({ id: "memory", on: false, tz: "UTC" })
  // Load listeners before installing the minimal Push API window.
  await import("../src/web/outbox.ts")
  await import("../src/web/admin-device.ts")
  const writes: Partial<PushPrefs>[] = []
  const push = changes.some(x => x.id.startsWith("setting.ichor.notifications."))
    ? await isolatedPush(f, actor, true, patch => writes.push(patch)) : undefined
  const p = () => get("project", project)!
  const q = () => get("quest", quest)!
  const device = () => ({ ...readDevice(storage.get("device")), ...readEffects(storage.get("effects") ?? null),
    speed: Number(storage.get("ichor.voice.speed")), ...push?.saved() })
  const fields = changes.map(x => x.id.split(".").at(-1)!)
  const server = "worker"
  const tier = fields[0] as Tier
  function read() {
    if (row.origin === "device") {
      const saved = device()
      const values = fields.map(field => [field, saved[field as keyof typeof saved]])
      return values.length === 1 ? values[0]![1] : Object.fromEntries(values)
    }
    if (id.includes(".allowed.")) return p().allowed?.[tier]
    if (id.startsWith("order.quest.model.")) return q().own?.[tier]
    switch (id) {
      case "move.first": return !!q().first
      case "move.anyway": return q().anyway
      case "move.model": return q().instead?.party
      case "move.later": {
        const follow = all("quest").filter(o => o.project === project && o.id !== quest)
        return { linked: follow.length === 1 && follow[0]!.n === q().laterQuest && q().findings?.[0]?.quest === q().laterQuest }
      }
      case "move.again": return { admitted: ["posted", "planning"].includes(q().state) && !q().outcomeId }
      case "move.pause": case "move.resume": return q().state
      case "setting.god.models.fallback": return p().fallback
      case "setting.god.models.sets": return p().models
      case "setting.god.models.voiceDelivery": {
        const v = changes[0]!.value
        assert.ok(v && typeof v === "object" && "model" in v && typeof v.model === "string")
        return p().voiceDelivery?.[v.model]
      }
      case "setting.god.general.name": return p().name
      case "setting.god.general.url": return p().url
      case "setting.god.general.repos": return p().repos ?? []
      case "setting.god.general.branch": return p().branch
      case "setting.god.live.site": return p().live
      case "order.model.star": return get("settings", "main")!.stars
      case "setting.ichor.voice.words": return get("settings", "main")!.words ?? []
      case "setting.god.servers.rule": return p().rule
      case "setting.god.servers.servers": return p().servers
      case "setting.ichor.servers.use": return get("server", server)!.on
      case "order.server.quiet": return get("server", server)!.quietThreads
      case "order.inbox.priority": return get("user", owner.id)!.inboxPriority?.[project] ?? 0
      case "setting.god.routines.night": return p().care
      case "order.habit": case "order.schedule": {
        const v = changes[0]!.value
        assert.ok(v && typeof v === "object")
        const doc = id === "order.habit" ? get("habit", "weekly")! : get("schedule", "memory")!
        return Object.fromEntries((["on", "when", "tz", "model"] as const)
          .filter(k => Object.hasOwn(v, k)).map(k => [k, doc[k]]))
      }
      default:
        assert.ok(id.startsWith("setting.god.models."))
        return p().models[tier]
    }
  }
  function unrelated() {
    const { name, branch, url, repos, live, rule, servers, models, allowed, voiceDelivery, care, fallback, push: release, members } = p()
    const business = { name, branch, url, repos: repos ?? [], live, rule, servers, models, allowed, voiceDelivery, care, fallback, release, members }
    const siblings = (values: object) => Object.fromEntries(Object.entries(values).filter(([key]) => key !== tier))
    const omit = id === "setting.god.models.sets" ? ["models", "allowed"] :
      id.includes(".allowed.") ? ["allowed"] : id.startsWith("setting.god.models.") && tier in models ? ["models"] :
      id.startsWith("setting.god.") ? [({ night: "care", site: "live" } as Record<string, string>)[tier] ?? tier] : []
    return structuredClone({
      business: Object.fromEntries(Object.entries(business).filter(([key]) => !omit.includes(key))),
      otherModels: omit.includes("models") && id !== "setting.god.models.sets" ? siblings(models) : undefined,
      otherAllowed: id.includes(".allowed.") ? siblings(allowed ?? {}) : undefined,
      localQuest: id.startsWith("move.") || id.startsWith("order.quest.model.") ? undefined : q(),
      priority: id === "order.inbox.priority" ? undefined : get("user", owner.id)?.inboxPriority,
      devices: Object.fromEntries(Object.entries(device()).filter(([key]) => row.origin !== "device" || !fields.includes(key))),
      projects: all("project").filter(x => x.id !== project), quests: all("quest").filter(x => x.project !== project),
      servers: all("server").filter(s => !["setting.ichor.servers.use", "order.server.quiet"].includes(id) || s.id !== server),
      habits: id === "order.habit" ? undefined : all("habit"), schedules: id === "order.schedule" ? undefined : all("schedule"),
      settings: id === "order.model.star" ? undefined : id === "setting.ichor.voice.words"
        ? all("settings").map(({ words, ...rest }) => rest) : all("settings"),
    })
  }
  return { ...f, project, actor, memberOnly, quest, server, p, q, push, writes, read, unrelated }
}
