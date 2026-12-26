/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

// --- Quest 11 Task 4: The really small prompt, and the God uses its folder ---

await scenario("God saves an instruction and a skill and the bare repository has them", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Always be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const p = c.project({ name: "ReleaseLab", push: "alone" })
  const ws = homeMod.workspaceFolder(p)
  const skillText = "---\nname: release\ndescription: Tag and verify a production release.\n---\nRun checks, tag vX.Y.Z, and verify /health.\n"
  let firstPrompt = ""

  c.agent(byRole({
    god: [
      t => {
        firstPrompt = t.message
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: `Saved release steps in skills/release/SKILL.md and added a workspace instruction in god/${ws}/INSTRUCTIONS.md.`,
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: `god/${ws}/INSTRUCTIONS.md`, add: "Use short tables for release checklists.\n", why: "Remember workspace release style" },
            { file: "skills/release/SKILL.md", text: skillText, why: "Add release skill" },
          ],
          // Duplicate of saved skill text must NOT also be stored in DB memory; plain fact stays in DB memory.
          remember: ["Run checks, tag vX.Y.Z, and verify /health.", "Production deploys happen on Tuesdays."],
        })
      },
      t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Routine check ran.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: `god/${ws}/INSTRUCTIONS.md`, add: "ROUTINE_MUST_NOT_SAVE\n", why: "Illegal routine save" }],
        })
      },
      t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Routine check ran; I cannot save to the folder from a routine.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
        })
      },
    ],
  }))

  const note = god.wish(p, { text: "Remember how we do releases: run checks, tag vX.Y.Z, verify /health. Also use tables for release checklists." })
  await c.waitUntil("God save turn finishes", () => c.store.get("message", note.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(firstPrompt.includes("Always be visual.") && firstPrompt.includes(`folder ${ws}`), `First turn missing folder instructions or slug:\n${firstPrompt}`)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(replyMsg && replyMsg.saved?.length === 2, `Expected Message.saved with 2 entries, got: ${JSON.stringify(replyMsg)}`)
  need(replyMsg.saved[0]!.path === `god/${ws}/INSTRUCTIONS.md` && replyMsg.saved[1]!.path === "skills/release/SKILL.md", `Unexpected saved paths: ${JSON.stringify(replyMsg.saved)}`)

  // Wait for homeTick() to push both saves and mark Message.saved entries as pushed.
  await c.waitUntil("saves pushed to bare repo", () => {
    const m = c.store.get("message", replyMsg.id)
    return homeMod.status().pending === 0 && m?.saved?.every(s => s.pushed === true)
  })

  const wsInst = gitCmd(["--git-dir", homeBare, "show", `main:god/${ws}/INSTRUCTIONS.md`])
  const savedSkill = gitCmd(["--git-dir", homeBare, "show", "main:skills/release/SKILL.md"])
  need(wsInst === "Use short tables for release checklists.\n", `Unexpected workspace instruction in bare repo: ${wsInst}`)
  need(savedSkill === skillText, `Unexpected skill in bare repo: ${savedSkill}`)

  // One truth: duplicate of saved skill was NOT stored in DB memory; plain fact stayed in DB memory.
  const mem = c.store.get("project", p.id)?.memory ?? []
  need(mem.some(m => m.text.includes("Tuesdays")) && !mem.some(m => m.text.includes("tag vX.Y.Z")), `Expected only plain fact in DB memory, got: ${JSON.stringify(mem)}`)

  // Replaying apply() with the same turn/run (crash recovery) must not make a duplicate commit.
  const commitsBefore = Number(gitCmd(["--git-dir", homeBare, "rev-list", "--count", "main"]).trim())
  const run = c.store.get("project", p.id)!.god!
  god.apply(c.store.get("project", p.id)!, [note], {
    reply: replyMsg.text,
    notes: [{ id: note.id.slice(-6), became: "answer" }],
    save: [{ file: "skills/release/SKILL.md", text: skillText, why: "Add release skill" }],
  }, run)
  await homeMod.refresh()
  const commitsAfter = Number(gitCmd(["--git-dir", homeBare, "rev-list", "--count", "main"]).trim())
  need(commitsAfter === commitsBefore, `Crash replay created a duplicate commit: ${commitsBefore} -> ${commitsAfter}`)

  // A routine-origin note must NOT be allowed to save.
  const habitNote = god.wish(p, { text: "Check release checklist", habit: "hab-1" })
  await c.waitUntil("habit note turn finishes", () => c.store.get("message", habitNote.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  await homeMod.refresh()
  const wsInstAfter = gitCmd(["--git-dir", homeBare, "show", `main:god/${ws}/INSTRUCTIONS.md`])
  need(!wsInstAfter.includes("ROUTINE_MUST_NOT_SAVE"), "Routine-origin message was allowed to save to the folder.")
})
