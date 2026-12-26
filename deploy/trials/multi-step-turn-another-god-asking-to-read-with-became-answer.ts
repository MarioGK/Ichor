import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: another God asking to read with became answer is told it cannot read, and repeated read emits plain line", async c => {
  const homeBare = seededHome({
    "god/INSTRUCTIONS.md": "Be visual.\n",
    "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy.\n---\nSECRET_DEPLOY_99\n",
  })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const p = c.project({ name: "MsLanternOtherGodRead", push: "alone" })
  const harbor = c.project({ name: "MsHarborAsker", push: "alone" })
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (t.title.includes("MsHarborAsker")) {
        return json({ reply: "Understood.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        // Turn 1: marks became=answer with an in-between reply AND asks to read!
        return json({ reply: "Let me check deploy skill.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/deploy/SKILL.md"] })
      }
      if (turns.length === 2) {
        // Turn 2: obeys and answers from what it has.
        return json({ reply: "We deploy via main branch checks.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      if (turns.length === 3) {
        // Note 2, turn 1: marks became=answer AND asks to read.
        return json({ reply: "Opening deploy skill.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/deploy/SKILL.md"] })
      }
      // Note 2, turn 2: STILL asks to read after being told it cannot!
      return json({ reply: "Still trying to open deploy skill.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/deploy/SKILL.md"] })
    },
  }))

  // Case A: obeys on turn 2 -> real answer in chat and answer-back, no in-between reply.
  const n1 = god.wish(p, { text: "How do you deploy?", by: harbor.id })
  await c.waitUntil("other God read+answer case A finishes", () =>
    c.store.get("message", n1.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)
  const back1 = c.store.all("message").find(m => m.project === harbor.id && m.by === p.id && m.back)
  need(!!back1 && back1.text === "We deploy via main branch checks.", `Expected clean answer back for case A: ${JSON.stringify(back1)}`)
  await c.waitUntil("Harbor reads back1", () => c.store.get("message", back1.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)
  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread && !turns[1]!.message.includes("SECRET_DEPLOY_99"),
    `Case A must refuse read in same thread without leaking file:\n${turns[1]?.message}`)
  const chatA = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(chatA.length === 1 && chatA[0]!.text === "We deploy via main branch checks.", `In-between reply leaked into chat: ${JSON.stringify(chatA.map(m => m.text))}`)

  // Case B: still asks to read after refusal -> suppresses in-between reply, posts one plain Could not read line!
  const n2 = god.wish(p, { text: "Check your deploy steps again.", by: harbor.id })
  await c.waitUntil("other God read refusal stubborn case B finishes", () =>
    c.store.get("message", n2.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)
  const chatB = c.store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(n2.id))
  need(chatB.some(m => m.id.startsWith(`read-failed-${n2.id}-`) && m.text.includes("Could not read from the folder")),
    `Expected plain Could not read line in chat: ${JSON.stringify(chatB.map(m => ({ id: m.id, text: m.text })))}`)
  need(!chatB.some(m => m.text.includes("Opening deploy skill") || m.text.includes("Still trying to open")),
    `In-between reply must never stand in chat: ${JSON.stringify(chatB.map(m => m.text))}`)
  const back2 = c.store.all("message").filter(m => m.project === harbor.id && m.by === p.id && m.back && m.id !== back1.id)[0]
  need(!!back2 && back2.text.includes("Could not read from the folder"), `Answer back must carry plain Could not read line: ${JSON.stringify(back2)}`)
  await c.waitUntil("Harbor reads back2", () => c.store.get("message", back2.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Other God reads must not touch bare repo.")
})
