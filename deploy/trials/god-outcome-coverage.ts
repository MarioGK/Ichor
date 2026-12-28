import assert from "node:assert/strict"
import { godOutcomes } from "../fixtures/god-outcomes.ts"
import { askMod, finishFakeThread, god, passCheck, rig, scenario, type ScenarioContext } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"

await scenario("ordinary outcome coverage", async c => {
  const { text, outcomes, answer } = godOutcomes()
  const groups = new Set(outcomes.map(o => o.group))
  assert.equal(text.length, 8423)
  assert.deepEqual([...text.matchAll(/^(\d+)\. /gm)].map(m => Number(m[1])), Array.from({ length: 17 }, (_, i) => i + 1))
  assert.equal(text.match(/^Grupo /gm)?.length, 6)
  assert.equal(groups.size, 6)
  assert.equal(outcomes.length, 19)
  assert.equal(new Set(outcomes.map(o => o.quote)).size, 19)
  for (let i = 1; i <= 17; i++) assert.equal(outcomes.filter(o => o.ticket === i).length, i === 6 || i === 7 ? 2 : 1)
  need([...groups].some(g => outcomes.filter(o => o.group === g).length > 5), "Missing oversized group")
  need(text.indexOf("\n17. ") > 8000 && !/@|https?:|\b\d{8,}\b/i.test(text), "Expected a synthetic tail past 8000")
  const p = c.project({ name: "Sementes" }, Object.fromEntries(outcomes.map(o => [o.key + ".txt", "seed\n"])))
  const owner = c.store.save("user", { id: "garden-owner", name: "Owner", role: "owner", email: "owner@test.invalid", at: 1 })
  const records = () => c.store.all("quest").filter(q => q.project === p.id)
  const first = () => records().find(q => q.title === outcomes[0]!.title)!
  const third = () => records().find(q => q.title === outcomes[2]!.title)!
  const seen = new Set<string>()
  const running = new Map<string, { thread: string; finish: () => string }>()
  const errors: string[] = []
  let prompt = "", sharedStarted = false
  const attempts: string[] = []
  const scope = (t: Turn, tier: "leader" | "party" | "judge") => {
    const o = outcomes.find(x => t.message.includes("Quest: " + x.title + "\n"))
    need(o, "Unexpected quest in " + t.title)
    if (t.model !== p.models[tier]) errors.push(tier + " used " + t.model)
    if (!t.message.includes(o.quote) || outcomes.some(x => x !== o && t.message.includes(x.quote)))
      errors.push(tier + " received incorrect scope for " + o.key)
    if (o.ticket === 3 && first().state !== "delivered") errors.push("Import ran before export delivered")
    seen.add(tier + o.key)
    return o
  }
  c.agent(byRole({
    god: t => {
      attempts.push(t.thread)
      if (attempts.length === 1) return { status: "running" }
      if (t.model !== p.models.god) errors.push("God used " + t.model)
      prompt = t.message
      rig.fullServers = true
      rig.syncServerLoads()
      return json(answer(note.id.slice(-6)))
    },
    leader: t => {
      const o = scope(t, "leader"), file = o.key + ".txt"
      return json({ summary: o.title, hard: 1, ask: false, tests: ["grep -qx done " + file],
        tasks: (o.ticket === 1 ? ["Prepare", "Finish"] : ["Finish"]).map((step, i) => ({
          n: i + 1, title: step + " " + o.key, role: "builder", brief: step + " " + file,
          done_means: step, files: [file], after: [],
          proof: [{ run: "grep -qx " + (step === "Prepare" ? "prepared" : "done") + " " + file, before: true }],
        })) })
    },
    builder: t => {
      const o = scope(t, "party"), file = o.key + ".txt"
      const prepare = t.title.includes("Prepare")
      const finish = () => {
        t.write(file, prepare ? "prepared\n" : o.ticket === 1 ? "prepared\ndone\n" : "done\n")
        t.ship(o.title)
        return json({ done: true, summary: o.title, result: o.title })
      }
      if (o.ticket === 1 && !prepare) {
        sharedStarted = true
        if (t.git("show", "HEAD:" + file) !== "prepared\n") errors.push("Shared edit lost predecessor")
      } else if (o.ticket <= 2) {
        // The fake CLI returns the thread ID only after this handler returns.
        running.set(o.key, { thread: t.thread, finish })
        return { status: "running" }
      }
      return finish()
    },
    check: passCheck,
    judge: t => {
      const o = scope(t, "judge")
      return json({ passed: true, built: o.title, evidence: ["P1"], findings: [] })
    },
  }))
  const note = god.wish(p, { by: owner.id, text })
  assert.equal(note.note, "open")
  assert.equal(note.text, text)
  assert.equal(records().length, 0)
  // A failed reply leaves a reusable thread. Lose the running thread after Ichor records its ID.
  const lost = await c.waitUntil("God starts reading the note", () => {
    const current = c.store.get("project", p.id)
    return current?.reading?.includes(note.id) ? current.god?.thread : undefined
  })
  assert.equal(lost, attempts[0])
  rig.deleteFakeThread(lost)
  await c.waitUntil("God receives the ordinary note", () => prompt)
  need(prompt.includes(outcomes.at(-1)!.quote), "God lost ticket 17 beyond character 8000")
  await c.waitUntil("God applies the inventory", () => c.store.get("message", note.id)?.note === "done" || records().length === 19)
  const qs = records()
  console.log(JSON.stringify({ characters: text.length, tickets: 17, last: text.indexOf("17. "), tailInPrompt: prompt.includes(outcomes.at(-1)!.quote), persisted: qs.length }))
  need(prompt.replaceAll("\n    ", "\n").includes(text), "God lost accepted text including ticket 17")
  assert.equal(attempts.length, 2)
  assert.notEqual(attempts[0], attempts[1])
  assert.equal(c.store.get("message", note.id)?.note, "done")
  assert.equal(qs.length, 19)
  assert.equal(new Set(qs.map(q => q.campaign?.id)).size, 6)
  for (const group of groups) {
    const members = qs.filter(q => q.campaign?.name === group)
    assert.equal(new Set(members.map(q => q.campaign!.id)).size, 1)
    assert.deepEqual(members.sort((a, b) => a.campaign!.order - b.campaign!.order).map(q => q.title),
      outcomes.filter(o => o.group === group).map(o => o.title))
  }
  for (const q of qs as Kept[]) {
    assert.equal(q.by, owner.id)
    assert.equal(q.wished, note.at)
    assert.deepEqual(q.notes, [note.id])
    const item = outcomes.find(o => o.title === q.title)!
    assert.equal(q.goal, item.quote)
    assert.deepEqual(q.words, [item.quote])
    need("sourceItems" in q, "Missing source attribution")
    assert.deepEqual(q.sourceItems, [{ note: note.id, key: item.key }])
    assert.deepEqual(q.after ?? [], q.id === third().id ? [first().n] : [])
  }
  // Baseline proof copies just the fixture and trial onto the old engine.
  const { coverageReadiness } = await import("../../src/engine/coverage-readiness.ts")
  need(qs.every(q => coverageReadiness(q) === "waiting"), "Full workers must prevent starts")
  const chat = c.store.all("message").filter(m => m.project === p.id && m.from === "god").map(m => m.text).join("\n")
  console.log(chat)
  const count = (label: string, n: number) => {
    const gap = "[^\\d\\n]{0,18}"
    need(new RegExp(`\\b${n}\\b${gap}(?:${label})|(?:${label})${gap}\\b${n}\\b`, "i").test(chat), "Missing " + label + " count")
  }
  count("created|persisted|saved|criadas?|salvas?", 19)
  count("ready|pront[ao]s?", 0)
  count("waiting|aguardando|espera", 19)
  if (!/no unresolved|none unresolved|nenhum.*pendente/i.test(chat)) count("unresolved|uncovered|pendentes?|sem cobertura", 0)
  need(!/optional|opcionais/i.test(chat), "Requested work was downgraded")
  const replay = () => god.apply(c.store.get("project", p.id)!, [c.store.get("message", note.id)!], answer(note.id.slice(-6)),
    { server: "beta-gods", thread: "repeat", link: "t3://repeat", model: p.models.god, started: Date.now() })
  replay()
  assert.deepEqual(records().map(q => q.id), qs.map(q => q.id))
  rig.fullServers = false
  rig.syncServerLoads()
  assert.equal(qs.filter(q => coverageReadiness(q) === "ready").length, 18)
  assert.equal(coverageReadiness(third()), "waiting")
  await c.waitUntil("overlapping independent builders and held import", () =>
    running.size === 2 && third().behind?.includes(first().n) && outcomes.slice(0, 2).every(o => {
      const task = c.tasks(qs.find(q => q.title === o.title)!.id)[0]
      return task?.state === "running" && !!task.run && task.run.thread === running.get(o.key)?.thread
    }))
  const tasks = c.tasks(first().id)
  assert.equal(sharedStarted, false)
  assert.equal(tasks[1]?.state, "waiting")
  need(tasks[1] && tasks[1].after.includes(1), "File contention did not order tasks")
  assert.deepEqual(tasks[1].held, [{ n: 1, file: outcomes[0]!.key + ".txt" }])
  assert.equal(coverageReadiness(first()), "ready")
  assert.equal(coverageReadiness(third()), "waiting")
  need(!third().leader && !c.tasks(third().id).length, "Dependent work started early")
  console.log(JSON.stringify({ concurrent: [...running.keys()], fileWait: tasks[1].after, dependency: third().behind }))
  for (const { thread, finish } of running.values()) finishFakeThread(thread, finish())
  await c.waitUntil("all campaign deliveries", () => records().every(q => q.state === "delivered"), 300_000)
  assert.deepEqual(errors, [])
  need(sharedStarted, "Second file edit never ran")
  for (const o of outcomes) {
    for (const tier of ["leader", "party", "judge"]) need(seen.has(tier + o.key), "Missing " + tier + " for " + o.key)
    assert.equal(c.mainFile(p, o.key + ".txt"), o.ticket === 1 ? "prepared\ndone\n" : "done\n")
  }
  replay()
  assert.equal(records().length, 19)
  await boundaries(c, owner.id, p)
  assert.equal(records().length, 19)
})

