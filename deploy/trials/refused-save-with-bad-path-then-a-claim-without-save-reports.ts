import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("refused save with bad path then a claim without save reports Not saved in chat and leaves bare repo untouched", async c => {
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const owner = c.store.save("user", { id: "owner-bad-path", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "BadPathClaimNoSave", push: "alone" })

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
          save: [{ file: "docs/release.md", text: "Run checks and tag.\n", why: "Save release guide" }],
        })
      }
      // Second answer drops the save but still claims it saved docs/release.md.
      return json({
        reply: "Saved in docs/release.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: "Remember our release steps.", by: owner.id })
  await c.waitUntil("bad path claim without save finishes", () =>
    c.store.get("message", note.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)
  await homeMod.refresh()

  need(turnsSeen.length === 2 && turnsSeen[1]!.thread === turnsSeen[0]!.thread, `Expected 2 turns in same thread, got ${turnsSeen.length}`)
  need(turnsSeen[1]!.message.includes("Your save was refused") && turnsSeen[1]!.message.includes("docs/release.md"),
    `Retry prompt must explain bad path refusal:\n${turnsSeen[1]!.message}`)

  // Bare repository stays completely untouched.
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Bad path must not commit to bare repo.")
  need(homeMod.status().pending === 0, "Bad path must not leave pending saves.")
  let hasBadFile = false
  try { gitCmd(["--git-dir", homeBare, "show", "main:docs/release.md"]); hasBadFile = true } catch {}
  need(!hasBadFile, "docs/release.md must not exist in bare repo.")

  // Chat has the second answer followed by the plain Not saved (path): reason line, and no Message.saved.
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god").sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const replyIdx = godMsgs.findIndex(m => m.id.startsWith(`reply-${note.id}-`))
  const notSavedIdx = godMsgs.findIndex(m => m.text === 'Not saved (docs/release.md): Path "docs/release.md" is not allowed in the God\'s folder.')
  need(replyIdx >= 0 && notSavedIdx > replyIdx,
    `Expected plain Not saved line after second answer, got: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!godMsgs.some(m => m.saved?.length), "Claim without save must never set Message.saved.")
})
