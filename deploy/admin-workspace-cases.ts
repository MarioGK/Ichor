import assert from "node:assert/strict"
import type { AdminCase, AdminFixture } from "./admin-fixture.ts"
import type { Change } from "../src/capabilities/types.ts"
import type { Project } from "../src/types.ts"

const astra = "codex/gpt-6.3-astra", opus = "claudeAgent/claude-opus-5-6"
const roles = ["god", "leader", "party", "judge", "helper"] as const
const repos = "setting.god.general.repos"
const fallback = "setting.god.models.fallback"

// Read through the same cache parser as a restart. Both
// listings matter: the Angel and God must be available on beta itself.
function workspaceCatalog() {
  const at = Date.now()
  return { v: 1, servers: ["beta-gods", "delta"].map(id => ({
    id, at, goodAt: at, ok: true, more: 0,
    providers: [astra, opus].map(key => {
      const driver = key.split("/")[0]!
      return { id: driver, driver, canRun: true, more: 0, models: [{
        key, id: key.slice(driver.length + 1), name: key, maker: driver, levels: [], favorite: false,
      }] }
    }),
  })) }
}

async function setup(f: AdminFixture) {
  const { get, save, db, home } = await import("../src/store.ts")
  assert.equal(db, undefined)
  assert.equal(home, process.env.ICHOR_HOME)
  assert.match(home, /[/]ichor-capabilities-[^/]+$/)
  const { loadModelCache } = await import("../src/catalog.ts")
  await Bun.write(home + "/models.json", JSON.stringify(workspaceCatalog()))
  loadModelCache()
  const { resolveAdmin } = await import("../src/admin/binding.ts")
  const { workspaceWriters } = await import("../src/admin/workspace.ts")
  const { context } = await import("../src/capabilities/access.ts")
  const c = resolveAdmin(f.binding)
  assert.ok(c.project && c.me.owner)
  const project = c.project.id
  const { confirm } = f
  const p = () => get("project", project)!
  const edit = (fields: Partial<Project>) => save("project", { ...p(), ...fields })
  save("server", { id: "beta-gods", on: true, only: "gods", ssh: null })
  save("server", { id: "delta", on: true, ssh: null })
  edit({ models: { god: astra, party: astra, helper: astra, leader: astra, judge: astra },
    allowed: { party: [], leader: [], god: [], judge: [], helper: [] }, rule: "any", servers: [],
    fallback: "auto", branch: "main", name: "Workshop", url: "https://example.org/original", live: undefined,
    voiceDelivery: { [opus]: "audio" } })
  if (c.quest) save("quest", { ...get("quest", c.quest.id)!, state: "working", own: undefined, wants: undefined })
  const member = context(f.member, { project: "harbor", audience: "private" })
  const current = () => resolveAdmin(f.binding)

  async function change(x: Change, read: () => unknown, expected: unknown) {
    const before = structuredClone(read())
    assert.notDeepEqual(before, expected)
    const preview = await f.preview([x])
    if (x.id === repos) assert.equal(preview.status, "confirmation", preview.reason)
    assert.ok(preview.previewId, x.id + " " + preview.reason)
    assert.deepEqual(read(), before)
    const request = { requestId: preview.requestId, previewId: preview.previewId, changes: [x] }
    const result = preview.status === "confirmation"
      ? await confirm(preview.previewId) : await f.execute(request)
    assert.equal(result.status, "verified", result.reason)
    assert.ok(result.operationId && result.undo)
    const operationId = result.operationId
    assert.deepEqual(read(), expected)
    return async (conflict = false) => {
      const plan = await f.undo(operationId)
      const undo = plan.status === "confirmation" ? await confirm(plan.previewId!) : plan
      if (conflict) assert.notEqual(undo.status, "verified")
      else {
        assert.equal(undo.status, "verified", undo.reason)
        assert.deepEqual(read(), before)
      }
    }
  }
  return { get, save, p, edit, change, current, member, confirm, writer: workspaceWriters[0]! }
}

function projectCase(id: string, value: unknown, read: (p: Project) => unknown, expected = value): AdminCase {
  return { id, async run(f) {
    const { change, p, edit, member, writer } = await setup(f)
    const x = { id, value }
    if (id === repos || id === "setting.god.live.site" || id === "setting.god.general.url" || id === "setting.god.general.branch")
      await assert.rejects(writer.read(member, x))
    edit({ care: false })
    const undo = await change(x, () => read(p()), expected)
    if (id !== "setting.god.models.judge") assert.equal(p().models.judge, astra)
    assert.equal(p().voiceDelivery?.[opus], "audio")
    await undo()
    if (id === repos) {
      // The writer must verify the saved defaults even when only the URL was supplied.
      const url = "https://example.org/docs.git"
      const normalized = [{ id: "docs", name: "docs", url, branch: "main" }]
      const restore = await change({ id, value: [{ url }] }, () => read(p()), normalized)
      await restore()
    }
    assert.equal(p().care, false)
  } }
}

