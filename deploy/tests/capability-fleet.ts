import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { Context } from "../../src/capabilities/types.ts"
import { defaults, hourly } from "../../src/rent-sizes.ts"
import { ORDERS } from "../../src/rights.ts"
import type { Project, Server, Settings } from "../../src/types.ts"

// The original checkout has fleet orders but no classifications. Audit those orders first.
const { entries, exclusions } = existsSync(new URL("../../src/capabilities/fleet.ts", import.meta.url))
  ? await import("../../src/capabilities/fleet.ts")
  : { entries: [], exclusions: [] }
const sources = [...entries.flatMap(e => e.sources), ...exclusions.map(e => e.source)]
for (const name of Object.keys(ORDERS).filter(n => /^(server|agent|rent)(\.|$)/.test(n)))
  assert.equal(sources.filter(s => s.kind === "order" && s.name === name && !s.field).length, 1, `Expected exactly one classification for fleet order ${name}`)
const { settings } = await import("../../src/capabilities/settings.generated.ts")
for (const m of settings.filter(s => s.item && ["servers", "rent"].includes(s.tab)))
  assert.equal(sources.filter(s => s.kind === "setting" && s.place === m.place && s.tab === m.tab && s.item === m.item).length, 1, m.name)
for (const field of ["rule", "servers"])
  assert.equal(sources.filter(s => s.kind === "order" && s.name === "project" && s.field === field).length, 1)
for (const action of ["command", "health", "logs", "models"])
  assert.ok(exclusions.some(e => e.source.kind === "control" && e.source.id === "rent.console." + action))
assert.ok(entries.every(e => !e.policyEligible && !("execute" in e.adapter)))

const now = 1_800_000_000_000, secret = "private-canary-99"
const project = { id: "one", rule: "any", servers: ["alpha"] } as Project
const load = { at: now, online: true, freeGb: 8, totalGb: 16, cores: 4, load1: 1, diskGb: 20, error: secret }
const alpha: Server = { id: "alpha", on: true, ssh: secret, load, agent: { joined: now, connected: true, why: secret } }
const rented: Server = { ...alpha, id: "paid", rented: { project: "one", instance: secret, key: secret, made: now, state: "awake",
  net: { at: now, ip: secret }, size: defaults, why: secret } }
const server: Server[] = [
  alpha, { ...alpha, id: "beta-gods", only: "gods" }, { ...alpha, id: "alias", ssh: "beta.local" },
  { ...alpha, id: "off", load: { ...load, online: false } }, { ...alpha, id: "old", load: { ...load, at: now - 60_000 } },
  { ...alpha, id: "small", load: { ...load, freeGb: 3 } }, { ...alpha, id: "full", load: { ...load, diskGb: 2 } },
  { ...alpha, id: "unseen", load: undefined }, rented,
  { ...rented, id: "sleep", rented: { ...rented.rented!, state: "asleep" } },
  { ...rented, id: "hidden", rented: { ...rented.rented!, project: "two" } },
]
const usage = { at: now, day_usd: 2, month_usd: 5, why: secret }
const main: Settings = { id: "main", rent: { ...defaults, on: true, all_day_usd: 5 }, rent_state: usage,
  rents: { one: { own: { day_usd: 3 }, state: usage, key: { own: true, why: secret } } } }
const c: Context = { now, project, audience: "private", me: { id: "owner", session: secret, owner: true }, snapshot: { server, settings: main } }
const original = structuredClone(c)
const member: Context = { ...c, me: { ...c.me, owner: false } }
function adapter(id: string) {
  const entry = entries.find(e => e.id === id)
  assert.ok(entry, id)
  return entry.adapter
}
const cap = adapter("control.fleet.capacity")
const inspect = (id: string) => cap.inspect(c, id)
for (const [id, state] of Object.entries({ alpha: "available before reservations", "beta-gods": "reserved", alias: "reserved",
  off: "offline", old: "stale or invalid", small: "low memory", full: "low disk", unseen: "unknown",
  paid: "awake, eligibility unverified", sleep: "asleep" })) {
  const rows = inspect(id).effective
  assert.ok(Array.isArray(rows) && rows[0]?.state === state, id)
}
assert.equal(inspect("old").freshness, "stale")
assert.deepEqual(inspect("hidden"), inspect("absent"))
assert.doesNotMatch(JSON.stringify(cap.inspect(member)), /connected|hourlyUsd|hidden/)
const rule = "setting.god.servers.rule", list = "setting.god.servers.servers", day = "setting.god.rent.day_usd"
function preview(id: string, value: unknown, target?: string, context = c) {
  return adapter(id).simulate(context, { id, value, target })
}
assert.ok(preview(rule, "only", "one", member).eligible)
assert.match(JSON.stringify(preview(rule, "only").after), /excluded/)
assert.ok(!preview(rule, "only", "two").eligible)
assert.equal(adapter(rule).inspect(member, "two").current, undefined)
for (const id of ["alias", "beta-gods", "paid", "hidden"]) assert.ok(!preview(list, [id]).eligible)
assert.match(JSON.stringify(preview("setting.ichor.servers.use", false, "alpha").after), /disabled/)
assert.ok(!preview("order.server.quiet", { on: true, days: 366 }, "alpha").eligible)
assert.ok(preview("order.server.quiet", { on: true, days: 7 }, "alpha").eligible)
for (const ctx of [member, { ...c, audience: "shared" as const }, { ...c, project: undefined }]) {
  assert.equal(adapter(day).inspect(ctx).current, undefined)
  assert.ok(!preview(day, 10, undefined, ctx).eligible)
}
assert.equal(adapter(day).inspect(c).current, 3)
const cost = preview(day, 8)
assert.ok(!cost.eligible)
assert.match(cost.conflicts.join(" "), /shared cap/)
assert.match(cost.conflicts.join(" "), /owner approval/)
assert.equal((cost.after.effective as { dayUsd: number }).dayUsd, 5)
assert.equal((cost.after.effective as { hourlyUsd: number }).hourlyUsd, hourly(defaults))
assert.equal(preview(day, null).after.current, null)
assert.match(preview(day, 2).conflicts.join(" "), /cap is reached/)
for (const value of [-1, NaN, Infinity, 1001, secret]) assert.deepEqual(preview(day, value).after, cost.before)
assert.ok(preview("setting.god.rent.size", { cpu: 3, memory_gb: 4 }).conflicts.length)
const stopped = { ...c, snapshot: { server, settings: { ...main, rent: { ...main.rent, on: false } } } }
assert.match(JSON.stringify(preview("setting.god.rent.on", true, "one", stopped).after), /Global renting is off/)
assert.equal(adapter(day).inspect({ ...c, now: now + 60_000 }).freshness, "stale")
assert.equal(adapter(day).inspect({ ...c, snapshot: {} }).freshness, "unknown")
for (const e of entries) {
  const output = JSON.stringify([e.adapter.inspect(c), preview(e.id, secret)])
  assert.ok(!output.includes(secret) && !output.includes("hidden"), e.id)
}
assert.deepEqual(c, original)
console.log("Fleet fixtures verified placement, isolation, stale readings, rental overrides, spending boundaries and secret canaries.")
