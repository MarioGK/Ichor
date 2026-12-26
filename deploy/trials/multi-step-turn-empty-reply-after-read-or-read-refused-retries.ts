/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("multi-step turn: empty reply after read or read-refused retries with kept record, never duplicates quest, and says unanswered after last try", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag releases as rel-YYYY.MM.DD.\n"
  const noteText = "Add healthz. And what does our release skill say about tags?"

  // Part A: Turn 1 makes quest + asks for read; Turn 2 returns empty reply naming the note (became quest);
  // retry 2 gives the real answer (and even repeats the quest) -> chat gets the answer, quest is made only once.
  {
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "owner-empty-after-read-ok", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ name: "EmptyAfterReadRecover", push: "alone" })
    const promptsSeen: string[] = []

    c.agent(byRole({
      god: t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        promptsSeen.push(t.message)
        if (promptsSeen.length === 1) {
          return json({
            reply: "Posting quest and checking release skill.",
            asks: false,
            notes: [{ id: tag, became: "quest" }],
            quests: [{ title: "Add healthz", goal: "Expose /healthz endpoint.", notes: [tag] }],
            read: ["skills/release/SKILL.md"],
          })
        }
        if (promptsSeen.length === 2) {
          return json({
            reply: "",
            notes: [{ id: tag, became: "quest" }],
            quests: [],
          })
        }
        return json({
          reply: "Our release skill says to tag releases as rel-YYYY.MM.DD.",
          asks: false,
          notes: [{ id: tag, became: "quest" }],
          quests: [{ title: "Add healthz", goal: "Expose /healthz endpoint.", notes: [tag] }],
        })
      },
      leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
    }))

    try {
      const note = god.wish(p, { text: noteText, by: owner.id })
      for (let step = 0; step < 8; step++) await god.godStep(c.store.get("project", p.id)!)

      need(promptsSeen.length === 3, `Part A expected 3 God turns (Turn 1 + empty Turn 2 + retry 2), got ${promptsSeen.length}`)
      need(promptsSeen[2]!.includes("Already done (do not repeat these):") && promptsSeen[2]!.includes("Add healthz") && promptsSeen[2]!.includes("rel-YYYY.MM.DD"),
        `Part A retry prompt must carry Already done and folder contents:\n${promptsSeen[2]}`)
      const qs = c.store.all("quest").filter(q => q.project === p.id)
      need(qs.length === 1 && qs[0]!.title === "Add healthz", `Part A quest must not be made twice, got ${JSON.stringify(qs.map(q => q.title))}`)
      const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
      need(godMsgs.some(m => m.id.startsWith(`reply-${note.id}-`) && m.text.includes("rel-YYYY.MM.DD")),
        `Part A chat must contain the real answer, got ${JSON.stringify(godMsgs.map(m => m.text))}`)
      need(!godMsgs.some(m => m.id.startsWith(`unanswered-${note.id}-`)),
        `Part A must not post unanswered notice after recovering, got ${JSON.stringify(godMsgs.map(m => m.text))}`)
      const endProj = c.store.get("project", p.id)!
      need(!endProj.reading?.length && !endProj.turns, `Part A must clear reading and turns: ${JSON.stringify(endProj.turns)}`)
    } finally {
      c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined, turns: undefined })
    }
  }

  // Part B: Turn 1 makes quest + asks for read; all 3 follow-up tries return {"reply":"","notes":[{became quest}],"quests":[]}
  // -> 4 total turns, quest is made only once, and chat gets the existing 'I could not answer the question in ...' line.
  {
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "owner-empty-after-read-fail", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ name: "EmptyAfterReadGiveUp", push: "alone" })
    let godCalls = 0

    c.agent(byRole({
      god: t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        godCalls++
        if (godCalls === 1) {
          return json({
            reply: "Posting quest and checking release skill.",
            asks: false,
            notes: [{ id: tag, became: "quest" }],
            quests: [{ title: "Add healthz", goal: "Expose /healthz endpoint.", notes: [tag] }],
            read: ["skills/release/SKILL.md"],
          })
        }
        return json({
          reply: "",
          notes: [{ id: tag, became: "quest" }],
          quests: [],
        })
      },
      leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
    }))

    try {
      const note = god.wish(p, { text: noteText, by: owner.id })
      for (let step = 0; step < 10; step++) await god.godStep(c.store.get("project", p.id)!)

      need(godCalls === 4, `Part B expected 4 God turns (Turn 1 + 3 empty-reply tries), got ${godCalls}`)
      const qs = c.store.all("quest").filter(q => q.project === p.id)
      need(qs.length === 1 && qs[0]!.title === "Add healthz", `Part B quest must not be made twice, got ${JSON.stringify(qs.map(q => q.title))}`)
      const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
      const unanswered = godMsgs.filter(m => m.id.startsWith(`unanswered-${note.id}-`))
      need(unanswered.length === 1 && unanswered[0]!.text.startsWith(`I could not answer the question in "${noteText}"`),
        `Part B expected 'I could not answer the question in ...' line, got ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text })))}`)
      need(!godMsgs.some(m => m.text.includes("Posting quest and checking release skill")),
        `Part B held-back in-between reply must not appear in chat: ${JSON.stringify(godMsgs.map(m => m.text))}`)
      const endProj = c.store.get("project", p.id)!
      need(!endProj.reading?.length && !endProj.turns, `Part B must clear reading and turns: ${JSON.stringify(endProj.turns)}`)
    } finally {
      c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined, turns: undefined })
    }
  }

  // Part C: Turn 1 makes quest + asks for a read that is refused (a member may not have it read);
  // all 3 follow-up tries return empty reply -> 4 total turns, quest made once, 'I could not answer the question in ...' posted.
  {
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "member-empty-read-refused", name: "Alex", email: "alex@test.invalid", role: "guest", at: Date.now() })
    const p = c.project({ name: "EmptyAfterReadRefused", push: "alone" })
    c.store.savePeople(p.id, [owner.id], [])
    let godCalls = 0

    c.agent(byRole({
      god: t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        godCalls++
        if (godCalls === 1) {
          return json({
            reply: "Posting quest and checking release skill.",
            asks: false,
            notes: [{ id: tag, became: "quest" }],
            quests: [{ title: "Add healthz", goal: "Expose /healthz endpoint.", notes: [tag] }],
            read: ["skills/release/SKILL.md"],
          })
        }
        return json({
          reply: "",
          notes: [{ id: tag, became: "quest" }],
          quests: [],
        })
      },
      leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
    }))

    try {
      const note = god.wish(p, { text: noteText, by: owner.id })
      for (let step = 0; step < 10; step++) await god.godStep(c.store.get("project", p.id)!)

      need(godCalls === 4, `Part C expected 4 God turns (Turn 1 + 3 empty-reply tries after read-refused), got ${godCalls}`)
      const qs = c.store.all("quest").filter(q => q.project === p.id)
      need(qs.length === 1 && qs[0]!.title === "Add healthz", `Part C quest must not be made twice, got ${JSON.stringify(qs.map(q => q.title))}`)
      const chatMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
      const unanswered = chatMsgs.filter(m => m.id.startsWith(`unanswered-${note.id}-`))
      need(unanswered.length === 1 && unanswered[0]!.text.startsWith(`I could not answer the question in "${noteText}"`),
        `Part C expected 'I could not answer the question in ...' line after read-refused, got ${JSON.stringify(chatMsgs.map(m => ({ id: m.id, text: m.text })))}`)
      const endProj = c.store.get("project", p.id)!
      need(!endProj.reading?.length && !endProj.turns, `Part C must clear reading and turns: ${JSON.stringify(endProj.turns)}`)
    } finally {
      c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined, turns: undefined })
    }
  }
})
