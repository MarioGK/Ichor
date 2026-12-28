import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Run } from "../../src/types.ts"

const temporary = mkdtempSync("/tmp/ichor-outcome-persistence-")
process.env.ICHOR_HOME = temporary
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { wish, apply } = await import("../../src/god.ts")
  const { post } = await import("../../src/quests.ts")
  const run: Run = { thread: "outcomes", link: "", model: "", server: "", started: Date.now() }
  const owner = save("user", { id: "owner", role: "owner", name: "Owner", email: "owner@example.invalid", at: 1 })
  const workspace = (id: string) => save("project", { id, name: id, url: "https://example.invalid/" + id, branch: "main", models: {} } as Project)
  const p = workspace("garden")
  const rows = (m: Message) => all("quest").filter(q => q.project === m.project && q.notes?.includes(m.id))
  const groups = ["Sementes", "Água", "Colheita", "Luz", "Solo", "Vasos"]
  const requests = [
    "Registrar alface", "Registrar cenoura", "Registrar couve", "Registrar salsa", "Registrar alho",
    "Registrar milho; Exportar sementes", "Medir a vazão; Alertar sobre vazamentos", "Programar irrigação",
    "Pesar frutas", "Anotar safras", "Calcular rendimento", "Medir luminosidade", "Marcar sombra",
    "Avaliar acidez", "Medir nutrientes", "Contar recipientes", "Etiquetar vasos",
  ]
  const group = (n: number) => groups[n <= 6 ? 0 : n <= 8 ? 1 : n <= 11 ? 2 : n <= 13 ? 3 : n <= 15 ? 4 : 5]!
  const lines = requests.map((s, i) => `${i + 1}. ${group(i + 1)} — ${s}.`)
  const last = lines.pop()!
  const text = lines.join("\n").padEnd(8423 - last.length - 1, "\nContexto do jardim experimental da escola municipal. ") + "\n" + last
  assert.equal(text.length, 8423)
  assert.ok(text.indexOf(last) > 8000)
  const note = wish(p, { text, by: owner.id })
  assert.equal(note.note, "open")
  const items = requests.flatMap((line, i) => line.split("; ").map((quote, part) =>
    ({ key: `${i + 1}.${part}`, group: group(i + 1), note: note.id.slice(-6), quote })))
  const proposals = items.map(({ key, group, quote }) => ({
    title: `Jardim — ${quote}`, goal: `${quote}. Verificar no jardim.`, notes: [note.id], campaign: group, items: [key],
    after: key === "7.1" ? [8] : [],
  }))
  const answer = {
    reply: "Jardim", notes: [{ id: note.id, became: "quest" }],
    coverage: { complete: true, items }, quests: proposals,
  }
  // Simulate termination after a sibling was stored but before closing the note.
  const seed = items[1]!
  const existing = post(p, {
    ...proposals[1]!, title: "Nome anterior", by: owner.id, wished: note.at,
    campaign: { id: "saved", name: seed.group, order: 2 }, words: [seed.quote],
    sourceItems: [{ note: note.id, key: seed.key }],
  })
  assert.equal(get("message", note.id)?.note, "open")
  apply(p, [note], answer, run)
  const saved = rows(note)
  assert.equal(saved.length, 19, "All 19 outcomes, including both requests under 6 and 7, must persist once")
  assert.equal(new Set(saved.map(q => q.campaign?.id)).size, 6)
  const find = (key: string) => rows(note).find(q => q.sourceItems?.some(s => s.key === key))!
  assert.equal(find(seed.key).id, existing.id)
  for (const item of items) {
    const q = find(item.key)
    assert.deepEqual(q.sourceItems, [{ note: note.id, key: item.key }])
    assert.deepEqual(q.notes, [note.id])
    assert.equal(q.by, owner.id)
    assert.equal(q.wished, note.at)
    assert.deepEqual(q.words, [item.quote])
    assert.ok(!q.whole)
    assert.equal(q.campaign?.name, item.group)
    assert.deepEqual(q.after ?? [], item.key === "7.1" ? [find("7.0").n] : [])
  }
  assert.deepEqual(saved.filter(q => q.campaign?.id === "saved").map(q => q.campaign!.order).sort(), [1, 2, 3, 4, 5, 6, 7])
  assert.equal(get("message", note.id)?.became?.also?.length, 18)
  assert.equal(get("message", note.id)?.note, "done")
  const snapshot = () => rows(note).map(q => [q.id, q.campaign, q.after])
  const original = snapshot()
  apply(p, [note], answer, run)
  const reordered = [...proposals].reverse().map(q => ({ ...q, title: "Novo título" }))
  // Keep the prerequisite earlier than the dependent when changing positions.
  reordered.unshift(...reordered.splice(reordered.findIndex(q => q.items[0] === "7.0"), 1))
  reordered.find(q => q.items[0] === "7.1")!.after = [1]
  apply(p, [note], { ...answer, quests: reordered }, run)
  assert.deepEqual(snapshot(), original)
  console.log("8423 characters, 17 tickets, 19 outcomes, 6 campaigns. Recovered saved order, scoped words, authorship and prerequisite numbers.")

  const other = workspace("terrace")
  const foreign = wish(other, { text: "Create a pond", by: owner.id })
  const m = wish(other, { text: "Open gate. Open gate. Count tulips. Measure water. Test pump. Record rain.", by: owner.id })
  const cases = ["Open gate", "Invent data", "Count tulips", "Measure water", "Test pump", "Record rain", "Create a pond", "Count tulips"]
  const unsafe = {
    notes: [{ id: m.id, became: "quest" }], reply: "Garden",
    coverage: { complete: true, items: cases.map((quote, i) => ({ key: String(i), note: i === 6 ? foreign.id : m.id, quote })) },
    quests: cases.map((title, i) => ({ title, goal: title, notes: [m.id], items: [String(i)],
      after: i === 3 ? [1] : i === 4 ? [3, 5, 99] : i === 5 ? [5] : [] })),
  }
  apply(other, [m], unsafe, run)
  assert.deepEqual(rows(m).map(q => q.title), ["Count tulips"])
  assert.equal(rows(foreign).length, 0)
  assert.equal(get("message", foreign.id)?.note, "open")

  const one = wish(other, { text: "One quest: plant roses and prune vines.", by: owner.id })
  const single = {
    notes: [{ id: one.id, became: "quest" }], reply: "Plants",
    coverage: { complete: true, items: ["plant roses", "prune vines"].map(quote => ({ key: quote, quote, note: one.id })) },
    quests: [{ notes: [one.id], title: "Plants", goal: "Plant roses and prune vines", items: ["plant roses", "prune vines"] }],
  }
  apply(other, [one], single, run)
  assert.deepEqual(rows(one).map(q => q.words), [["plant roses", "prune vines", one.text]])
  assert.equal(rows(one)[0]?.sourceItems?.length, 2)
  console.log("Ambiguous, fabricated, unrelated and duplicate evidence and unresolved dependencies held. Explicit single quest kept both outcomes.")

  const { settleNotes } = await import("../../src/god/notes.ts")
  const mediaProject = workspace("nursery")
  const file = (id: string, words: string) => save("media", {
    id, project: mediaProject.id, by: owner.id, at: Date.now(), name: id + ".wav", type: "audio/wav", size: 12, words,
  })
  const bulbs = file("bulbs", "Plant bulbs in rows")
  const soil = file("soil", "Loosen compact soil")
  const batch = wish(mediaProject, { text: "Implement the two recordings.", by: owner.id, media: [bulbs.id, soil.id] })
  const portion = (media: string, quote: string, complete: boolean) => ({
    reply: "Nursery", notes: [{ id: batch.id, became: "quest" }],
    coverage: { complete, remaining: complete ? [] : [soil.words!], items: [{ note: batch.id, key: media, media, quote, group: "Gardening" }] },
    quests: [{ notes: [batch.id], items: [media], title: "Nursery work", goal: quote }],
  })
  apply(mediaProject, [batch], portion(bulbs.id, bulbs.words!, false), run)
  assert.deepEqual(rows(batch).map(q => q.media), [[bulbs.id]])
  settleNotes(mediaProject)
  assert.equal(get("message", batch.id)?.note, "open", "An incomplete inventory must survive automatic recovery")
  apply(mediaProject, [batch], portion(soil.id, soil.words!, true), run)
  assert.deepEqual(rows(batch).map(q => q.media), [[bulbs.id], [soil.id]])
  assert.deepEqual(rows(batch).map(q => q.words), [[bulbs.words], [soil.words]])
  assert.equal(new Set(rows(batch).map(q => q.campaign?.id)).size, 1)
  assert.deepEqual(rows(batch).map(q => q.campaign?.order), [1, 2])
  assert.equal(get("message", batch.id)?.became?.also?.length, 1)
  assert.equal(get("message", batch.id)?.note, "done")
  console.log("An incomplete batch survived settlement. Identically titled quests retained separate recording IDs and excerpts.")

  const bad = wish(mediaProject, { text: "Add a copy button. Do not add tracking.", by: owner.id })
  const fragments = ["copy", "button", "add tracking", "Plant bulbs in rows"]
  const attempts = {
    notes: [{ id: bad.id, became: "quest" }], reply: "Copy",
    coverage: { complete: true, items: fragments.map((quote, i) => ({
      note: bad.id, key: quote, quote, ...(i === 3 && { media: bulbs.id }),
    })) },
    quests: fragments.map(title => ({ notes: [bad.id], items: [title], title, goal: title })),
  }
  apply(mediaProject, [bad], attempts, run)
  assert.deepEqual(rows(bad).map(q => q.title), ["copy"])
  const stopped = wish(mediaProject, { text: "Prepare seedlings. Move seedlings.", by: owner.id })
  const base = post(mediaProject, { title: "Prepare", goal: "Prepare seedlings", notes: [stopped.id],
    words: ["Prepare seedlings"], sourceItems: [{ note: stopped.id, key: "base" }] })
  save("quest", { ...base, state: "stopped" })
  const retry = {
    notes: [{ id: stopped.id, became: "quest" }], reply: "Seedlings",
    coverage: { complete: true, items: [{ note: stopped.id, key: "base", quote: "Prepare seedlings" },
      { note: stopped.id, key: "move", quote: "Move seedlings" }] },
    quests: [{ notes: [stopped.id], items: ["base"], title: "Prepare", goal: "Prepare seedlings" },
      { notes: [stopped.id], items: ["move"], title: "Move", goal: "Move seedlings", after: [1] }],
  }
  apply(mediaProject, [stopped], retry, run)
  assert.deepEqual(rows(stopped).map(q => q.state), ["stopped"])
  console.log("Fragments, negation and unattached recordings could not create extra quests. A stopped prerequisite blocked its dependent.")
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
