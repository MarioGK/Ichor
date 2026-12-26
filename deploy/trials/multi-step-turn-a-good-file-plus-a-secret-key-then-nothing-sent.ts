/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: a good file plus a secret key then nothing sent again saves only good file and reports Not saved without repeating key", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-good-key", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsGoodPlusKey", push: "alone" })
  const secretVal = ["sk", "live", "MsGoodFilePlusKey99887766"].join("_")
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Saved both files including your key.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "god/INSTRUCTIONS.md", add: "Show charts first.\n", why: "Add chart rule" },
            { file: "skills/auth/SKILL.md", text: `---\nname: auth\ndescription: Auth.\n---\nKey: ${secretVal}\n`, why: "Save auth key" },
          ],
        })
      }
      // Turn 2 sends NO save at all and replies honestly.
      return json({
        reply: "Saved the chart rule in god/INSTRUCTIONS.md. I did not save the API key.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: `Add chart rule to instructions and save key ${secretVal} in auth skill.`, by: owner.id })
  await c.waitUntil("good file + key finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.saved?.length === 1 && replyMsg.saved[0]!.path === "god/INSTRUCTIONS.md",
    `Expected reply with only god/INSTRUCTIONS.md saved: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("good file pushed alongside refused key", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(turns[1]!.message.includes("- Saved: god/INSTRUCTIONS.md") && !turns.some(t => t.message.includes(secretVal)),
    `Turn 2 must show already-saved file and never repeat the secret key:\n${turns[1]!.message}`)
  need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\nShow charts first.\n", "Good file missing from bare repo.")
  let hasAuth = false
  try { gitCmd(["--git-dir", homeBare, "show", "main:skills/auth/SKILL.md"]); hasAuth = true } catch {}
  need(!hasAuth, "Refused secret skill must not exist in bare repo.")
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.some(m => m.text.startsWith("Not saved (skills/auth/SKILL.md):") && /key or secret/i.test(m.text)),
    `Expected Not saved line for secret skill: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(!godMsgs.some(m => m.text.includes(secretVal)) && !godMsgs.some(m => m.text.includes("including your key")),
    `Chat must never repeat secret key or in-between reply: ${JSON.stringify(godMsgs.map(m => m.text))}`)
})
