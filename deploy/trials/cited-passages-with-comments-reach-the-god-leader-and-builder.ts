/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, citeMod, sharedMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("cited passages with comments reach the God, Leader and builder", async c => {
  const p = c.project({ push: "alone" }, { "src/a.ts": "const size = 14\nconst pad = 8\n" })
  const prevAt = Date.UTC(2026, 4, 10, 14, 5, 0)
  const prevMsg = c.store.save("message", {
    id: "m-cite-trial-1", project: p.id, from: "god", text: "Current heading size is 14px.", at: prevAt,
  })
  const prevQ = c.store.save("quest", {
    id: "q-cite-trial-1", n: 1, project: p.id, title: "Larger font", goal: "Make headings bigger.",
    state: "delivered", round: 1, at: prevAt - 10_000,
  })
  const prevTask = c.store.save("task", {
    id: "q-cite-trial-1-3", quest: prevQ.id, n: 3, title: "Update header CSS",
    brief: "Set heading font-size to 20px.", after: [], state: "done", tries: 1,
  })
  const resolved = (await sharedMod.resolveCites({ id: "owner", owner: true, session: "" }, [
    { message: prevMsg.id, text: "Current heading size is 14px.", note: "Make this 24px." },
    { quest: prevQ.id, task: prevTask.id, text: "Set heading font-size to 20px.", note: "Also update line-height." },
  ], p.id))!
  const changeCite = {
    quest: prevQ.id,
    project: p.id,
    from: "quest" as const,
    change: { view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new" as const, commit: "abc1234def56" },
    where: citeMod.formatChangeWhere({ view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new", commit: "abc1234def56" }, { n: prevQ.n }),
    text: "const size = 14\nconst pad = 8",
    note: "Bump size constant to 24.",
  }

  let godPrompt = ""
  let leaderPrompt = ""
  let builderPrompt = ""
  let judgePrompt = ""
  c.agent(byRole({
    god: t => {
      godPrompt = t.message
      const noteTag = t.message.match(/\[([0-9a-f]{6})\]/)?.[1] ?? ""
      return json({
        reply: "Started a quest for the three cited updates.",
        asks: false,
        notes: [{ id: noteTag, became: "quest" }],
        quests: [{ title: "Apply cited updates", goal: "Update the three cited places.", notes: [noteTag] }],
      })
    },
    leader: t => {
      leaderPrompt = t.message
      return json({
        summary: "Update src/a.ts as cited.",
        hard: 1,
        tasks: [{ n: 1, title: "Update src/a.ts", brief: "Set size to 24 in src/a.ts.", role: "builder", done_means: "src/a.ts has size 24", files: ["src/a.ts"], after: [] }],
        tests: ["src/a.ts updated"],
        ask: false,
      })
    },
    builder: t => {
      builderPrompt = t.message
      t.write("src/a.ts", "const size = 24\nconst pad = 8\n")
      t.ship("Set size to 24")
      return json({ done: true, result: "Updated src/a.ts.", summary: "Set size to 24." })
    },
    check: passCheck,
    judge: t => {
      judgePrompt = t.message
      return json({ passed: true, built: "Updated src/a.ts.", evidence: ["src/a.ts sets size to 24"], problems: [] })
    },
  }))

  const note = god.wish(c.store.get("project", p.id)!, {
    text: "Please apply these three updates.",
    cites: [...resolved, changeCite],
  })
  const made = await c.waitUntil("quest created from cited note", () =>
    c.store.all("quest").find(q => q.title === "Apply cited updates"))
  const done = await c.waitFor(made.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.store.get("message", note.id)?.note === "done", "Cited note must close.")
  need(done.state === "delivered" && !!done.cleaned, "Quest must deliver and clean up.")

  const expectedPieces = [
    "Please apply these three updates.",
    "Cited passages (quoted, not new wishes):",
    "The God, 14:05 UTC",
    "Current heading size is 14px.",
    "Person's comment: Make this 24px.",
    "Quest 1: Larger font, task 3: Update header CSS",
    "Set heading font-size to 20px.",
    "Person's comment: Also update line-height.",
    "src/a.ts, lines 10 to 14, changes of quest 1 (commit abc1234def56)",
    "const size = 14",
    "const pad = 8",
    "Person's comment: Bump size constant to 24.",
  ]
  for (const [whoLabel, promptText] of [
    ["God", godPrompt],
    ["Leader", leaderPrompt],
    ["Builder", builderPrompt],
    ["Angel", judgePrompt],
  ] as const) {
    for (const piece of expectedPieces) {
      need(promptText.includes(piece), `${whoLabel} prompt missing ${JSON.stringify(piece)}:\n${promptText}`)
    }
  }
})
