/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("God maps stray skill path, retries refused save, honors named Leader, and remembers an owner's fact in a shared chat", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Always be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const p = c.project({ name: "RepairLab", push: "alone" })
  const ws = homeMod.workspaceFolder(p)
  const owner = c.store.save("user", { id: "owner-rep-1", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const guestUser = c.store.save("user", { id: "guest-rep-1", name: "Sam", email: "sam@test.invalid", role: "guest", at: Date.now() })
  c.store.savePeople(p.id, [guestUser.id], [])
  const tobias = c.store.save("leader", { id: "lead-rep-tobias", project: p.id, name: "Tobias", field: "Emails", avatar: 2, xp: 50, level: 2, delivered: 1, memory: [], skills: [], at: Date.now() - 1000 })
  c.store.save("project", {
    ...c.store.get("project", p.id)!,
    memory: [{ id: "m-existing", text: "SECRET_EXISTING_MEMORY", from: "the owner", at: Date.now() - 1000 }],
  })

  const skillDeploy = "---\nname: deploy\ndescription: How we deploy.\n---\nRun checks and push tag.\n"
  const skillRollbackBad = "---\nname: wrong-name\ndescription: Rollback steps.\n---\nRestore snapshot.\n"
  const skillRollbackGood = "---\nname: rollback\ndescription: Rollback steps.\n---\nRestore snapshot.\n"
  const promptsSeen: string[] = []

  c.agent(byRole({
    god: [
      // 1. Stray god/<ws>/skills/deploy/SKILL.md -> mapped to skills/deploy/SKILL.md cleanly!
      t => {
        promptsSeen.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: `Saved in god/${ws}/skills/deploy/SKILL.md.`,
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: `god/${ws}/skills/deploy/SKILL.md`, text: skillDeploy, why: "Add deploy skill" }],
        })
      },
      // 2a. Bad front matter -> refused BEFORE apply(), sent back to God for retry (no premature Saved reply!).
      t => {
        promptsSeen.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Saved in skills/rollback/SKILL.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "skills/rollback/SKILL.md", text: skillRollbackBad, why: "Add rollback skill" }],
        })
      },
      // 2b. God receives refusal and fixes name: rollback -> succeeds on retry!
      t => {
        promptsSeen.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Saved in skills/rollback/SKILL.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "skills/rollback/SKILL.md", text: skillRollbackGood, why: "Add rollback skill" }],
        })
      },
      // 3. Named Leader: Give this one to Tobias (unrelated to Emails field!).
      t => {
        promptsSeen.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Posted quest for Tobias.",
          asks: false,
          notes: [{ id: tag, became: "quest" }],
          quests: [{ title: "Sidebar collapse shortcut", goal: "Add keyboard shortcut to collapse sidebar", notes: [tag], leader: "Tobias" }],
        })
      },
      // 4. The owner has a fact remembered in a chat that others share.
      t => {
        promptsSeen.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Remembered that rule.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          remember: ["Support emails must link to the status page."],
        })
      },
    ],
  }))

  // 1. Stray path mapped and pushed to bare repo, reply updated.
  const n1 = god.wish(p, { text: "Remember how we do deploys: run checks and push tag.", by: owner.id })
  await c.waitUntil("n1 done", () => c.store.get("message", n1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const r1 = c.store.all("message").find(m => m.id.startsWith(`reply-${n1.id}-`))!
  need(r1.text === "Saved in skills/deploy/SKILL.md." && r1.saved?.[0]?.path === "skills/deploy/SKILL.md", `Expected normalized path in reply and saved: ${JSON.stringify(r1)}`)
  await c.waitUntil("deploy skill pushed", () => homeMod.status().pending === 0 && c.store.get("message", r1.id)?.saved?.[0]?.pushed === true)
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/deploy/SKILL.md"]) === skillDeploy, "Deploy skill missing from bare repo.")

  // 2. Refused save retried once, fixed on Turn 2, pushed to bare repo, no refusal message left in chat.
  const n2 = god.wish(p, { text: "Remember how we do rollbacks: restore snapshot.", by: owner.id })
  await c.waitUntil("n2 done", () => c.store.get("message", n2.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(promptsSeen[2]!.includes("Your save was refused") && promptsSeen[2]!.includes('must match its folder "rollback"'), `Expected refusal feedback prompt:\n${promptsSeen[2]}`)
  const r2 = c.store.all("message").find(m => m.id.startsWith(`reply-${n2.id}-`))!
  need(r2.saved?.[0]?.path === "skills/rollback/SKILL.md", `Expected rollback skill saved after retry: ${JSON.stringify(r2)}`)
  need(!c.store.all("message").some(m => m.id.includes(n2.id) && m.id.startsWith("save-refused-")), "Retried & fixed save should not post refusal notice.")
  await c.waitUntil("rollback skill pushed", () => homeMod.status().pending === 0 && c.store.get("message", r2.id)?.saved?.[0]?.pushed === true)
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/rollback/SKILL.md"]) === skillRollbackGood, "Rollback skill missing from bare repo.")

  // 3. Named Leader receives the quest (leader ability was sent once on turn 1 from state, not repeated on later turns).
  const n3 = god.wish(p, { text: "Add a keyboard shortcut to collapse the sidebar. Give this one to Tobias.", by: owner.id })
  await c.waitUntil("n3 done", () => c.store.get("message", n3.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(promptsSeen[0]!.includes("- leader:") && !promptsSeen[3]!.includes("- leader:"),
    `Expected leader ability once on turn 1 and not repeated on turn 4:\nT1: ${promptsSeen[0]}\nT4: ${promptsSeen[3]}`)
  const q3 = c.store.all("quest").find(q => q.project === p.id && q.title === "Sidebar collapse shortcut")!
  need(q3 && q3.hero === tobias.id, `Expected Tobias (${tobias.id}) as Leader, got ${q3?.hero}`)

  // 4. The owner has a fact remembered in a chat that others share.
  const n4 = god.wish(p, { text: "Remember that support emails must link to the status page.", by: owner.id })
  await c.waitUntil("n4 done", () => c.store.get("message", n4.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(promptsSeen[0]!.includes("- remember:") && promptsSeen[4]!.includes("Alex (the owner): Remember that support"), `The God must know that the owner speaks:
${promptsSeen[4]}`)
  need((c.store.get("project", p.id)?.memory ?? []).some(m => m.text.includes("status page")),
    "An owner's fact from a shared chat must be stored in project.memory.")
})