export const workspaceCases: AdminCase[] = [
  { id: fallback, async run(f) {
    const { p, edit, current, member, writer, change, confirm } = await setup(f)
    const x = { id: fallback, value: "ask" }
    const { context } = await import("../src/capabilities/access.ts")
    for (const project of ["harbor", "dock"]) {
      const local = context(f.manager, { project, audience: "private" })
      assert.equal(local.project?.projectOwner, project === "harbor")
      await writer.read(local, x)
      await assert.rejects(writer.read(local, { id: "setting.god.general.branch", value: "private" }))
      await assert.rejects(writer.read(local, { ...x, target: project === "harbor" ? "dock" : "harbor" }))
    }
    await assert.rejects(writer.read(current(), { id: "setting.god.teach.cards", value: [] }))
    await assert.rejects(writer.read(current(), { id: "setting.god.live.push", value: "alone" }))
    await assert.rejects(writer.read(current(), { id: "setting.god.general.url", value: "https://user:pass@example.org/private" }))
    await writer.read(member, x)
    await writer.apply(member, x, { operation: "member", recheck: () => member })
    assert.equal(f.get("project", "harbor")?.fallback, "ask")
    assert.equal(p().fallback, "auto")
    await assert.rejects(writer.read(member, { ...x, target: "other" }))
    await assert.rejects(writer.read(member, { id: "setting.god.live.push", value: "alone" }))
    await assert.rejects(writer.read(current(), { id: "setting.god.models.party", value: "codex/opencode-go/forbidden" }))
    await assert.rejects(writer.read(current(), { id: "order.project.allowed.party", value: Array(21).fill(opus) }))
    await assert.rejects(writer.apply(current(), x, { operation: "revoked", recheck() { throw Error("revoked") } }), /revoked/)
    assert.equal(p().fallback, "auto")
    const read = () => p().fallback
    const stalePreview = await f.preview([x])
    assert.ok(stalePreview.previewId)
    edit({ fallback: undefined })
    assert.notEqual((await confirm(stalePreview.previewId)).status, "verified")
    assert.equal(read(), undefined)
    edit({ branch: "manual", fallback: "auto" })
    const undo = await change(x, read, "ask")
    assert.equal(current().project?.fallback, "ask")
    await undo()
    assert.equal(p().branch, "manual")
    await (await change({ id: fallback, value: null }, read, undefined))()
    const stale = await change(x, read, "ask")
    edit({ fallback: undefined })
    await stale(true)
    assert.equal(read(), undefined)
    // An inverse never carries an old project document. Exercise that property
    // separately from the executor's stricter whole-document revision guard.
    const before = await writer.read(current(), x)
    await writer.apply(current(), x, { operation: "first", recheck: current })
    const after = await writer.read(current(), x)
    assert.ok(writer.verify(before, after, x))
    edit({ branch: "newer" })
    const back = writer.inverse!(before, x)
    assert.deepEqual(back, { id: fallback, value: null })
    assert.equal((await writer.read(current(), back)).revision, after.revision)
    await writer.apply(current(), back, { operation: "restore", recheck: current })
    assert.equal(read(), undefined)
    assert.equal(p().branch, "newer")
    const currentBeforeArchive = current(), archived = p().archived
    edit({ archived: Date.now() })
    try {
      await assert.rejects(writer.read(currentBeforeArchive, x))
    } finally {
      // The runner still needs the separate human binding to inspect private receipts.
      edit({ archived })
    }
  } },
  projectCase("setting.god.general.name", "Renamed", p => p.name),
  projectCase("setting.god.general.url", "https://example.org/repo.git", p => p.url),
  projectCase(repos, [{ id: "docs", name: "Docs", url: "https://example.org/docs.git", branch: "main" }], p => p.repos ?? []),
  projectCase("setting.god.general.branch", "next", p => p.branch),
  projectCase("setting.god.live.site", "https://example.org/health", p => p.live),
  projectCase("setting.god.models.voiceDelivery", { model: astra, mode: "transcript" }, p => p.voiceDelivery?.[astra], "transcript"),
  projectCase("setting.god.models.sets", "balanced", p => p.models, { god: opus, leader: opus, party: opus, judge: astra, helper: astra }),
  ...roles.map(t => projectCase("setting.god.models." + t, opus, p => p.models[t])),
  ...roles.map(t => projectCase(t === "party" ? "order.project.allowed.party" : "control.models.allowed." + t,
    [opus, astra], p => p.allowed?.[t])),
  ...roles.filter(t => t !== "god").map((t): AdminCase => {
    const id = "order.quest.model." + t
    return { id, async run(f) {
      const { current, get, member, writer, change } = await setup(f)
      const quest = current().quest
      assert.ok(quest, "Workspace override cases require a bound quest")
      const read = () => get("quest", quest.id)?.own?.[t]
      const x = { id, target: quest.id, value: opus }
      await assert.rejects(writer.read(member, x))
      await (await change(x, read, opus))()
      assert.equal(read(), undefined)
      // Clearing an override is also a forward request, with its own typed
      // schema and receipt, even when the same null is valid in an inverse.
      f.save("quest", { ...get("quest", quest.id)!, own: { [t]: opus } })
      await (await change({ ...x, value: null }, read, undefined))()
      assert.equal(read(), opus)
      f.save("quest", { ...get("quest", quest.id)!, state: "stopped" })
      await assert.rejects(writer.read(current(), x))
    } }
  }),
  { id: "order.model.star", async run(f) {
    const { get, save, change, member, writer } = await setup(f)
    const { defaults } = await import("../src/rent-sizes.ts")
    save("settings", { id: "main", rent: defaults, stars: [astra] })
    const x = { id: "order.model.star", value: { model: opus, on: true } }
    await assert.rejects(writer.read(member, x))
    const stars = () => get("settings", "main")?.stars
    await (await change(x, stars, [astra, opus]))()
    save("settings", { id: "main", rent: defaults, stars: [opus, astra] })
    await (await change({ id: x.id, value: { model: opus, on: false } }, stars, [astra]))()
    save("settings", { id: "main", rent: defaults })
    await (await change(x, stars, [opus]))()
  } },
]
