/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("only a routine that wants to save is not offered saving, reply never claims a save, and bare repo stays untouched", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const owner = c.store.save("user", { id: "owner-hab-only", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "RoutineSaveOnly", push: "alone" })

  const seenPrompts: string[] = []
  c.agent(byRole({
    god: t => {
      seenPrompts.push(t.message)
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      // Even though saving was not offered and forbidden, the model tries to save and claims it saved.
      return json({
        reply: seenPrompts.length === 1 ? "Saved in skills/nightly/SKILL.md." : "Still saved in skills/nightly/SKILL.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [{ file: "skills/nightly/SKILL.md", text: "---\nname: nightly\ndescription: Nightly check.\n---\nCheck logs.\n", why: "Save nightly skill" }],
      })
    },
  }))

  const habitNote = god.wish(p, { text: "Remember how we check nightly logs and save it as a skill.", by: owner.id, habit: "hab-nightly" })
  // Drive Turn 1 start, Turn 1 read (-> refusal retry Turn 2), Turn 2 read (stubborn save -> reply stripped, note stays open).
  for (let step = 0; step < 3; step++) await god.godStep(c.store.get("project", p.id)!)
  await homeMod.refresh()

  const afterHabit = c.store.get("message", habitNote.id)!
  need(afterHabit.note === "open" && (afterHabit.missed ?? 0) === 1 && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended,
    `Stubborn routine save whose reply was stripped must stay open (never closed as answered): ${JSON.stringify(afterHabit)}`)
  c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined })

  need(seenPrompts.length === 2, `Expected 2 turns (attempt + 1 refusal retry), got ${seenPrompts.length}`)
  need(!seenPrompts[0]!.includes("- folder:"), `Routine first turn must not be offered folder saving:\n${seenPrompts[0]}`)
  need(seenPrompts[0]!.includes('Folder files only: this turn may not save files in the folder (routine notes cannot save). Plain lasting facts still go into "remember".')
    && seenPrompts[0]!.includes("answer that the owner must ask for it, not by posting a quest."),
    `Routine first turn must be told it may not save files, remember still works, and not to post a quest:\n${seenPrompts[0]}`)
  need(seenPrompts[1]!.includes("Your save was refused") && seenPrompts[1]!.includes("routine notes cannot save"),
    `Routine retry prompt must explain refusal:\n${seenPrompts[1]}`)

  // Check bare repository is completely untouched.
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Routine save must not commit to bare repo.")
  need(homeMod.status().pending === 0, "Routine save must not queue anything.")

  // Check words in chat: no false Saved claim, one plain line saying not saved and why.
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.some(m => m.text === "Not saved to the folder: routine notes cannot save."),
    `Expected plain refusal line in chat, got: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
  need(!godMsgs.some(m => m.text.includes("Saved in")),
    `Chat must never claim the refused routine save happened: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(!godMsgs.some(m => m.saved?.length), "Refused routine save must never attach Message.saved.")
})
