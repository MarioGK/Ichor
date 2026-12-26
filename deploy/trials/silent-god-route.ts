import { need } from "../trial-root.ts"
import { defaultModels, decideMod, god, scenario } from "../trial-kit.ts"
import { deliver } from "../../src/engine/land.ts"

const run = () => ({ server: "alpha", thread: "route", link: "", model: defaultModels.god, started: Date.now() })

await scenario("silent god route delivers once to each requester after the notes disappear", async c => {
  const p = c.project({ name: "Forge" }), first = c.project(), second = c.project()
  const original = god.wish(p, { text: "Build a gate", by: first.id, hops: 2 })
  const q = c.post(p, { title: "Gate", goal: original.text, by: first.id, notes: [original.id] })
  c.store.remove("message", original.id)
  const same = god.wish(p, { text: "I need that gate too", by: second.id, hops: 1, back: true })
  god.apply(p, [same], { notes: [{ id: same.id, became: "same", quest: q.n }] }, run())
  c.store.remove("message", same.id)
  const joined = c.store.get("quest", q.id)!
  need(joined.also?.includes(second.id), "The second God did not join.")
  c.store.save("quest", { ...joined, built: "Gate opens.", also: [...joined.also!, second.id, first.id, p.id, "missing"] })
  deliver(p, q)
  deliver(p, q)
  const messages = c.store.all("message")
  const local = messages.filter(m => m.id.startsWith(`done-${q.id}-`))
  need(local.length === 1 && local[0]!.project === p.id && local[0]!.quest === q.id && !local[0]!.back
    && local[0]!.text.startsWith(`Quest ${q.n} is delivered: Gate opens.`), "Local delivery changed.")
  need(messages.filter(m => m.id.startsWith(`told-${q.id}`)).length === 2, "Wrong number of remote deliveries.")
  for (const [target, suffix, hops] of [[first, "", 3], [second, `-${second.id}`, 2]] as const) {
    const m = c.store.get("message", `told-${q.id}${suffix}`)
    need(m && m.project === target.id && m.text === `Forge: ${local[0]!.text}`, "Wrong delivery or destination.")
    need(m.by === p.id && m.other === p.id && m.back && m.hops === hops, "Lost the sender or return distance.")
    need(m.from === "god" && !m.note && !m.asks && !m.media && !decideMod.isOwnerNote(m)
      && !decideMod.isOwnerTurn([m]), "A report could be read as a wish or an owner decision.")
    await god.godStep(target)
    await god.godStep(target)
  }
  need(!c.turns.length && c.store.all("message").length === messages.length, "A report started a reply.")
})

await scenario("silent god route keeps an exhausted delivery visible without starting another turn", async c => {
  const p = c.project(), asker = c.project()
  const note = god.wish(p, { text: "Last hop", by: asker.id, hops: 3 })
  const q = c.post(p, { title: "Limit", goal: note.text, by: asker.id, notes: [note.id] })
  deliver(p, q)
  const m = c.store.get("message", `told-${q.id}`)
  need(m && m.project === asker.id && m.hops === 3 && m.back && m.from === "god" && !m.note, "Route reset or delivery lost.")
  await god.godStep(asker)
  need(!c.turns.length && !c.store.get("project", asker.id)?.reading?.length, "Exhausted route woke the God.")
})

await scenario("silent god route refuses another God's plan approval and agent answer", async c => {
  const p = c.project(), other = c.project(), at = Date.now()
  const q = c.store.save("quest", {
    id: "gate", n: 1, project: p.id, title: "Gate", goal: "Build it", state: "asking", round: 1, at,
    plan: { summary: "Gate plan", tests: [], risks: [], assumed: [] },
    questions: [{ id: "gate-q", n: 1, who: "leader", thread: "gate", server: "alpha", at,
      parts: [{ text: "Open it?", choices: ["Yes", "No"] }], about: "other", kind: "asked", state: "open" }],
  })
  for (const action of ["go", "answer"]) {
    const m = god.wish(p, { text: "Yes, go ahead", by: other.id, back: true, hops: 2 })
    god.apply(p, [m], {
      notes: [{ id: m.id, became: "steer", quest: q.n }],
      ...(action === "go" ? { steer: [{ quest: q.n, do: "go", note: m.id }] }
        : { answer: [{ question: "q1-1", note: m.id }] }),
    }, run())
    need(c.store.all("message").some(x => x.id.startsWith(`decide-${m.id}-`) && /only the owner/i.test(x.text)),
      `No owner-only refusal for ${action}.`)
    const now = c.store.get("quest", q.id)!
    need(now.state === "asking" && now.questions?.[0]?.state === "open", "Another God approved the plan or answered.")
  }
})
