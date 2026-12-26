/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("refused save with bad path then corrected saves corrected file with no Not saved line", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-bad-path-fixed", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "BadPathThenCorrected", push: "alone" })
  const releaseSkill = "---\nname: release\ndescription: How we release safely.\n---\nRun checks and tag vX.Y.Z.\n"

  const turnsSeen: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turnsSeen.push({ thread: t.thread, message: t.message })
      if (turnsSeen.length === 1) {
        return json({
          reply: "Saved in docs/release.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "docs/release.md", text: "Run checks and tag vX.Y.Z.\n", why: "Save release guide" }],
        })
      }
      // Second answer corrects the bad path to a valid skill path and saves it.
      return json({
        reply: "Saved in skills/release/SKILL.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [{ file: "skills/release/SKILL.md", text: releaseSkill, why: "Save release skill" }],
      })
    },
  }))

  const note = god.wish(p, { text: "Remember how we release: run checks and tag vX.Y.Z.", by: owner.id })
  await c.waitUntil("bad path corrected finishes", () =>
    c.store.get("message", note.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.text === "Saved in skills/release/SKILL.md." && replyMsg.saved?.[0]?.path === "skills/release/SKILL.md",
    `Expected reply claiming the corrected save: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("corrected release skill pushed to bare repo", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turnsSeen.length === 2 && turnsSeen[1]!.thread === turnsSeen[0]!.thread, `Expected 2 turns in same thread, got ${turnsSeen.length}`)

  // Bare repository has the corrected skill and NOT the bad path.
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/release/SKILL.md"]) === releaseSkill,
    "Corrected skill missing from bare repo.")
  let hasBadFile = false
  try { gitCmd(["--git-dir", homeBare, "show", "main:docs/release.md"]); hasBadFile = true } catch {}
  need(!hasBadFile, "docs/release.md must not exist in bare repo.")

  // Chat has NO 'Not saved' line anywhere.
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(!godMsgs.some(m => m.text.includes("Not saved")),
    `Corrected save must show no Not saved line in chat, got: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
})
