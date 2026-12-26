/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("multi-step turn: reads used up tells God to answer from what it has, and still asking to read emits plain line", async c => {
  const homeBare = makeBareRepo({
    "god/INSTRUCTIONS.md": "Rule A.\n",
    "skills/one/SKILL.md": "---\nname: one\ndescription: Skill one.\n---\nFact one.\n",
    "skills/two/SKILL.md": "---\nname: two\ndescription: Skill two.\n---\nFact two.\n",
  })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-usedup", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsReadsUsedUp", push: "alone" })
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      // Note 1: read 1, read 2, read 3 (used up) -> turn 4 obeys and answers from what it has!
      if (turns.length === 1) return json({ reply: "Opening one.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/one/SKILL.md"] })
      if (turns.length === 2) return json({ reply: "Opening two.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/two/SKILL.md"] })
      if (turns.length === 3) return json({ reply: "Opening instructions.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["god/INSTRUCTIONS.md"] })
      if (turns.length === 4) return json({ reply: "From the two skills: Fact one and Fact two.", asks: false, notes: [{ id: tag, became: "answer" }] })
      // Note 2: read 1, read 2, read 3 (used up), read 4 (still asks!) -> plain Could not read line, no in-between reply!
      return json({ reply: `Still opening another file (step ${turns.length}).`, asks: false, notes: [{ id: tag, became: "answer" }], read: [turns.length % 2 ? "skills/one/SKILL.md" : "skills/two/SKILL.md"] })
    },
  }))

  const turnsLen = () => turns.length
  // Case A: obeys after reads-used-up warning.
  const n1 = god.wish(p, { text: "Summarize skills one and two.", by: owner.id })
  await c.waitUntil("reads used up case A finishes", () =>
    c.store.get("message", n1.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)
  need(turnsLen() === 4 && turns.every(t => t.thread === turns[0]!.thread), `Expected 4 turns in same thread, got ${turnsLen()}`)
  need(turns[3]!.message.includes("No more folder reads are left for these notes") && !turns[3]!.message.includes("Rule A."),
    `Turn 4 must tell God reads are used up without reading a 3rd file:\n${turns[3]!.message}`)
  const msgs1 = c.store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(n1.id))
  need(msgs1.length === 1 && msgs1[0]!.text === "From the two skills: Fact one and Fact two.",
    `Expected only final answer for case A: ${JSON.stringify(msgs1.map(m => m.text))}`)

  // Case B: STILL asks to read after reads-used-up warning -> plain Could not read line, in-between reply suppressed!
  const n2 = god.wish(p, { text: "Read everything forever.", by: owner.id })
  await c.waitUntil("reads used up case B finishes", () =>
    c.store.get("message", n2.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)
  need(turnsLen() === 8, `Expected 4 more turns for case B (total 8), got ${turnsLen()}`)
  const msgs2 = c.store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(n2.id))
  need(msgs2.some(m => m.id.startsWith(`read-failed-${n2.id}-`) && m.text.includes("Could not read from the folder")),
    `Expected plain Could not read line for case B: ${JSON.stringify(msgs2.map(m => ({ id: m.id, text: m.text })))}`)
  need(!msgs2.some(m => m.text.includes("Still opening another file")),
    `In-between reply must never stand in chat: ${JSON.stringify(msgs2.map(m => m.text))}`)
})
