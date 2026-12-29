/** Real project order and read-only simulations against an isolated in-memory store. */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "../../src/capabilities/types.ts"
import type { ModelList } from "../../src/model-list.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import { defaults } from "../../src/rent-sizes.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-capabilities-"))
process.env.ICHOR_HOME = home
process.env.TS_KEY = ""
process.env.ICHOR_EMPTY = "1"

try {
  const fallback = "setting.god.models.fallback"
  const workspace = existsSync(new URL("../../src/capabilities/workspace.ts", import.meta.url))
    ? await import("../../src/capabilities/workspace.ts") : undefined
  assert.ok(workspace && workspace.entries.some(e => e.id === fallback && e.choices.some(choice => choice.value === "ask")),
    "Workspace capabilities must offer Ask me for model fallback.")
  const { entries, exclusions, workspaceOverlay } = workspace
  const { setProject } = await import("../../src/orders/project.ts")
  const { get, save, listen } = await import("../../src/store.ts")
  const { limited } = await import("../../src/models.ts")
  const { projectChange } = await import("../../src/project-change.ts")
  const now = Date.now(), secret = "hidden-provider-diagnostic"
  const first = "x/first", second = "x/second", third = "x/third"
  const p: Project = {
    id: "space", members: ["member"], name: "Workspace", branch: "main", rule: "any", servers: [],
    url: "https://user:password@example.org/repo?token=private", push: "ask", fallback: "auto",
    models: { ...BALANCED, party: first + ":high" }, allowed: { party: [second] }, routing: secret,
  }
  save("project", p)
  save("settings", { id: "main", rent: defaults, stars: [first] })
  const quest = save("quest", { id: "one", n: 1, project: p.id, at: now, title: "Fixture", goal: "Route",
    round: 1, state: "working", own: { party: third } })
  const catalog: ModelList = {
    at: now, servers: ["delta", "beta-gods"].map(id => ({ id, at: now, ok: true, more: 0, why: secret })),
    models: [first, second, third, FLASH_ANGEL].map(key => ({
      key, maker: "fixture", name: key, levels: ["high"], star: false,
      servers: [{ id: key === FLASH_ANGEL ? "beta-gods" : "delta", can: true, listed: true, why: secret }],
    })),
  }
  const c: Context = { me: { id: "owner", owner: true, session: secret }, project: get("project", p.id)!,
    now, audience: "private", snapshot: { catalog, quota: { at: now, models: [{ id: "codex", now: { left: 5 }, key: secret }] } } }
  const member: Context = { ...c, me: { id: "member", owner: false, session: secret } }
  const entry = (id: string) => {
    const e = entries.find(e => e.id === id)
    assert.ok(e, id)
    return e
  }
  const inspect = (id: string, context = c) => entry(id).adapter.inspect(context)
  const change = (id: string, value: unknown, context = c) => entry(id).adapter.simulate(context, { id, value })
  const party = "setting.god.models.party"
  const alternatives = "order.project.allowed.party", voice = "setting.god.models.voiceDelivery"
  const before = structuredClone(get("project", p.id))
  limited.set(first, now + 60_000)
  limited.set("expired/entry", now - 1)
  const limits = [...limited]
  let writes = 0
  const stop = listen(() => { writes++ })
  const ask = change(fallback, "ask", member)
  assert.equal(ask.before.current, "auto")
  assert.equal(ask.after.effective, "ask")
  assert.equal(ask.conflicts.length, 0)
  assert.equal(change(fallback, null).after.current, null)
  assert.equal(change(fallback, null).after.effective, "rule")
  assert.equal(inspect(party).effective, second)
  assert.match(inspect(party).evidence.join(" "), new RegExp(String(now + 60_000)))
  const asked = workspaceOverlay(c, { id: fallback, value: "ask" })
  assert.equal(inspect(party, asked).effective, null)
  const scoped = { ...asked, quest: { ...quest, own: undefined } }
  assert.equal(inspect(party, scoped).effective, third)
  assert.equal(change("order.quest.model.party", null, scoped).after.effective, null)
  assert.equal(change("order.quest.model.judge", first, scoped).conflicts.length, 1)
  assert.equal(inspect(fallback, { ...c, audience: "shared" }).current, "auto")
  assert.deepEqual(change("order.model.star", { model: second, on: true }).after.current, [first, second])
  assert.equal(change("order.model.star", { model: "codex/opencode-go/forbidden", on: true }).conflicts.length, 1)
  assert.equal(change("setting.god.models.sets", "saving", { ...c, snapshot: {
    catalog: { ...catalog, models: catalog.models.filter(m => m.key !== FLASH_ANGEL) },
  } }).conflicts.length, 1)
  // Auto can think with an allowed stronger model. The reading names the one that would really start.
  const smart = "codex/gpt-6.3-astra", listed = { ...catalog, models: [first, smart].map(key => ({ ...catalog.models[0]!, key, name: key,
    servers: [{ id: "delta", can: true, listed: true }] })) }
  const led: Context = { ...c, project: { ...p, models: { ...p.models, leader: second }, allowed: { leader: [smart] } }, snapshot: { catalog: {
    ...listed, models: [...listed.models, { ...listed.models[0]!, key: second, name: second }] } } }
  assert.equal(inspect("setting.god.models.leader", led).current, second)
  assert.equal(inspect("setting.god.models.leader", led).effective, smart)
  assert.equal(inspect("setting.god.models.leader", { ...led, project: { ...led.project!, fallback: "ask" } }).effective, second)
  const reordered = workspaceOverlay(c, { id: alternatives, value: [third, second] })
  assert.equal(inspect(party, reordered).effective, third)
  assert.equal(change(party, second, reordered).after.effective, second)
  assert.equal(change(party, "codex/opencode-go/forbidden").conflicts.length, 1)
  assert.equal(change("setting.god.models.judge", second).conflicts.length, 1)
  assert.equal(change("setting.god.models.judge", FLASH_ANGEL).conflicts.length, 0)
  assert.equal(change(voice, { model: "x/../route", mode: "audio" }).conflicts.length, 1)
  const audio = workspaceOverlay(c, { id: voice, value: { model: first + ":high", mode: "audio" } })
  assert.deepEqual(inspect(voice, audio).current, { [first]: "audio" })
  assert.deepEqual(change(voice, { model: first, mode: "automatic" }, audio).after.current, {})
  assert.equal(change("setting.god.general.branch", "-bad").conflicts.length, 1)
  assert.equal(change("setting.god.general.branch", "release", member).conflicts.length, 1)
  assert.equal(change("setting.god.live.site", "http://localhost").conflicts.length, 1)
  assert.equal(inspect("setting.god.general.url").current, "https://example.org/repo")
  assert.equal(inspect("setting.god.general.url", member).current, undefined)
  assert.equal(inspect(party, { ...member, me: { ...member.me, id: "another" } }).current, undefined)
  assert.equal(inspect(party, { ...c, audience: "shared" }).current, undefined)
  for (const id of ["setting.god.live.push", "setting.god.archive.archive", "setting.ichor.github.app", "order.model.hear", "setting.god.teach.try"]) {
    assert.equal(entry(id).policyEligible, false)
    assert.ok(change(id, true).conflicts.length)
  }
  assert.ok(exclusions.some(e => e.source.kind === "control" && e.source.id === "quota.login"))
  assert.equal(inspect("control.quota").freshness, "fresh")
  const stale = { ...c, now: now + 31 * 60_000 }
  assert.equal(inspect("control.quota", stale).freshness, "stale")
  assert.equal(inspect("control.quota", stale).effective, undefined)
  assert.equal(inspect(party, stale).freshness, "stale")
  assert.equal(inspect(party, { ...c, snapshot: { catalog: { at: 0, models: [], servers: [] } } }).freshness, "unknown")
  assert.doesNotMatch(JSON.stringify(entries.map(e => e.adapter.inspect(c))), /hidden-provider-diagnostic|password|token=private/)
  const facts = { now, projects: [p], servers: [], id: p.id, catalog: () => catalog }
  assert.throws(() => projectChange(p, { id: p.id, servers: ["beta"] }, facts), /reserved/)
  assert.equal(projectChange(undefined, { url: "https://example.org/repo" }, facts).fallback, "auto")
  stop()
  assert.equal(writes, 0)
  assert.deepEqual(get("project", p.id), before)
  assert.deepEqual([...limited], limits)
  assert.deepEqual(get("settings", "main")?.stars, [first])
  assert.deepEqual(get("quest", quest.id)?.own, { party: third })
  assert.equal(setProject({ id: p.id, fallback: "ask" }).fallback, ask.after.current)
  assert.equal(Object.hasOwn(setProject({ id: p.id, fallback: null }), "fallback"), false)
  assert.throws(() => setProject({ id: p.id, models: { party: "codex/opencode-go/forbidden" } }))
  console.log("Workspace previews agree with project orders, preserve stored choices and limits, and withhold credentials and diagnostics.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
