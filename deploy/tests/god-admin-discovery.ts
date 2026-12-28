import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"

const mute = "Please mute the sounds on this phone"
const question = "Can you make this workspace ask before it switches to a backup model?"

// The store binds its home at import time. Give each fixture its own process.
if (process.argv[2] === "default") {
  const f = await adminFixture()
  try {
    const { catalogFor } = await import("../../src/admin/mcp-catalog.ts")
    const { writerHints } = await import("../../src/god/admin-catalog.ts")
    const { registry } = await import("../../src/capabilities/registry.ts")
    const { writers } = await import("../../src/admin/writers.ts")
    const owner = f.context()
    const rows = catalogFor(owner)
    const hints = writerHints(owner, mute)
    console.log("catalogFor", rows.length, "writerHints", hints.length)
    const visible = registry.filter(e => f.authorized(owner, e, undefined, "read"))
    assert.deepEqual(rows.map(r => r.id), visible.map(e => e.id))
    assert.equal(rows.find(r => r.id === "setting.god.general.repos")?.mode, "one-off")
    assert.equal(rows.find(r => r.id === "setting.ichor.you.godCaptionStyle")?.mode, "human")
    assert.equal(hints.length, 4)
    assert.match(hints[0]!, /^setting\.ichor\.look\.sound\|.*Off=false/)
    const eligible = new Set(rows.filter(r => r.mode === "one-off" && r.change).map(r => r.id))
    for (const id of ["move.pause", "setting.ichor.notifications.called", "setting.ichor.you.godCaptionStyle"]) {
      assert.ok(!eligible.has(id), id)
      assert.ok(!writerHints(owner, "Inspect " + id).some(line => line.startsWith(id + "|")), id)
    }
    for (const line of hints) {
      const id = line.split("|")[0]!
      assert.ok(eligible.has(id) && writers.has(id), id)
    }
    // A missing enum must remove even a preferred hint for ordinary wording.
    const fallback = registry.find(e => e.id === "setting.god.models.fallback")!
    const choices = fallback.choices
    const suggestsFallback = () => writerHints(owner, question).some(line => line.startsWith(fallback.id + "|"))
    assert.ok(suggestsFallback())
    try {
      fallback.choices = []
      assert.equal(suggestsFallback(), false, "Incomplete writer still offered in God chat")
      assert.deepEqual(writerHints(owner, mute), hints)
    } finally {
      fallback.choices = choices
    }
    const output = JSON.stringify([rows, hints])
    for (const value of [f.canary, f.owner.session, f.read("user", f.owner.id).email, f.project.url, f.note.text, mute])
      assert.ok(!output.includes(value), "Private data in discovery")
    f.sessions.del(f.owner.session)
    assert.deepEqual(catalogFor(owner), [])
    assert.deepEqual(writerHints(owner, mute), [])
  } finally { f.close() }
  process.exit(0)
}
const probe = Bun.spawnSync([process.execPath, import.meta.path, "default"], { stdout: "inherit", stderr: "inherit" })
assert.equal(probe.exitCode, 0, "Default owner discovery")

const f = await adminFixture("move.pause")
try {
  const { adminPlan, adminRequest, fallback } = await import("../../src/god/admin-intent.ts")
  const execute = (id: string, value: unknown) => ({ name: "ichor_execute", arguments: { changes: [{ id, value }] } })
  const off = execute("setting.ichor.look.sound", false)
  assert.deepEqual(adminPlan(mute, off)?.calls, [off], mute)
  assert.equal(adminPlan(mute, execute("setting.ichor.look.sound", true)), undefined)
  const quiet = execute("setting.ichor.notifications.quiet", true)
  assert.deepEqual(adminPlan("Turn on quiet hours on this phone", quiet)?.calls, [quiet])
  for (const text of ["Pause this quest", "Change the model", "Set voice message playback speed"]) {
    assert.ok(adminRequest(text), text)
    assert.equal(adminPlan(text, off), undefined)
  }
  assert.ok(adminRequest(question))
  for (const name of ["ichor_inspect", "ichor_explain"]) {
    const read = { name, arguments: { id: fallback } }
    assert.deepEqual(adminPlan(question, read)?.calls, [read])
  }
  assert.equal(adminPlan(question, execute(fallback, "ask")), undefined)
  for (const text of [`“${mute}”`, "Do not mute the sounds", mute + " and deploy", mute + " for someone else",
    "Mute the sounds on another device", "Turn off quiet hours", "Change the volume"]) {
    assert.equal(adminPlan(text, off), undefined, text)
  }
  for (const text of ["Build a sound settings page", "Can you build a backup model settings page?", "Change the memory schedule to every day at 07:43",
    "Edit my to-do to check sounds", "Make the text larger on the landing page"]) assert.equal(adminRequest(text), false, text)

  const { writerHints } = await import("../../src/god/admin-catalog.ts")
  const { catalogFor } = await import("../../src/admin/mcp-catalog.ts")
  const { writers } = await import("../../src/admin/writers.ts")
  const { context } = await import("../../src/capabilities/access.ts")
  const owner = f.context()
  const member = context(f.member, { project: f.sharedProject.id, audience: "private" })
  const shared = context(f.owner, { project: f.sharedProject.id, audience: "shared" })
  const seen = new Set<string>()
  for (const c of [owner, member, shared]) {
    const rows = catalogFor(c).filter(r => r.mode === "one-off")
    for (const row of rows) {
      const lines = writerHints(c, "Inspect " + row.id)
      assert.ok(lines.length <= 4 && lines[0]?.startsWith(row.id + "|" + row.title + "|" + row.scope), row.id)
      for (const line of lines) {
        assert.ok(rows.some(r => line.startsWith(r.id + "|")))
        assert.ok(!line.includes(f.canary) && !line.includes(f.owner.session))
      }
      assert.ok(adminRequest("Inspect " + row.id), row.id)
      seen.add(row.id)
    }
  }
  assert.deepEqual([...seen].sort(), [...writers.keys()].sort())
  assert.deepEqual(writerHints(shared, mute), [])
  assert.match(writerHints(owner, mute)[0]!, /^setting\.ichor\.look\.sound\|.*Off=false/)
  assert.match(writerHints(owner, question)[0]!, /^setting\.god\.models\.fallback\|.*Ask me="ask"/)
  assert.match(writerHints(owner, "Set voice message playback speed to 1.5x")[0]!, /^control\.voice\.speed\|.*1\.5/)
  console.log("Discoverable eligible writers", seen.size, "shared writer hints", writerHints(shared, mute).length)
} finally { f.close() }
