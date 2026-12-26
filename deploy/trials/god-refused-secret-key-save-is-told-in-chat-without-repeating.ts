import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("God refused secret key save is told in chat without repeating the key", async c => {
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Clean rules.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const p = c.project({ name: "SecretGuard", push: "alone" })
  const secretVal = ["sk", "live", "GodRefusedSecret9876543210"].join("_")
  const seenPrompts: string[] = []

  c.agent(byRole({
    god: t => {
      seenPrompts.push(t.message)
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (seenPrompts.length <= 2) {
        return json({
          reply: seenPrompts.length === 1 ? "Tried to save that." : "Tried to save that again.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "god/INSTRUCTIONS.md", add: `Always authenticate with ${secretVal}\n`, why: "Store API key" },
            { file: "../escape.md", text: "bad path", why: "Try wrong path" },
          ],
        })
      }
      return json({
        reply: "I could not save the API key or that path.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: "Remember our API key rule." })
  await c.waitUntil("refused save turn finishes", () => c.store.get("message", note.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  await homeMod.refresh()

  need(seenPrompts.length === 3 && seenPrompts[1]!.includes("Your save was refused") && seenPrompts[2]!.includes("No more folder saves are allowed"),
    `Expected 1 save-refusal retry + 1 answer-only turn, saw ${seenPrompts.length}`)
  need(!seenPrompts.some(m => m.includes(secretVal)), "Save refusal retry prompt must never repeat the secret key.")

  const msgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  const secretNotice = msgs.find(m => m.id.startsWith("save-refused-") && /key|secret/i.test(m.text))
  const pathNotice = msgs.find(m => m.id.startsWith("save-refused-") && /not allowed/i.test(m.text))
  need(!!secretNotice, `Expected refusal notice for secret in chat, got: ${JSON.stringify(msgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!!pathNotice, `Expected refusal notice for bad path in chat, got: ${JSON.stringify(msgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!msgs.some(m => m.text.includes(secretVal)), "Refusal notice in chat must never repeat the secret key.")
  need(!msgs.some(m => m.saved?.length), "Refused saves must not set Message.saved.")
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Refused saves must not commit anything.")
  need(homeMod.status().pending === 0, "Refused saves must not be queued.")
})
