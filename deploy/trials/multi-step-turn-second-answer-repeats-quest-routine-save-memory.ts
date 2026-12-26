/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: second answer repeats quest, routine, save, memory and tell from first turn and nothing is made twice", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-dedup", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsDedupAll", push: "alone" })
  const harbor = c.project({ name: "MsDedupHarbor", push: "alone" })
  const turns: { thread: string; message: string }[] = []

  const sharedActions = (tag: string) => ({
    quests: [{ title: "Add metrics page", goal: "Show request latency metrics.", notes: [tag] }],
    routines: [{ when: "every weekday at 09:00", text: "Check open alerts" }],
    save: [{ file: "god/INSTRUCTIONS.md", add: "Always include units.\n", why: "Add units rule" }],
    remember: ["Staging resets every Sunday at midnight UTC."],
    tell: [{ god: "MsDedupHarbor", text: "Metrics endpoint is coming next week." }],
  })

  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (t.title.includes("MsDedupHarbor")) {
        return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Opening release skill.",
          asks: false,
          notes: [{ id: tag, became: "quest" }],
          ...sharedActions(tag),
          read: ["skills/release/SKILL.md"],
        })
      }
      // Turn 2 repeats EVERY single action from Turn 1!
      return json({
        reply: "All done, and release tags use rel-YYYY.MM.DD.",
        asks: false,
        notes: [{ id: tag, became: "quest" }],
        ...sharedActions(tag),
      })
    },
    leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
  }))

  const note = god.wish(p, { text: "Add metrics page, set weekday 9am alert check, add units rule, remember Sunday reset, tell Harbor, and check release tags.", by: owner.id })
  await c.waitUntil("dedup multi-step finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.text === "All done, and release tags use rel-YYYY.MM.DD.", `Expected final reply: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("dedup save pushed", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  // Wait for Harbor to finish reading its single message so it does not leak into later scenarios.
  const harborMsgs = c.store.all("message").filter(m => m.project === harbor.id && m.by === p.id)
  need(harborMsgs.length === 1, `Expected Harbor to receive exactly 1 message, got ${harborMsgs.length}`)
  await c.waitUntil("MsDedupHarbor finishes reading", () =>
    c.store.get("message", harborMsgs[0]!.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)

  // Verify Turn 2 received short "Already done" lines for everything done in Turn 1.
  const questsNow = c.store.all("quest").filter(q => q.project === p.id)
  need(questsNow.length === 1, `Duplicate quest created: ${questsNow.length}`)
  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  for (const expected of ["Already done (do not repeat these):", `Quest ${questsNow[0]!.n}: Add metrics page`, "- Saved: god/INSTRUCTIONS.md", "- Remembered:", "- Routine:", "- Told MsDedupHarbor:"]) {
    need(turns[1]!.message.includes(expected), `Turn 2 missing "${expected}":\n${turns[1]!.message}`)
  }

  // Verify NOTHING was made twice!
  need(c.store.all("habit").filter(h => h.project === p.id).length === 1, "Duplicate routine created!")
  need((c.store.get("project", p.id)?.memory ?? []).length === 1, "Duplicate memory created!")
  need(replyMsg.saved?.length === 1, `Duplicate Message.saved entry: ${JSON.stringify(replyMsg.saved)}`)
  need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\nAlways include units.\n",
    `god/INSTRUCTIONS.md was appended more than once:\n${gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"])}`)
  c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined })
  c.store.save("project", { ...c.store.get("project", harbor.id)!, archived: Date.now(), reading: undefined })
})
