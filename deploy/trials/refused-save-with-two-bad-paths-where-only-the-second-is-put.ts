/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("refused save with two bad paths where only the second is put right reports the first as Not saved", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-two-bad-paths", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "TwoBadPathsFixSecond", push: "alone" })
  const betaSkill = "---\nname: beta\ndescription: How we check beta.\n---\nBeta steps: check logs and error rates.\n"
  const turns: { thread: string; message: string }[] = []

  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Saved alpha and beta.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "docs/alpha.md", text: "Alpha steps: check metrics.\n", why: "Save alpha guide" },
            { file: "docs/beta.md", text: "Beta steps: check logs and error rates.\n", why: "Save beta guide" },
          ],
        })
      }
      // Turn 2 puts ONLY the second file right (skills/beta/SKILL.md) and leaves alpha unsaved.
      return json({
        reply: "Saved beta in skills/beta/SKILL.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [
          { file: "skills/beta/SKILL.md", text: betaSkill, why: "Save beta skill" },
        ],
      })
    },
  }))

  const note = god.wish(p, { text: "Save our alpha and beta checklists.", by: owner.id })
  await c.waitUntil("two bad paths fix second finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.saved?.length === 1 && replyMsg.saved[0]!.path === "skills/beta/SKILL.md",
    `Expected reply with only skills/beta/SKILL.md saved: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("beta skill pushed", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/beta/SKILL.md"]) === betaSkill, "skills/beta/SKILL.md missing from bare repo.")
  for (const bad of ["docs/alpha.md", "docs/beta.md"]) {
    let exists = false
    try { gitCmd(["--git-dir", homeBare, "show", `main:${bad}`]); exists = true } catch {}
    need(!exists, `${bad} must not exist in bare repo.`)
  }

  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.some(m => m.text === 'Not saved (docs/alpha.md): Path "docs/alpha.md" is not allowed in the God\'s folder.'),
    `Expected Not saved line for docs/alpha.md: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(!godMsgs.some(m => m.text.includes("Not saved (docs/beta.md)")),
    `Corrected docs/beta.md must NOT show Not saved: ${JSON.stringify(godMsgs.map(m => m.text))}`)
})
