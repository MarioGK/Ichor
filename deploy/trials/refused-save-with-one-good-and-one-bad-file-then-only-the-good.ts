/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("refused save with one good and one bad file then only the good one saves good file and reports Not saved for bad file", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-one-good-one-bad", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "OneGoodOneBadThenOnlyGood", push: "alone" })

  const turnsSeen: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turnsSeen.push({ thread: t.thread, message: t.message })
      if (turnsSeen.length === 1) {
        return json({
          reply: "Saved both files.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "god/INSTRUCTIONS.md", add: "Use short tables.\n", why: "Add table rule" },
            { file: "docs/release.md", text: "Run checks and tag.\n", why: "Save release guide" },
          ],
        })
      }
      // Second answer saves ONLY the good file, omits the refused file, and still claims "Saved both files."
      return json({
        reply: "Saved both files.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [
          { file: "god/INSTRUCTIONS.md", add: "Use short tables.\n", why: "Add table rule" },
        ],
      })
    },
  }))

  const note = god.wish(p, { text: "Add the short tables rule and save our release guide.", by: owner.id })
  await c.waitUntil("one good one bad finishes", () =>
    c.store.get("message", note.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.saved?.length === 1 && replyMsg.saved[0]!.path === "god/INSTRUCTIONS.md",
    `Expected reply with only god/INSTRUCTIONS.md in saved: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("good file pushed to bare repo", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turnsSeen.length === 2 && turnsSeen[1]!.thread === turnsSeen[0]!.thread, `Expected 2 turns in same thread, got ${turnsSeen.length}`)

  // Bare repository has ONLY the good file's update; bad file does not exist.
  need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\nUse short tables.\n",
    "Good file update missing from bare repo.")
  let hasBadFile = false
  try { gitCmd(["--git-dir", homeBare, "show", "main:docs/release.md"]); hasBadFile = true } catch {}
  need(!hasBadFile, "docs/release.md must not exist in bare repo.")

  // Chat has the reply AND the plain Not saved line for docs/release.md, and NO Not saved line for god/INSTRUCTIONS.md.
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god").sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const replyIdx = godMsgs.findIndex(m => m.id === replyMsg.id)
  const notSavedBadIdx = godMsgs.findIndex(m => m.text === 'Not saved (docs/release.md): Path "docs/release.md" is not allowed in the God\'s folder.')
  need(replyIdx >= 0 && notSavedBadIdx > replyIdx,
    `Expected plain Not saved line for docs/release.md after reply, got: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!godMsgs.some(m => m.text.includes("Not saved (god/INSTRUCTIONS.md)")),
    `Must not emit Not saved for the saved file god/INSTRUCTIONS.md: ${JSON.stringify(godMsgs.map(m => m.text))}`)
})
