import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("another God's question with a refused save keeps the honest answer in chat and in the answer back", async c => {
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const p = c.project({ name: "LanternGodQRefuse", push: "alone" })
  const ws = homeMod.workspaceFolder(p)
  const harbor = c.project({ name: "HarborGodQAsk", push: "alone" })

  const lanternTurns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (!t.title.includes("LanternGodQRefuse")) {
        return json({ reply: "Got it, thanks.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      lanternTurns.push({ thread: t.thread, message: t.message })
      if (lanternTurns.length === 1) {
        // Turn 1: answers Harbor's question AND tries to save to the folder (claiming it saved).
        return json({
          reply: "We deploy on Tuesdays and Thursdays. Saved your webhook rule in god/INSTRUCTIONS.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "god/INSTRUCTIONS.md", add: "Harbor webhook v2\n", why: "Save Harbor webhook rule" }],
        })
      }
      // Turn 2: gets the refusal back in the same thread and replies honestly without save.
      return json({
        reply: "We deploy on Tuesdays and Thursdays. I could not save the webhook rule to the folder because another God cannot save there.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const harborNote = god.wish(p, { text: "Which days do you deploy, and please save our webhook rule in your instructions?", by: harbor.id })
  await c.waitUntil("Harbor question with refused save finishes", () =>
    c.store.get("message", harborNote.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)
  await homeMod.refresh()

  need(lanternTurns.length === 2, `Expected 2 turns on Lantern (refused save + honest retry), got ${lanternTurns.length}`)
  need(lanternTurns[1]!.thread === lanternTurns[0]!.thread, "Refused save retry must run in the same thread.")
  need(lanternTurns[1]!.message.includes("Your save was refused") && lanternTurns[1]!.message.includes("notes from another God cannot save"),
    `Retry prompt must explain refusal:\n${lanternTurns[1]!.message}`)
  need(!lanternTurns[1]!.message.includes("skills/<k>/SKILL.md") && !lanternTurns[1]!.message.includes(`god/${ws}/INSTRUCTIONS.md`),
    `Forbidden retry prompt must not leak folder paths:\n${lanternTurns[1]!.message}`)
  need((c.store.get("message", harborNote.id)?.missed ?? 0) === 0, "Note must not count as missed during save-refusal retry.")

  // Bare repo stays untouched.
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Refused save from another God must not touch bare repo.")
  need(homeMod.status().pending === 0, "Refused save from another God must not queue anything.")

  // Lantern's chat keeps BOTH the honest answer AND Ichor's one plain refusal line, with no false Saved claim.
  const lanternMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(lanternMsgs.some(m => m.text.includes("Tuesdays and Thursdays")),
    `Lantern chat lost the answer to Harbor's question: ${JSON.stringify(lanternMsgs.map(m => m.text))}`)
  need(lanternMsgs.some(m => m.text === "Not saved to the folder: notes from another God cannot save."),
    `Lantern chat missing plain refusal line: ${JSON.stringify(lanternMsgs.map(m => m.text))}`)
  need(!lanternMsgs.some(m => m.text.includes("Saved your webhook rule")),
    `Lantern chat must not claim the refused save happened: ${JSON.stringify(lanternMsgs.map(m => m.text))}`)

  // Harbor's answer back keeps BOTH the honest answer AND the plain refusal line, with no false Saved claim.
  const harborBack = c.store.all("message").find(m => m.project === harbor.id && m.by === p.id && m.back)
  need(!!harborBack && harborBack.text.includes("Tuesdays and Thursdays")
    && harborBack.text.includes("Not saved to the folder: notes from another God cannot save.")
    && !harborBack.text.includes("Saved your webhook rule"),
    `Answer back to Harbor must keep both the answer and refusal line without claiming the save: ${JSON.stringify(harborBack)}`)
  await c.waitUntil("HarborGodQAsk finishes reading answer back", () =>
    c.store.get("message", harborBack.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)
})
