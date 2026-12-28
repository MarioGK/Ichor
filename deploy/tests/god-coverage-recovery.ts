import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Run } from "../../src/types.ts"

const dir = mkdtempSync("/tmp/ichor-god-coverage-")
process.env.ICHOR_HOME = dir
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { settleNotes, miss } = await import("../../src/god/notes.ts")
  const { nextFreshNote, MISSES } = await import("../../src/god/shared.ts")
  const p = save("project", {
    id: "inventory", name: "Inventory", branch: "main", url: "https://example.invalid/inventory",
    rule: "any", push: "ask", servers: [], models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  const owner = save("user", { id: "owner", role: "owner", name: "Owner", email: "owner@example.invalid", at: 1 })
  let clock = Date.now()
  const run = (): Run => ({ thread: "inventory", link: "", model: "", server: "", started: ++clock })
  const send = (text: string) => wish(p, { text, by: owner.id })
  const reload = (m: Message) => get("message", m.id)!
  const replies = (m: Message) => all("message").filter(r => r.id.startsWith(`reply-${m.id}-`))
  const answer = (m: Message, lines: string[], complete = true) => ({
    reply: "All done. Optional suggestions only.",
    notes: [{ id: m.id, became: "quest" }],
    coverage: { complete, items: lines.map(quote => ({ key: quote.split(".")[0]!, note: m.id, quote, group: "Interfaces" })) },
    quests: lines.map(quote => ({ title: quote, goal: quote, campaign: "Interfaces", notes: [m.id], items: [quote.split(".")[0]!] })),
  })

  const many = Array.from({ length: 31 }, (_, i) => `${i + 1}. Criar o painel independente ${(i + 401).toString(16)}.`)
  const m = send(many.join("\n"))
  assert.equal(reload(m).note, "open")
  const attempt = run()
  apply(p, [m], answer(m, many), attempt)
  const quests = all("quest").filter(q => q.project === p.id)
  assert.equal(quests.length, many.length, "Every requested proposal beyond position 25 must persist")
  const { coverageReadiness } = await import("../../src/engine/coverage-readiness.ts")
  const ready = quests.filter(q => coverageReadiness(q) === "ready").length
  assert.equal(reload(m).note, "done")
  assert.equal(reload(m).became?.also?.length, 30)
  assert.equal(replies(m)[0]?.text, `Created 31 quests · ${ready} ready · ${31 - ready} waiting · 0 reused.\nLinked 31 outcomes.\n${many.map((quote, index) => {
    const q = quests.find(q => q.words?.includes(quote))!
    return `${index + 1} → Q${q.n} · ${q.state}`
  }).join("\n")}\nNo unresolved items.`)
  apply(p, [m], answer(m, many), attempt)
  assert.equal(all("quest").length, 31)

  const lines = ["1. Exportar uma tabela.", "2. Imprimir etiquetas.", "3. Ordenar endereços."]
  const partial = send(lines.join("\n"))
  const first = run()
  assert.equal(apply(p, [partial], answer(partial, lines.slice(0, 1)), first).length, 1)
  assert.match(replies(partial)[0]!.text, /2\. Imprimir etiquetas/)
  assert.match(replies(partial)[0]!.text, /3\. Ordenar endereços/)
  assert.doesNotMatch(replies(partial)[0]!.text, /All done|Optional/)
  save("message", JSON.parse(JSON.stringify(reload(partial))))
  settleNotes(p)
  assert.equal(reload(partial).note, "open", "Restart must not close on one linked quest")
  const count = all("quest").length
  apply(p, [partial], answer(partial, lines.slice(0, 1)), first)
  assert.equal(all("quest").length, count)
  const retry = run()
  apply(p, [reload(partial)], { ...answer(partial, lines.slice(1)), steer: [{ note: partial.id, do: "delete", quest: 1 }],
    remember: ["Do not remember this"], schedule: [{ name: "learn", on: true }] }, retry)
  assert.equal(all("quest").length, count + 2)
  assert.ok(get("quest", quests[0]!.id))
  assert.ok(!get("project", p.id)?.memory?.length)
  assert.equal(reload(partial).note, "done")
  assert.equal(reload(partial).coverage, undefined)
  assert.match(replies(partial).at(-1)!.text, /Created 3 quests/)

  const secret = save("message", { ...send("1. Preparar recibos.\n2. Mostrar faturas."), ownerOnly: true })
  const malformed = { notes: [{ id: secret.id, became: "answer" }], reply: "All done.", coverage: { complete: true, items: [null] } }
  for (let i = 0; i < MISSES; i++) {
    const left = apply(p, [reload(secret)], JSON.parse(JSON.stringify(malformed)), run())
    assert.equal(left.length, 1)
    miss(p, left, "Incomplete inventory")
    settleNotes(p)
  }
  assert.equal(reload(secret).state, "failed")
  assert.equal(nextFreshNote(p, [reload(secret)]), undefined)
  assert.ok(replies(secret).length)
  assert.ok(replies(secret).every(r => r.ownerOnly && !r.text.includes("All done")))
  assert.equal(reload(secret).note, "open")
  assert.ok(reload(secret).coverage?.remaining.length)

  const { orders } = await import("../../src/orders/note-retry.ts")
  const again = () => orders["note.retry"]({ project: p.id, id: secret.id, retrySeq: 0 }, { id: owner.id, owner: true, session: "" })
  again()
  assert.throws(again)
  assert.equal(nextFreshNote(p, [reload(secret)])?.id, secret.id)
  assert.ok(reload(secret).coverage?.remaining.length)
  apply(p, [reload(secret)], answer(secret, secret.text.split("\n")), run())
  assert.equal(reload(secret).note, "done")
  assert.ok(replies(secret).every(r => r.ownerOnly))

  const unavailable = send("1. Revisar anexos.\n2. Conferir datas.")
  const bad = answer(unavailable, unavailable.text.split("\n"), false)
  bad.coverage.items[1]!.note = "foreign-source"
  apply(p, [unavailable], bad, run())
  assert.equal(reload(unavailable).note, "open")
  assert.match(replies(unavailable)[0]!.text, /accessible source/)
  const { checkpoint, reconcile, replyParts, QUEST_BATCH } = await import("../../src/god/coverage-recovery.ts")
  const huge = Array.from({ length: QUEST_BATCH + 1 }, (_, i) => `${i + 1}. Preparar o formulário ${i + 1}.`)
  const over = send(huge.join("\n"))
  const overflow = checkpoint([over], answer(over, huge), id => id === over.id ? over : undefined, ++clock)
  assert.equal(reload(over).coverage?.items.length, huge.length)
  assert.match(reconcile(p, overflow, [], new Set()), new RegExp(`${huge.length} .*Proposal limit reached`))
  const before = all("quest").length
  const stale = run()
  apply(p, [reload(over)], { ...answer(over, [], false), steer: [{ do: "delete", note: over.id, quest: 1 }] }, run())
  apply(p, [reload(over)], answer(over, huge.slice(-1)), stale)
  assert.equal(all("quest").length, before)
  assert.equal(reload(over).coverage?.items.length, huge.length)
  const control = send("Check the requested priorities.")
  const controls = Array.from({ length: 21 }, () => ({ do: "first", note: control.id, quest: 1 }))
  assert.equal(apply(p, [control], { steer: controls }, run()).length, 1)
  assert.ok(all("message").some(r => r.id.startsWith(`overflow-${control.id}-`) && r.text.includes("1–21 held")))
  assert.equal(reload(control).note, "open")
  const mixed = send("1. Verificar pesos.\n2. Revisar critérios.")
  const input = answer(mixed, mixed.text.split("\n"))
  const batch = checkpoint([mixed], input, id => id === mixed.id ? mixed : undefined, ++clock)
  const report = reconcile(p, batch, [
    { key: "1", note: mixed.id, label: "pesos", state: "reused", questId: quests[0]!.id },
    { key: "2", note: mixed.id, label: "critérios", state: "refused", reason: "Needs approval" },
  ], new Set())
  assert.match(report, /0 ready · 0 waiting · 1 reused/)
  assert.match(report, /Needs approval/)
  assert.equal(reload(mixed).note, "open")
  const more = Array.from({ length: 160 }, (_, i) => `Unfinished item ${i} ${"x".repeat(100)}`)
  const held = send("1. Gerar mapas.\n2. Colorir gráficos.")
  const incomplete = { ...answer(held, [], false), coverage: { complete: false, items: [], remaining: more } }
  apply(p, [held], incomplete, run())
  assert.ok(replies(held).length > 1)
  assert.ok(replies(held).every(r => r.text.length <= 8000))
  assert.ok(replies(held).map(r => r.text).join("").includes(more.at(-1)!))
  assert.deepEqual(reload(held).coverage?.remaining.filter(x => x.startsWith("Unfinished")), more)
  const long = "x".repeat(7999) + "𐐀".repeat(5000)
  assert.equal(replyParts(long).join(""), long)
  console.log("31 persisted, partial restart and replay, bounded retries, private malformed answers, inaccessible sources, mixed refusals and long receipts checked.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
