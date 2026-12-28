/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, prompts, leaders, homeMod, setHomeUrl, makeBareRepo, scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: repeated answer and restart between read and answer make no duplicate quests", async c => {
  const cutSkill = "---\nname: cut-a-wish\ndescription: Cut a multi-part wish.\n---\nCut into small quests.\n"
  const homeBare = makeBareRepo({ "skills/cut-a-wish/SKILL.md": cutSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const p = c.project({ name: "CampDedup", push: "alone" }, { "x.txt": "0\n", "y.txt": "0\n" })
  const owner = c.store.save("user", { id: "u-camp-e", name: "Owner", email: "owner-e@test.invalid", role: "owner", at: 1 })
  const godPrompts: string[] = []
  let godCalls = 0

  c.agent(byRole({
    god: t => {
      godCalls++
      godPrompts.push(t.message)
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (godCalls === 1) {
        return json({ reply: "", asks: false, notes: [], read: ["skills/cut-a-wish/SKILL.md"] })
      }
      if (godCalls === 2) {
        // Simulate thread/server crash right between the read and the answer so starting() carries the turn via buildCarry!
        return { status: "failed", text: "", error: "The thread is no longer available." }
      }
      return json({
        reply: "First: answer button.\nThen: undo button.",
        asks: false,
        notes: [{ id: tag, became: "quest" }],
        quests: [
          { title: "Inbox quick reply panel", goal: "Build answer in x.txt", campaign: "Inbox", notes: [tag] },
          { title: "Inbox quick reply panel undo", goal: "Build undo in y.txt", campaign: "Inbox", after: [1], notes: [tag] },
        ],
      })
    },
    leader: () => json({
      summary: "Plan",
      hard: 1,
      tasks: [{ n: 1, title: "Work", brief: "Edit", role: "builder", done_means: "ok", files: ["x.txt"], after: [] }],
      tests: ["ok"],
      ask: false,
    }),
    builder: t => {
      t.write("x.txt", "1\n")
      t.ship("Done")
      return json({ done: true, summary: "Done." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], findings: [] }),
  }))

  const note = god.wish(p, { text: "Add inbox answer and inbox undo.", by: owner.id })
  await c.waitUntil("note closes after carried restart between read and answer", () =>
    c.store.get("message", note.id)?.note === "done"
    && c.store.all("quest").filter(q => q.project === p.id).length === 2,
  )
  // Turn 3 was the carried restart turn (buildCarry): must contain BOTH the cut skill content AND CUT_FORM!
  need(godCalls === 3, `Expected 3 God calls (read, failed follow-up, carried retry), saw ${godCalls}`)
  need(godPrompts[2]!.includes("Cut into small quests.") && godPrompts[2]!.includes(prompts.CUT_FORM),
    `Carried turn after restart between read and answer must include cut skill and CUT_FORM:\n${godPrompts[2]}`)

  const curP = c.store.get("project", p.id)!
  const tag = note.id.slice(-6)
  const fakeRun = { server: "local", thread: "thr-dup", link: "t3://test/thr-dup", model: curP.models.god, started: Date.now() }
  const sameAnswer = {
    reply: "First: answer button.\nThen: undo button.",
    asks: false,
    notes: [{ id: tag, became: "quest" }],
    quests: [
      { title: "Inbox quick reply panel", goal: "Build answer in x.txt", campaign: "Inbox", notes: [tag] },
      { title: "Inbox quick reply panel undo", goal: "Build undo in y.txt", campaign: "Inbox", after: [1], notes: [tag] },
    ],
  }
  // Applying the exact same answer again makes no second quest.
  god.apply(curP, [c.store.get("message", note.id)!], sameAnswer, fakeRun)
  need(c.store.all("quest").filter(q => q.project === p.id).length === 2,
    `Repeating the same campaign answer created duplicate quests: ${c.store.all("quest").filter(q => q.project === p.id).map(q => q.title).join(", ")}`)

  // Applying again with slightly reworded alike title (while exact match claims entry 2 first) makes no duplicate quests.
  need(leaders.alike("Inbox quick reply panel", "Inbox quick reply panel notes"), "Reworded title must satisfy alike().")
  god.apply(curP, [c.store.get("message", note.id)!], {
    ...sameAnswer,
    quests: [
      { title: "Inbox quick reply panel notes", goal: "Build answer in x.txt", campaign: "Inbox", notes: [tag] },
      { title: "Inbox quick reply panel undo", goal: "Build undo in y.txt", campaign: "Inbox", after: [1], notes: [tag] },
    ],
  }, fakeRun)
  need(c.store.all("quest").filter(q => q.project === p.id).length === 2,
    `Repeating with alike title created duplicate quests: ${c.store.all("quest").filter(q => q.project === p.id).map(q => q.title).join(", ")}`)

  // Partial crash recovery: quest 1 already posted from note2; re-applying [part1, part2] posts ONLY part 2 with same campaign id & mapped after.
  const note2 = god.wish(curP, { text: "Fetch reports and render reports.", by: owner.id })
  const tag2 = note2.id.slice(-6)
  const existingCampId = c.store.newId()
  const part1 = c.post(curP, {
    title: "Reports: fetch", goal: "Fetch reports", notes: [note2.id], words: [note2.text], whole: 1,
    campaign: { id: existingCampId, name: "Reports", order: 1 },
  })
  god.apply(curP, [note2], {
    reply: "First: fetch.\nThen: render.",
    asks: false,
    notes: [{ id: tag2, became: "quest" }],
    quests: [
      { title: "Reports: fetch", goal: "Fetch reports", campaign: "Reports", notes: [tag2] },
      { title: "Reports: render", goal: "Render reports", campaign: "Reports", after: [1], notes: [tag2] },
    ],
  }, fakeRun)
  const reportQs = c.store.all("quest").filter(q => q.project === p.id && q.title.startsWith("Reports:"))
  need(reportQs.length === 2, `Expected 2 Reports quests after partial recovery, got ${reportQs.length}`)
  const part2 = reportQs.find(q => q.title === "Reports: render")!
  need(part2.campaign?.id === existingCampId && part2.campaign.order === 2 && JSON.stringify(part2.after) === JSON.stringify([part1.n]),
    `Partial recovery part 2 must reuse campaign id and map after: ${JSON.stringify(part2)}`)
})
