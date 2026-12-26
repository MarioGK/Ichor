/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: one good and one bad path then only the corrected file saves both with no Not saved line", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-good-bad-fix", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsGoodBadThenOnlyFix", push: "alone" })
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD.\n"
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Saved both.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "god/INSTRUCTIONS.md", add: "Keep tables compact.\n", why: "Add compact table rule" },
            { file: "docs/release.md", text: "Tag rel-YYYY.MM.DD.\n", why: "Save release guide" },
          ],
        })
      }
      // Turn 2 sends ONLY the corrected skill (does not repeat god/INSTRUCTIONS.md).
      return json({
        reply: "Saved god/INSTRUCTIONS.md and skills/release/SKILL.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [
          { file: "skills/release/SKILL.md", text: releaseSkill, why: "Save release skill" },
        ],
      })
    },
  }))

  const note = god.wish(p, { text: "Add compact tables rule and save release skill.", by: owner.id })
  await c.waitUntil("good+bad then only corrected finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.saved?.length === 2, `Expected both saved files on final reply: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("both files pushed", () =>
    homeMod.status().pending === 0 && (c.store.get("message", replyMsg.id)?.saved?.every(s => s.pushed) ?? false))

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(turns[1]!.message.includes("- Saved: god/INSTRUCTIONS.md") && turns[1]!.message.includes("docs/release.md"),
    `Turn 2 must tell God god/INSTRUCTIONS.md is already saved and docs/release.md was refused:\n${turns[1]!.message}`)
  need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\nKeep tables compact.\n", "Good file missing or duplicated in bare repo.")
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/release/SKILL.md"]) === releaseSkill, "Corrected skill missing from bare repo.")
  let hasBad = false
  try { gitCmd(["--git-dir", homeBare, "show", "main:docs/release.md"]); hasBad = true } catch {}
  need(!hasBad, "Bad path docs/release.md must not exist in bare repo.")
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.length === 1 && !godMsgs.some(m => m.text.includes("Not saved")),
    `Fixed save must emit no Not saved line and no in-between reply: ${JSON.stringify(godMsgs.map(m => m.text))}`)
})
