/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, models, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: quest with question gives up after three failed turn-2 tries with plain line and turn-1 notices, and keeps read/save-retry limits", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD.\n"
  const fallbackModel = "claudeAgent/claude-sonnet-5-5:medium"

  // Part A: quest + question note fails Turn 2 three times in a row without JSON -> flushes Saved + Not saved once + plain unanswered line.
  {
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "owner-t2-giveup", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ name: "T2QuestGiveUp", push: "alone" })
    const harbor = c.project({ name: "T2GiveUpHarbor", push: "alone" })
    let godCalls = 0

    c.agent(byRole({
      god: t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        if (t.title.includes(harbor.name)) return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
        godCalls++
        if (godCalls === 1) {
          return json({
            reply: "Posted quest and reading release skill.",
            asks: false,
            notes: [{ id: tag, became: "quest" }],
            quests: [{ title: "Add metrics", goal: "Expose /metrics.", notes: [tag] }],
            tell: [{ god: harbor.name, text: "Metrics coming soon." }],
            save: [
              { file: "god/INSTRUCTIONS.md", add: "Show units.\n", why: "Add units" },
              { file: "docs/bad.md", text: "Bad.\n", why: "Bad path" },
            ],
            read: ["skills/release/SKILL.md"],
          })
        }
        // All 3 Turn-2 tries return unreadable non-JSON text.
        return `Plain text try ${godCalls}, no JSON.`
      },
      leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
    }))

    try {
      const note = god.wish(p, { text: `Add /metrics, tell ${harbor.name}, update instructions, and what is our release tag?`, by: owner.id })
      // Drive enough steps to exhaust all 3 tries (Turn 1 start + Turn 1 read/send Turn 2 + read fail 1 + retry 2 start/read + retry 3 start/read + extra no-op step).
      for (let step = 0; step < 9; step++) await god.godStep(c.store.get("project", p.id)!)

      need(godCalls === 4, `Expected 4 God calls (Turn 1 + 3 failed retries), got ${godCalls}`)
      const endProj = c.store.get("project", p.id)!
      need(!endProj.reading?.length && !endProj.turns, `Given-up turn must clear reading and turns: ${JSON.stringify(endProj.turns)}`)
      need(c.store.all("quest").filter(q => q.project === p.id).length === 1, "Expected 1 quest")
      const harborMsgs = c.store.all("message").filter(m => m.project === harbor.id && m.by === p.id)
      need(harborMsgs.length === 1, `Expected 1 message to Harbor, got ${harborMsgs.length}`)
      await c.waitUntil("T2GiveUpHarbor finishes", () =>
        c.store.get("message", harborMsgs[0]!.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)

      const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
      const savedMsgs = godMsgs.filter(m => m.id.startsWith(`reply-${note.id}-`))
      need(savedMsgs.length === 1 && savedMsgs[0]!.text === "Saved in god/INSTRUCTIONS.md." && savedMsgs[0]!.saved?.length === 1,
        `Expected 1 Saved in god/INSTRUCTIONS.md. notice on give-up, got ${JSON.stringify(savedMsgs)}`)
      const notSavedMsgs = godMsgs.filter(m => m.text.includes("Not saved (docs/bad.md):"))
      need(notSavedMsgs.length === 1, `Expected 1 Not saved notice on give-up, got ${JSON.stringify(godMsgs.map(m => m.text))}`)
      const unansweredMsgs = godMsgs.filter(m => m.id.startsWith(`unanswered-${note.id}-`))
      need(unansweredMsgs.length === 1 && !unansweredMsgs[0]!.text.includes("\n") && /could not answer/i.test(unansweredMsgs[0]!.text),
        `Expected 1 plain one-line unanswered notice, got ${JSON.stringify(unansweredMsgs)}`)

      await c.waitUntil("give-up save pushed", () =>
        homeMod.status().pending === 0 && c.store.get("message", savedMsgs[0]!.id)?.saved?.[0]?.pushed === true)
      need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\nShow units.\n",
        "god/INSTRUCTIONS.md must have exactly one appended line.")
    } finally {
      c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined, turns: undefined })
      c.store.save("project", { ...c.store.get("project", harbor.id)!, archived: Date.now(), reading: undefined, turns: undefined })
    }
  }

  // Part B: read and saveRetry counts survive a Turn 2 limit hit (neither counter resets to 0 on the fallback model).
  {
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "owner-t2-counts", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ name: "T2KeepCounts", push: "alone", fallback: "auto", allowed: { god: [fallbackModel] } })
    const promptsSeen: string[] = []

    c.agent(byRole({
      god: t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        promptsSeen.push(t.message)
        if (promptsSeen.length === 1) {
          // Turn 1: 1 bad path (saveRetries -> 1) + 1 read (reads -> 1).
          return json({
            reply: "Opening release skill.",
            asks: false,
            notes: [{ id: tag, became: "answer" }],
            save: [{ file: "docs/bad1.md", text: "Bad 1.\n", why: "Bad 1" }],
            read: ["skills/release/SKILL.md"],
          })
        }
        if (promptsSeen.length === 2) {
          return { status: "failed", text: "", error: "You hit your usage limit" }
        }
        if (promptsSeen.length === 3) {
          // Turn 3 (fallback model): asks for a 2nd read (reads -> 2, last=true!).
          return json({
            reply: "Checking instructions too.",
            asks: false,
            notes: [{ id: tag, became: "answer" }],
            read: ["god/INSTRUCTIONS.md"],
          })
        }
        if (promptsSeen.length === 4) {
          // Turn 4: asks for a 3rd read -> must be refused (usedUp!) because reads stayed at 2!
          return json({
            reply: "One more read.",
            asks: false,
            notes: [{ id: tag, became: "answer" }],
            read: ["skills/release/SKILL.md"],
          })
        }
        if (promptsSeen.length === 5) {
          // Turn 5 (after read-refused): tries another bad path -> saveRetries was already 1, so must jump straight to answer-only!
          return json({
            reply: "Trying docs/bad2.md.",
            asks: false,
            notes: [{ id: tag, became: "answer" }],
            save: [{ file: "docs/bad2.md", text: "Bad 2.\n", why: "Bad 2" }],
          })
        }
        return json({
          reply: "Release tags use rel-YYYY.MM.DD; could not save those paths.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
        })
      },
    }))

    try {
      const note = god.wish(p, { text: "Check release tags and save docs.", by: owner.id })
      await c.waitUntil("keep counts scenario finishes", () =>
        c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !c.store.get("project", p.id)?.turns)

      need(promptsSeen.length === 6, `Expected 6 turns, got ${promptsSeen.length}`)
      need(promptsSeen[3]!.includes("This is your last read for these notes"),
        `Turn 4 should be marked last read (reads=2 carried across limit hit):\n${promptsSeen[3]}`)
      need(promptsSeen[4]!.includes("No more folder reads are left"),
        `Turn 5 should refuse 3rd read:\n${promptsSeen[4]}`)
      need(promptsSeen[5]!.includes("No more folder saves are allowed"),
        `Turn 6 should jump straight to answer-only (saveRetries=1 carried across limit hit):\n${promptsSeen[5]}`)
      const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
      need(godMsgs.some(m => m.id.startsWith(`reply-${note.id}-`) && m.text.includes("rel-YYYY.MM.DD")),
        `Expected final answer in chat: ${JSON.stringify(godMsgs.map(m => m.text))}`)
      need(godMsgs.some(m => m.text.includes("Not saved (docs/bad1.md):")) && godMsgs.some(m => m.text.includes("Not saved (docs/bad2.md):")),
        `Expected Not saved notices for both bad paths: ${JSON.stringify(godMsgs.map(m => m.text))}`)
    } finally {
      models.clearLimits()
      c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined, turns: undefined })
    }
  }
})
