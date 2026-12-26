import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("another God asking for a read is told in the same thread it cannot read and answers without missing", async c => {
  const homeBare = seededHome({
    "god/INSTRUCTIONS.md": "Be visual.\n",
    "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy steps.\n---\nTOP_SECRET_DEPLOY_STEP_42\n",
  })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const p = c.project({ name: "LanternReadRefuse", push: "alone" })
  const harbor = c.project({ name: "HarborReadAsk", push: "alone" })

  const lanternTurns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (t.title.includes("HarborReadAsk")) {
        return json({ reply: "Thanks.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      lanternTurns.push({ thread: t.thread, message: t.message })
      if (lanternTurns.length === 1) {
        // Turn 1: asks to read skills/deploy/SKILL.md while leaving Harbor's note open.
        return json({ reply: "", read: ["skills/deploy/SKILL.md"], notes: [] })
      }
      // Turn 2: receives read refusal in the SAME thread and answers from what it already has.
      return json({
        reply: "From my board here, deploys follow the main branch checks.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const harborNote = god.wish(p, { text: "How do you deploy changes?", by: harbor.id })
  await c.waitUntil("Harbor question answered after read refusal", () =>
    c.store.get("message", harborNote.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)
  await homeMod.refresh()

  need(lanternTurns.length === 2, `Expected 2 turns on Lantern (read request + read refusal follow-up), got ${lanternTurns.length}`)
  need(lanternTurns[1]!.thread === lanternTurns[0]!.thread, "Read refusal must be sent in the same thread.")
  need(!lanternTurns[0]!.message.includes("- folder:") && lanternTurns[0]!.message.includes("Folder files only: this turn may not read or save files in the folder"),
    `Turn 1 must not offer folder and must state restriction:\n${lanternTurns[0]!.message}`)
  need(lanternTurns[1]!.message.includes("You cannot read the folder in this turn (notes from another God cannot read the folder). Answer from what you already have"),
    `Turn 2 must tell the God it cannot read here and must answer from what it has:\n${lanternTurns[1]!.message}`)
  need(!lanternTurns[1]!.message.includes("TOP_SECRET_DEPLOY_STEP_42"),
    `Turn 2 must never leak unreadable skill contents:\n${lanternTurns[1]!.message}`)

  // Note must not have counted as missed!
  need((c.store.get("message", harborNote.id)?.missed ?? 0) === 0,
    `Harbor note must not count as missed during read refusal, got missed=${c.store.get("message", harborNote.id)?.missed}`)

  // Bare repo stays untouched.
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Read refusal must not commit to bare repo.")

  // Check words in chat (both Lantern's chat and the answer back to Harbor).
  const lanternReply = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${harborNote.id}-`))
  need(!!lanternReply && lanternReply.text === "From my board here, deploys follow the main branch checks.",
    `Expected Lantern reply in chat: ${JSON.stringify(lanternReply)}`)
  need(!c.store.all("message").some(m => m.project === p.id && m.text.includes("could not deal with this message")),
    "Harbor question must not be given up as missed.")
  const harborBack = c.store.all("message").find(m => m.project === harbor.id && m.by === p.id && m.back)
  need(!!harborBack && harborBack.text === "From my board here, deploys follow the main branch checks.",
    `Expected answer sent back to Harbor: ${JSON.stringify(harborBack)}`)
  await c.waitUntil("HarborReadAsk finishes reading answer back", () =>
    c.store.get("message", harborBack.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)
})
