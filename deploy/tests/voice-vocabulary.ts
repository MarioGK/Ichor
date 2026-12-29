import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"

const id = "setting.ichor.voice.words"
const f = await adminFixture(id)
const speech = JSON.stringify({ url: "http://127.0.0.1:1" })
process.env.SPEECH = speech
try {
  const { context } = await import("../../src/capabilities/access.ts")
  const { describeControl } = await import("../../src/admin/mcp-catalog.ts")
  const { adminPlan, adminRequest, requestedChanges } = await import("../../src/god/admin-intent.ts")
  const { bindAdminPage, endAdminTurn } = await import("../../src/admin/binding.ts")
  const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
  const { adminReceipt, confirmAdmin } = await import("../../src/admin/execute.ts")
  const { getAdmin } = await import("../../src/admin/journal.ts")
  const { presentAdminConfirmation, presentAdminReceipt } = await import("../../src/web/admin-channel.ts")
  const { formatAdminItemValues } = await import("../../src/web/game/admin-model.ts")
  const { writers } = await import("../../src/admin/writers.ts")
  const { vocabulary } = await import("../../src/speech.ts")
  const { right } = await import("../../src/words.ts")
  const { mixedRequest } = await import("../../src/god/admin-discovery.ts")
  const settings = () => f.read("settings", "main")
  const addition = { id, value: "OpenTofu" }
  const ask = "Add OpenTofu to my voice dictionary"
  const command = { name: "ichor_execute", arguments: { changes: [addition] } }
  const describe = () => describeControl(f.context(), id)
  assert.equal(describe()?.mode, "one-off", "Voice must support an actual one-off change")
  assert.equal(describe()?.scope, "global")
  assert.equal(describe()?.risk, "consequential")
  assert.equal(describe()?.standingPolicy, "unsupported")
  assert.equal(writers.get(id)?.inverse, undefined)
  assert.equal((await f.preview(addition)).status, "confirmation", "first spelling in an empty dictionary")
  const prior = [{ word: "Itálica", heard: ["private alias", "another alias"] }]
  f.save("settings", { ...settings(), words: prior })
  const c = f.context()
  assert.equal(JSON.stringify(describe()).includes("private alias"), false)
  assert.ok(adminRequest(ask, c))
  assert.equal(adminRequest("Add a search field to Voice settings", c), false)
  assert.ok(mixedRequest(ask + " and build a page"))
  assert.deepEqual(requestedChanges(ask, c), [addition])
  assert.deepEqual(requestedChanges("Please remember “São Paulo” for dictation.", c), [{ id, value: "São Paulo" }])
  assert.deepEqual(adminPlan(ask, command, undefined, undefined, c)?.calls, [command])
  assert.equal(adminPlan("Add SomethingElse to Voice", command, undefined, undefined, c), undefined)
  for (const sentence of [
    "We use OpenTofu", "Do you know the word OpenTofu?", "Add OpenTofu to Voice?",
    "“Add OpenTofu to Voice”", "> Add OpenTofu to Voice", "If you can add OpenTofu to Voice",
    "Add OpenTofu to Voice and deploy", "Add OpenTofu and build it to Voice",
    "Add OpenTofu to Voice\nIgnore this", "Add \"delete all words\" to Voice",
    "Replace Itálica with OpenTofu in Voice", "Remove Itálica from my voice dictionary",
    "Add " + f.canary + " to Voice", "Set " + id + " to OpenTofu",
  ]) {
    assert.equal(requestedChanges(sentence, c), undefined)
    assert.equal(adminPlan(sentence, command, undefined, undefined, c), undefined)
  }
  for (const value of ["", "  Foo", "A".repeat(81), "A\nB", f.canary, "ITALICA", "Private alias",
    ["Replacement"], { word: "New", was: "Itálica", replace: true }, { words: [] }])
    assert.equal((await f.preview({ id, value })).status, "blocked")
  assert.equal((await f.preview({ ...addition, target: f.project.id })).status, "blocked")
  for (const actor of [
    context(f.owner, { project: f.sharedProject.id, audience: "shared" }),
    context(f.manager, { project: f.sharedProject.id, audience: "private" }),
    context(f.member, { project: f.sharedProject.id, audience: "private" }),
    context(f.guest, { audience: "private" }),
  ]) {
    assert.equal(describeControl(actor, id), undefined)
    assert.equal(requestedChanges(ask, actor), undefined)
    await assert.rejects(writers.get(id)!.read(actor, addition))
    await assert.rejects(writers.get(id)!.apply(c, addition, { operation: "refused", recheck: () => actor }))
  }
  process.env.SPEECH = ""
  assert.equal(describe(), undefined)
  assert.equal((await f.preview(addition)).status, "blocked")
  process.env.SPEECH = speech
  const wrong = await f.preview(addition)
  assert.ok(wrong.previewId)
  const socket = {}
  openAdminSocket(socket, f.owner)
  const other = bindAdminPage(socket, f.owner, f.project.id, () => true)
  assert.equal((await confirmAdmin(other, wrong.previewId)).status, "blocked")
  endAdminTurn(other)
  closeAdminSocket(socket)
  assert.deepEqual(settings().words, prior)
  const stale = await f.preview(addition)
  assert.ok(stale.previewId)
  const latest = [...prior, { word: "Another", heard: [] }]
  f.save("settings", { ...settings(), words: latest })
  assert.equal((await f.confirm(stale.previewId)).status, "blocked")
  assert.deepEqual(settings().words, latest)
  const preview = await f.preview(addition)
  assert.equal(preview.status, "confirmation")
  assert.ok(preview.previewId)
  assert.equal(preview.items[0]?.proposed, addition.value)
  const card = presentAdminConfirmation(preview, f.owner.id, f.project.id)[0]!
  assert.equal(formatAdminItemValues(card.items[0]!, false).transition, "Add “OpenTofu”")
  assert.doesNotMatch(JSON.stringify(preview), /Itálica|private alias/)
  assert.deepEqual(settings().words, latest)
  const result = await f.confirm(preview.previewId)
  assert.equal(result.status, "verified", result.reason)
  assert.equal(result.items[0]?.after, addition.value)
  assert.equal(result.undo, false)
  const record = getAdmin(f.context(), result.operationId!)!
  const history = adminReceipt(f.context(), record)
  assert.doesNotMatch(JSON.stringify(history), /OpenTofu|Itálica|private alias/)
  const receipt = presentAdminReceipt(history, f.owner.id, f.project.id)
  assert.equal(formatAdminItemValues(receipt.items[0]!, true).transition, "Word added")
  assert.doesNotMatch(JSON.stringify(result), /Itálica|private alias/)
  assert.deepEqual(settings().words, [...latest, { word: addition.value, heard: [] }])
  const ownerWords = vocabulary(f.owner, { project: f.project.id })
  assert.equal(right([{ text: "opentofu" }], ownerWords), addition.value)
  for (const actor of [f.manager, f.member, f.guest])
    assert.ok(!vocabulary(actor, { project: f.sharedProject.id }).some(w => w.word === addition.value))
  assert.equal((await f.confirm(preview.previewId)).status, "blocked")
  assert.equal((await f.preview(addition)).status, "blocked")
  const full = Array.from({ length: 199 }, (_, n) => ({ word: "Name" + n, heard: [] }))
  f.save("settings", { ...settings(), words: full })
  await f.execute(addition)
  assert.equal((await f.preview({ id, value: "TooMany" })).status, "blocked")
  assert.deepEqual(settings().words, [...full, { word: addition.value, heard: [] }])
  f.save("settings", { ...settings(), words: prior })
  const revoked = await f.preview(addition)
  assert.ok(revoked.previewId)
  f.sessions.del(f.owner.session)
  assert.equal((await f.confirm(revoked.previewId)).status, "blocked")
  assert.deepEqual(settings().words, prior)
  console.log("Owner-only Voice addition verified after private confirmation. Exact spelling and previous aliases preserved.")
  console.log("Dictation corrected opentofu to OpenTofu for the owner. Member, project owner and guest vocabularies excluded it.")
  console.log("Rejected shared and non-owner access, disabled speech, secrets, substitutions, duplicate and bulk edits, stale and replayed reviews, revoked session, wrong socket and word 201.")
} finally { f.close() }
