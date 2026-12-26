import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("an owner's question beside a refused secret key keeps the honest answer in chat without repeating the key", async c => {
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Clean rules.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const owner = c.store.save("user", { id: "owner-key-q", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "OwnerKeyBesideQ", push: "alone" })
  const secretVal = ["sk", "live", "OwnerBesideQuestionKey7654321"].join("_")

  const turnsSeen: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (!t.title.includes("OwnerKeyBesideQ")) {
        return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      turnsSeen.push({ thread: t.thread, message: t.message })
      if (turnsSeen.length === 1) {
        // Turn 1: answers the owner's question AND tries to save the secret key.
        return json({
          reply: "Production deploys run on Tuesdays and Thursdays. Saved your API key in god/INSTRUCTIONS.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "god/INSTRUCTIONS.md", add: `API key: ${secretVal}\n`, why: "Store API key" }],
        })
      }
      // Turn 2: receives the refusal without the key and replies honestly without save.
      return json({
        reply: "Production deploys run on Tuesdays and Thursdays. I did not save the API key because the folder never stores secrets.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: `Which days do we deploy? Also save our key ${secretVal} in god/INSTRUCTIONS.md.`, by: owner.id })
  await c.waitUntil("owner question beside key finishes", () =>
    c.store.get("message", note.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)
  await homeMod.refresh()

  need(turnsSeen.length === 2, `Expected 2 turns (secret refusal + honest retry), got ${turnsSeen.length}`)
  need(turnsSeen[1]!.thread === turnsSeen[0]!.thread, "Secret refusal retry must run in the same thread.")
  need(turnsSeen[1]!.message.includes("Your save was refused") && /key or secret/i.test(turnsSeen[1]!.message),
    `Retry prompt must explain secret refusal:\n${turnsSeen[1]!.message}`)
  need(!turnsSeen.some(t => t.message.includes(secretVal)), "No prompt may ever repeat the secret key.")
  need((c.store.get("message", note.id)?.missed ?? 0) === 0, "Note must not count as missed during secret-refusal retry.")

  // Bare repo stays untouched.
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Refused key save must not touch bare repo.")
  need(homeMod.status().pending === 0, "Refused key save must not queue anything.")

  // Chat keeps BOTH the honest answer AND Ichor's plain refusal line, without repeating the key or claiming the save.
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.some(m => m.text.includes("Tuesdays and Thursdays")),
    `Chat lost the owner's answer beside a refused key: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(godMsgs.some(m => m.id.startsWith("save-refused-") && /key or secret/i.test(m.text)),
    `Chat missing plain refusal line for secret: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!godMsgs.some(m => m.text.includes(secretVal)), "Chat must never repeat the secret key.")
  need(!godMsgs.some(m => m.text.includes("Saved your API key")),
    `Chat must not claim the refused key was saved: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(!godMsgs.some(m => m.saved?.length), "Refused key save must never set Message.saved.")
})