await scenario("ordinary outcome boundaries", async c => {
  const owner = c.store.save("user", { id: "garden-owner", name: "Owner", role: "owner", email: "owner@test.invalid", at: 1 })
  await boundaries(c, owner.id, c.project({ name: "Sementes" }))
})

async function boundaries(c: ScenarioContext, by: string, original: Project) {
  const { arrive, invitePerson, projectRole, removePerson } = await import("../../src/access.ts")
  const foreignIds = () => c.store.all("quest").filter(q => q.project === original.id).map(q => q.id)
  const originalIds = foreignIds()
  const me = { id: by, owner: true, session: "" }
  const guest = c.store.save("user", { id: "visitor", name: "Visitor", email: "guest@test.invalid", role: "guest", at: 2 })
  const member = { id: guest.id, owner: false, session: "" }
  const p = c.project({ name: "Estufa", members: [guest.id] })
  const records = () => c.store.all("quest").filter(q => q.project === p.id)
  const note = (text: string, author = by) => god.wish(p, { text, by: author })
  const run = () => ({ server: "beta-gods", thread: c.store.newId(), link: "t3://trial", model: p.models.god, started: Date.now() })
  function propose(id: string, quotes: string[], remaining: string[] = []) {
    const tag = id.slice(-6)
    const items = quotes.map((quote, i) => ({ key: "item" + i, note: tag, quote }))
    return { notes: [{ id: tag, became: "quest" }], asks: false, reply: "Estufa.",
      coverage: { items, complete: !remaining.length, remaining },
      quests: items.map(item => ({ title: item.quote, goal: item.quote, items: [item.key], notes: [tag] })) }
  }

  // Resume a truncated inventory from storage with a new run, including an already committed item.
  const a = "Contar vasos.", b = "Marcar girassóis."
  const partial = note(a + "\n" + b)
  god.apply(p, [partial], propose(partial.id, [a], [b]), run())
  const { settleNotes } = await import("../../src/god/notes.ts")
  settleNotes(c.store.get("project", p.id)!)
  const saved = c.store.get("message", partial.id)!
  const before = records()
  need(saved.note === "open", "Unfinished inventory was closed on recovery")
  need(before.length <= 1 && before.every(q => q.goal === a), "Invented work on partial reply")
  const report = c.store.all("message").filter(m => m.project === p.id && m.from === "god").map(m => m.text).join("\n")
  need(report.includes(b), "Unfinished item missing from chat: " + report)
  if (saved.note === "open" && saved.state === "failed") {
    const { orders } = await import("../../src/orders/note-retry.ts")
    orders["note.retry"]({ project: p.id, id: saved.id, retrySeq: saved.retrySeq ?? 0 }, me)
  }
  const resume = () => god.apply(c.store.get("project", p.id)!, [c.store.get("message", partial.id)!],
    propose(partial.id, [a, b]), run())
  resume()
  resume()
  assert.deepEqual(records().map(q => q.goal).sort(), [a, b].sort())
  assert.equal(c.store.get("message", partial.id)?.note, "done")
  need(before.every(q => records().some(r => r.id === q.id)), "Restart replaced an existing quest")

  const single = note("Uma única quest, não divida. Medir sombra. Mapear árvores.")
  const one = propose(single.id, ["Medir sombra.", "Mapear árvores."])
  one.quests = [{ title: "Mapa de sombra", goal: single.text, items: ["item0", "item1"], notes: [single.id.slice(-6)] }]
  god.apply(p, [single], one, run())
  assert.equal(records().length, 3)
  need(records().some(q => q.goal === single.text && !q.campaign), "Single request was split or lost scope")

  const unwanted = propose(single.id, ["Medir sombra.", "Mapear árvores."])
  god.apply(p, [c.store.get("message", single.id)!], unwanted, run())
  assert.equal(records().length, 3)

  const fake = note("Listar ferramentas.")
  god.apply(p, [fake], propose(fake.id, ["Comprar adubo."]), run())
  assert.equal(records().length, 3, "Unquoted proposal created work")
  const foreign = god.wish(original, { by, text: "Pintar portão." })
  const local = note("Revisar o jardim.")
  god.apply(p, [local], propose(foreign.id, [foreign.text]), run())
  assert.equal(records().length, 3, "Foreign proposal created work")
  assert.equal(c.store.get("message", foreign.id)?.note, "open")
  assert.deepEqual(foreignIds(), originalIds)

  const restore = () => {
    invitePerson(me, p.id, guest.email)
    arrive(member.id, guest.email)
    assert.equal(projectRole(member, p.id), "member")
    return c.store.get("project", p.id)!
  }
  assert.equal(projectRole(member, p.id), "member")
  const revoked = note("Catalogar mudas.", member.id)
  removePerson(me, p.id, member.id)
  assert.equal(projectRole(member, p.id), undefined)
  // The running turn still holds the project from before removal.
  const denied = propose(revoked.id, [revoked.text])
  assert.deepEqual(god.apply(p, [revoked], denied, run()).map(m => m.id), [revoked.id])
  assert.equal(records().length, 3, "Revoked member created an outcome")
  god.apply(p, [revoked], { notes: denied.notes, quests: [{ title: revoked.text, goal: revoked.text, notes: [revoked.id] }] }, run())
  assert.equal(records().length, 3, "Revoked member created a legacy quest")

  const active = restore()
  const items = ["Separar sementes.", "Medir umidade."]
  const batch = god.wish(active, { by: member.id, text: items.join("\n") })
  const stop = c.store.listen(change => {
    if (change.kind === "quest" && "doc" in change && change.doc.project === p.id && change.doc.by === member.id
      && projectRole(member, p.id)) removePerson(me, p.id, member.id)
  })
  try {
    god.apply(active, [batch], propose(batch.id, items), run())
  } finally {
    stop()
  }
  assert.equal(projectRole(member, p.id), undefined)
  assert.deepEqual(records().filter(q => q.by === member.id).map(q => [q.goal, q.sourceItems]),
    [[items[0], [{ note: batch.id, key: "item0" }]]])
  assert.equal(records().length, 4, "Only the authorized first outcome may persist")
  const unfinished = c.store.get("message", batch.id)!
  assert.equal(unfinished.note, "open")
  assert.equal(unfinished.coverage?.items.find(row => row.key === "item1")?.state, "refused")
  const shared = restore()
  for (const about of ["money", "delete"] as const) {
    const leader = run()
    const q = c.store.save("quest", { ...c.post(shared, { title: about, goal: about }), leader })
    const { question } = askMod.recordQuestion(q, { who: "leader", run: leader, kind: "asked", about, atRunCount: 1,
      parts: [{ text: about === "money" ? "Spend $50?" : "Delete all seeds?", choices: ["No", "Yes"] }] })
    const reply = god.wish(shared, { by: member.id, text: "Yes" })
    god.apply(shared, [reply], { answer: [{ question: `q${q.n}-1`, note: reply.id.slice(-6) }] }, run())
    const held = c.store.get("quest", q.id)!
    assert.equal(held.questions?.find(x => x.id === question.id)?.state, "open")
    const { coverageReadiness } = await import("../../src/engine/coverage-readiness.ts")
    assert.equal(coverageReadiness(held), "waiting")
  }

  const { planning } = await import("../../src/planning.ts")
  const id = "7".repeat(24), count = records().length
  await planning({ action: "send", id, version: 0, projects: [p.id], text: "Plano privado da estufa" }, me,
    async () => ({ phase: "review", text: "Revisar", proof: "Verificar inventário", briefs: [
      { project: p.id, title: "Inventário", goal: "Listar flores", proof: "Verificar lista", after: [] },
    ] }))
  await Bun.sleep(1)
  const draft = await planning({ action: "get", id }, me)
  assert.equal(draft.turns.at(-1)?.reply?.phase, "review")
  await assert.rejects(planning({ action: "get", id }, member))
  const start = { action: "start", id, version: draft.version, scopeKey: draft.scopeKey } as const
  await assert.rejects(planning(start, member))
  assert.equal(records().length, count)
  const started = await planning(start, me)
  assert.equal(started.quests?.length, 1)
  assert.equal(records().length, count + 1)
}
