/** Real Send, note storage, prompt construction and media preparation. No external model. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BringSoundOptions } from "../../src/files.ts"
import type { Answer } from "../../src/god/shared.ts"

const root = mkdtempSync(join(tmpdir(), "ichor-complete-source-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.SPEECH
process.env.ICHOR_HOME = root
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"

try {
  const { get, save, openStore } = await import("../../src/store.ts")
  const { wish, buildTurn } = await import("../../src/god.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { keep } = await import("../../src/media.ts")
  const { bringFilesWithSound } = await import("../../src/files.ts")
  const { answer } = await import("../../src/t3.ts")
  const { CUT_FORM } = await import("../../src/cut.ts")
  await openStore()
  const me = { id: "owner", owner: true, session: "" }
  save("user", { id: me.id, name: "Ana", email: "ana@example.invalid", role: "owner", at: 1 })
  const model = "a/b:medium"
  const p = save("project", {
    id: "garden", name: "Jardim", url: "https://example.invalid/garden.git", branch: "main",
    servers: [], push: "ask", rule: "any", models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  const folder = { on: false, skills: [] }
  const groups = ["Água", "Solo", "Sementes", "Flores", "Frutas", "Colheita"]
  const tickets = Array.from({ length: 17 }, (_, i) => {
    const group = groups[Math.floor(i / 3)]!
    const extra = i === 5 ? " Exporte também o mapa." : i === 6 ? " Crie também o calendário." : ""
    return `#${i + 1} [${group}] Mostre o histórico do canteiro ${i + 1}.${extra}`
  })
  const tail = tickets.pop()!
  const source = tickets.join("\n").padEnd(8423 - tail.length - 1, " Manter os nomes locais.") + "\n" + tail
  assert.equal(source.length, 8423)
  assert.ok(source.indexOf(tail) > 8000)
  const id = "a".repeat(24)
  await orders.say({ id, project: p.id, text: source }, me)
  const note = get("message", id)!
  assert.equal(note.text, source)
  assert.equal(note.note, "open")
  const fresh = buildTurn(p, [note], "", folder, undefined)
  const resumed = buildTurn(p, [note], "", folder, fresh.told)
  assert.ok(fresh.message.includes(tail), "fresh God prompt lost ticket 17 beyond character 8000")
  assert.ok(!resumed.full && resumed.message.includes(tail), "resumed God prompt lost ticket 17")
  for (const text of [fresh.message, resumed.message, CUT_FORM]) {
    for (const field of ["coverage", "items", "key", "note", "quote", "media", "group", "complete", "remaining", "campaign", "after"]) {
      assert.ok(text.includes('"' + field + '"'), field)
    }
    assert.match(text, /sharing a release or verification into one quest with parallel builders/)
    assert.match(text, /distinct ticket IDs, unrelated work and different approval boundaries/)
    assert.match(text, /"separate quests"/)
    assert.match(text, /"delivery"/)
    assert.match(text, /1-based/)
  }
  const items = [...tickets, tail].flatMap((ticket, i) => ticket.split(/(?<=\.) /).map((quote, j) => ({
    key: `${i + 1}-${j}`, note: id.slice(-6), quote, group: groups[Math.floor(i / 3)]!,
  })))
  assert.equal(items.length, 19)
  const wire = { coverage: { items, complete: true }, quests: items.map(item => ({
    notes: [item.note], items: [item.key], campaign: item.group, goal: item.quote, after: [],
  })) }
  assert.deepEqual(answer<Answer>("\x60\x60\x60json\n" + JSON.stringify(wire) + "\n\x60\x60\x60"), wire)
  assert.deepEqual(answer<Answer>('{"reply":"ok"}'), { reply: "ok" })
  const full = "a".repeat(19990) + " fim daqui"
  assert.equal(full.length, 20_000)
  assert.equal(wish(p, { text: full }).text, full)
  assert.throws(() => wish(p, { text: full + "!" }), /20,000/)
  await assert.rejects(orders.say({ project: p.id, text: full + "!" }, me))
  const hidden = wish(p, { text: source + "\nMy password is test12345." })
  assert.ok(!buildTurn(p, [hidden], "", folder, fresh.told).message.includes("test12345"))
  console.log("Send retained 8,423 characters, including ticket 17 in fresh and resumed turns. Parsed 19 coverage items.")

  const server = { id: "local", ssh: null, on: true }
  const meta = { by: me.id, project: p.id }
  const doc = await keep(new TextEncoder().encode(source), { ...meta, name: "jardim.txt" })
  const opts: BringSoundOptions = {
    project: p.id, model, completeSources: true, waitMs: 1,
    run: async (_server, _script, env, input) => {
      assert.equal(env?.ID, doc.id)
      assert.equal(Buffer.from(input!.split("\n")[1]!, "base64").toString(), source)
      return { ok: true, out: "@media_dir /workspace/files", err: "" }
    },
  }
  const files = await bringFilesWithSound(server, [doc.id], opts)
  assert.ok(files.text.includes(doc.id))
  assert.match(files.text, /full content at \/workspace\/files\/jardim.txt/)
  const attached = wish(p, { ...meta, text: "Use o documento.", media: [doc.id] })
  for (const previous of [undefined, fresh.told]) {
    const turn = buildTurn(p, [attached], files.text, folder, previous)
    assert.ok(turn.message.includes(doc.id) && turn.message.includes("/workspace/files/jardim.txt"))
  }
  await assert.rejects(bringFilesWithSound(server, [doc.id], {
    ...opts, view: async () => ({ kind: "text", text: "partial", missing: ["Text cut at the size limit."] }),
  }), /saved.*Retry/)
  await assert.rejects(bringFilesWithSound(server, ["absent"], opts), /saved.*Retry/)
  await assert.rejects(bringFilesWithSound(server, Array(11).fill(doc.id), opts), /saved.*Retry/)

  const missing = save("media", { ...meta, id: "d".repeat(24), name: "sem-voz.wav", type: "audio/wav", size: 20, at: 1, hearing: Date.now() })
  await assert.rejects(bringFilesWithSound(server, [missing.id], opts), /transcript.*saved.*Retry/)
  const speech = source + " " + "regar ".repeat(2200) + "Última instrução ditada."
  const clip = save("media", { ...meta, id: "b".repeat(24), name: "voz.wav", type: "audio/wav", size: 20, at: 1,
    voice: { ...meta, since: 1, text: speech } })
  const spoken = "c".repeat(24)
  await orders.say({ id: spoken, project: p.id, text: "Ouça tudo.", media: [clip.id] }, me)
  const dictated = get("message", spoken)!
  assert.equal(dictated.text, "Ouça tudo.")
  assert.equal(get("media", clip.id)?.words, speech)
  const delivered = await bringFilesWithSound(server, [clip.id], { ...opts, noteText: dictated.text })
  assert.equal(delivered.went[0]?.way, "words")
  for (const previous of [undefined, fresh.told]) {
    assert.ok(buildTurn(p, [dictated], delivered.text, folder, previous).message.includes("Última instrução ditada."))
  }
  console.log("Verified the complete document transfer, recoverable failures and deferred dictation beyond 20,000 characters.")
} finally {
  rmSync(root, { recursive: true, force: true })
}
