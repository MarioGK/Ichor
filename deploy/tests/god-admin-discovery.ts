import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"

const f = await adminFixture("move.pause")
try {
  const { adminPlan, adminRequest, fallback } = await import("../../src/god/admin-intent.ts")
  const mute = "Please mute the sounds on this phone"
  const question = "Can you make this workspace ask before it switches to a backup model?"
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
