/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("owner and routine in one go get separate turns: owner saves to bare repo, routine cannot save", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-mix-hab", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "LanternMixHab", push: "alone" })
  const releaseSkill = "---\nname: release\ndescription: Release steps.\n---\nRun bun run check and push tag.\n"

  // Also leave a previously given-up routine note open: it must NOT be pulled into the owner's turn.
  const oldFailedHabit = god.wish(p, { text: "Old failed routine.", by: owner.id, habit: "hab-old" })
  c.store.save("message", { ...oldFailedHabit, missed: 3, state: "failed" })

  const promptsSeen: string[] = []
  c.agent(byRole({
    god: t => {
      promptsSeen.push(t.message)
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/gi)].map(m => m[1]!)
      if (promptsSeen.length === 1) {
        // Turn 1: Owner's note alone.
        return json({
          reply: "Saved in skills/release/SKILL.md.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          save: [{ file: "skills/release/SKILL.md", text: releaseSkill, why: "Save release skill" }],
        })
      }
      // Turn 2: Routine notes alone (delta turn in same thread).
      return json({
        reply: "Release queue checked; nothing pending.",
        asks: false,
        notes: tags.map(id => ({ id, became: "answer" })),
      })
    },
  }))

  // Owner note and routine note arrive in one go.
  const ownerNoteRaw = god.wish(p, { text: "Remember how we release: run bun run check and push tag.", by: owner.id })
  const ownerNote = c.store.save("message", { ...ownerNoteRaw, at: ownerNoteRaw.at - 10 })
  const habitNote = god.wish(p, { text: "Check weekly release queue.", by: owner.id, habit: "hab-weekly" })

  await c.waitUntil("owner and routine notes finished", () =>
    c.store.get("message", ownerNote.id)?.note === "done"
    && c.store.get("message", habitNote.id)?.note === "done"
    && !c.store.get("project", p.id)?.reading?.length
    && !!c.store.get("project", p.id)?.god?.ended)

  need(promptsSeen.length === 2, `Expected 2 separate turns, got ${promptsSeen.length}`)
  need(promptsSeen[0]!.includes(ownerNote.id.slice(-6))
    && !promptsSeen[0]!.includes(habitNote.id.slice(-6))
    && !promptsSeen[0]!.includes(oldFailedHabit.id.slice(-6)),
    `Turn 1 must contain only the owner's note (no active or given-up routine notes):\n${promptsSeen[0]}`)
  need(promptsSeen[0]!.includes("- folder:") && !promptsSeen[0]!.includes("may not save"),
    `Turn 1 (owner) must offer folder saving:\n${promptsSeen[0]}`)
  need(promptsSeen[1]!.includes(habitNote.id.slice(-6))
    && !promptsSeen[1]!.includes(ownerNote.id.slice(-6))
    && !promptsSeen[1]!.includes("- folder:")
    && promptsSeen[1]!.includes('Folder files only: this turn may not save files in the folder (routine notes cannot save). Plain lasting facts still go into "remember".'),
    `Turn 2 (routine delta turn) must not offer saving and must tell it cannot save:\n${promptsSeen[1]}`)

  const ownerReply = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${ownerNote.id}-`))
  need(!!ownerReply && ownerReply.text === "Saved in skills/release/SKILL.md." && ownerReply.saved?.[0]?.path === "skills/release/SKILL.md",
    `Expected owner reply claiming the real save: ${JSON.stringify(ownerReply)}`)
  await c.waitUntil("owner release skill pushed to bare repo", () =>
    homeMod.status().pending === 0 && c.store.get("message", ownerReply.id)?.saved?.[0]?.pushed === true)

  // Check bare repository contents.
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/release/SKILL.md"]) === releaseSkill, "Owner skill missing from bare repo.")

  // Check words in chat.
  const routineReply = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.text.includes("Release queue checked"))
  need(!!routineReply && !routineReply.saved, `Expected clean routine reply without saved: ${JSON.stringify(routineReply)}`)
})
