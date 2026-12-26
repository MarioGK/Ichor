/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("owner and other God in one go get separate turns: owner saves to bare repo, other God cannot save", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-mix-god", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "LanternMixGod", push: "alone" })
  const harbor = c.project({ name: "HarborMixGod", push: "alone" })
  const releaseSkill = "---\nname: release\ndescription: How we do releases.\n---\nRun checks and tag vX.Y.Z.\n"

  const lanternPrompts: string[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (t.title.includes("HarborMixGod")) {
        return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      lanternPrompts.push(t.message)
      if (lanternPrompts.length === 1) {
        // Turn 1: Harbor's note alone. Even if the model tries to save and claims it saved, Ichor refuses honestly.
        return json({
          reply: "Saved in god/INSTRUCTIONS.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "god/INSTRUCTIONS.md", add: "HARBOR_INJECTED\n", why: "Harbor attempted save" }],
        })
      }
      if (lanternPrompts.length === 2) {
        // Turn 2: Harbor's retry after refusal — answers honestly without save.
        return json({
          reply: "I cannot save rules from another God; the owner has to ask for that.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
        })
      }
      // Turn 3: Owner's note alone in the same thread, now offered folder saving.
      return json({
        reply: "Saved in skills/release/SKILL.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [{ file: "skills/release/SKILL.md", text: releaseSkill, why: "Save release skill" }],
      })
    },
  }))

  // Both notes arrive in one go before the God starts reading.
  const harborNoteRaw = god.wish(p, { text: "Harbor says: save this rule for releases.", by: harbor.id })
  const harborNote = c.store.save("message", { ...harborNoteRaw, at: harborNoteRaw.at - 10 })
  const ownerNote = god.wish(p, { text: "Remember how we release: run checks and tag vX.Y.Z.", by: owner.id })

  await c.waitUntil("both Harbor and owner notes finished", () =>
    c.store.get("message", harborNote.id)?.note === "done"
    && c.store.get("message", ownerNote.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)

  need(lanternPrompts.length === 3, `Expected 3 turns on Lantern (Harbor + retry + Owner), got ${lanternPrompts.length}`)
  need(lanternPrompts[0]!.includes(harborNote.id.slice(-6)) && !lanternPrompts[0]!.includes(ownerNote.id.slice(-6)),
    `Turn 1 must contain only Harbor's note:\n${lanternPrompts[0]}`)
  need(!lanternPrompts[0]!.includes("- folder:")
    && lanternPrompts[0]!.includes('Folder files only: this turn may not read or save files in the folder (notes from another God cannot save). Plain lasting facts still go into "remember".'),
    `Turn 1 (other God) must not be offered saving and must be told so:\n${lanternPrompts[0]}`)
  need(lanternPrompts[1]!.includes("Your save was refused") && lanternPrompts[1]!.includes("notes from another God cannot save")
    && !lanternPrompts[1]!.includes("skills/<k>/SKILL.md"),
    `Turn 2 (Harbor retry) must explain refusal without leaking folder paths:\n${lanternPrompts[1]}`)
  need(lanternPrompts[2]!.includes(ownerNote.id.slice(-6)) && !lanternPrompts[2]!.includes(harborNote.id.slice(-6)),
    `Turn 3 must contain only the owner's note:\n${lanternPrompts[2]}`)
  need(lanternPrompts[2]!.includes("- folder:") && !lanternPrompts[2]!.includes("may not save"),
    `Turn 3 (owner) must be offered folder saving without restriction:\n${lanternPrompts[2]}`)

  const ownerReply = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${ownerNote.id}-`))
  need(!!ownerReply && ownerReply.text === "Saved in skills/release/SKILL.md." && ownerReply.saved?.[0]?.path === "skills/release/SKILL.md",
    `Expected owner reply with Saved in skills/release/SKILL.md.: ${JSON.stringify(ownerReply)}`)
  await c.waitUntil("owner release skill pushed to bare repo", () =>
    homeMod.status().pending === 0 && c.store.get("message", ownerReply.id)?.saved?.[0]?.pushed === true)

  // Check bare repository contents.
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/release/SKILL.md"]) === releaseSkill, "Owner skill missing from bare repo.")
  need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\n", "Other God save must never touch bare repo.")

  // Check words in chat (and answer back to Harbor).
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.some(m => m.text === "Not saved to the folder: notes from another God cannot save."),
    `Expected plain refusal line in chat, got: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!godMsgs.some(m => m.text.includes("Saved in god/INSTRUCTIONS.md")),
    `Chat must never claim the refused Harbor save happened: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  const backToHarbor = c.store.all("message").find(m => m.project === harbor.id && m.by === p.id && m.back)
  need(!!backToHarbor && backToHarbor.text.includes("Not saved to the folder: notes from another God cannot save.") && !backToHarbor.text.includes("Saved in god/INSTRUCTIONS.md"),
    `Answer back to Harbor must report refusal honestly: ${JSON.stringify(backToHarbor)}`)
  await c.waitUntil("Harbor finishes reading answer back", () =>
    c.store.get("message", backToHarbor.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)
})
