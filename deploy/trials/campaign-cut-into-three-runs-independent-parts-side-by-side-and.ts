/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { mediaMod, statusMod, scenario, passCheck, TINY_PNG } from "../trial-kit.ts"

await scenario("campaign: cut into three runs independent parts side by side and delivers all", async c => {
  const p = c.project({ push: "alone" })
  const pic = await mediaMod.keep(TINY_PNG, { name: "wish-spec.png", by: "owner", project: p.id, type: "image/png" })
  const wholeWords = ["Whole wish sentence one.", "Whole wish sentence two."]
  const wholeNotes = ["note-a", "note-b"]

  let release1!: () => void
  const gate1 = new Promise<void>(r => { release1 = r })
  let release2!: () => void
  const gate2 = new Promise<void>(r => { release2 = r })
  let part1Building = false
  let part2Building = false
  let part2RanAlongsidePart1 = false
  let part3LeaderStarted = false
  let part3LeaderBeforePart1Delivered = false
  const judgePrompts = new Map<string, string>()
  const leaderPrompts = new Map<string, string>()

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Quest: Big three-part wish")) {
        return json({
          campaign: "Three-part ship",
          split: [
            { n: 1, title: "Part Alpha", goal: "Write alpha.txt. True when done: alpha.txt says alpha.", after: [] },
            { n: 2, title: "Part Beta", goal: "Write beta.txt. True when done: beta.txt says beta.", after: [] },
            { n: 3, title: "Part Gamma", goal: "Write gamma.txt using alpha.txt. True when done: gamma.txt says gamma.", after: [1, 99, 3] },
          ],
          field: "Campaigns",
          tavern: ["Split the big wish into Alpha, Beta, and Gamma."],
          helped: [],
        })
      }
      if (t.message.includes("Quest: Part Alpha")) {
        leaderPrompts.set("alpha", t.message)
        return json({
          summary: "Write alpha.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write alpha", brief: "Write alpha to alpha.txt", role: "builder", done_means: "alpha.txt exists", files: ["alpha.txt"], after: [] }],
          tests: ["alpha.txt exists"],
          ask: false,
        })
      }
      if (t.message.includes("Quest: Part Beta")) {
        leaderPrompts.set("beta", t.message)
        return json({
          summary: "Write beta.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write beta", brief: "Write beta to beta.txt", role: "builder", done_means: "beta.txt exists", files: ["beta.txt"], after: [] }],
          tests: ["beta.txt exists"],
          ask: false,
        })
      }
      if (t.message.includes("Quest: Part Gamma")) {
        leaderPrompts.set("gamma", t.message)
        part3LeaderStarted = true
        const alphaQ = c.store.all("quest").find(x => x.project === p.id && x.title === "Part Alpha")
        if (alphaQ && alphaQ.state !== "delivered") part3LeaderBeforePart1Delivered = true
        return json({
          summary: "Write gamma.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write gamma", brief: "Write gamma to gamma.txt", role: "builder", done_means: "gamma.txt exists", files: ["gamma.txt"], after: [] }],
          tests: ["gamma.txt exists"],
          ask: false,
        })
      }
      throw new Error(`Unexpected leader prompt:\n${t.message}`)
    },
    builder: async t => {
      if (t.title.includes("Write alpha")) {
        part1Building = true
        await gate1
        t.write("alpha.txt", "alpha\n")
        t.ship("Write alpha.txt")
        return json({ done: true, summary: "Wrote alpha.txt." })
      }
      if (t.title.includes("Write beta")) {
        part2Building = true
        if (part1Building) part2RanAlongsidePart1 = true
        await gate2
        t.write("beta.txt", "beta\n")
        t.ship("Write beta.txt")
        return json({ done: true, summary: "Wrote beta.txt." })
      }
      t.write("gamma.txt", "gamma\n")
      t.ship("Write gamma.txt")
      return json({ done: true, summary: "Wrote gamma.txt." })
    },
    check: passCheck,
    judge: t => {
      if (t.message.includes("Quest: Part Alpha")) judgePrompts.set("alpha", t.message)
      else if (t.message.includes("Quest: Part Beta")) judgePrompts.set("beta", t.message)
      else if (t.message.includes("Quest: Part Gamma")) judgePrompts.set("gamma", t.message)
      return json({
        passed: true,
        built: "Built part.",
        evidence: ["ok"],
        asked: [{ of: 1, what: "part goal", there: true, saw: "verified" }],
        findings: [],
      })
    },
  }))

  const orig = c.post(p, {
    title: "Big three-part wish",
    goal: "Build Alpha, Beta, and Gamma together.",
    words: wholeWords,
    media: [pic.id],
    by: "owner",
    notes: wholeNotes,
  })

  // Wait until the cut has happened and both independent parts are building side by side.
  await c.waitUntil("cut creates 3 quests and independent parts run side by side", () => {
    const qs = c.store.all("quest").filter(x => x.project === p.id)
    return qs.length === 3 && part1Building && part2Building
  }, 30_000)

  const all3 = c.store.all("quest").filter(x => x.project === p.id).sort((a, b) => a.n - b.n)
  need(all3.length === 3, `Expected 3 quests after cut, got ${all3.length}`)
  const [qA, qB, qC] = all3 as [Quest, Quest, Quest]
  need(qA.id === orig.id && qA.n === orig.n && qA.title === "Part Alpha", `Original quest must become Part Alpha: ${JSON.stringify(qA)}`)
  need(qB.title === "Part Beta" && qC.title === "Part Gamma", `Unexpected part titles: ${all3.map(x => x.title).join(", ")}`)
  need(qA.campaign && qB.campaign && qC.campaign, "All 3 quests must have campaign set.")
  need(qA.campaign.id === qB.campaign.id && qB.campaign.id === qC.campaign.id, "All 3 quests must share campaign.id.")
  need(qA.campaign.name === "Three-part ship" && qA.campaign.order === 1 && qB.campaign.order === 2 && qC.campaign.order === 3,
    `Unexpected campaign orders: ${JSON.stringify(all3.map(x => x.campaign))}`)
  need(!qA.after?.length && !qB.after?.length && JSON.stringify(qC.after) === JSON.stringify([qA.n]),
    `Unexpected after fields: A=${JSON.stringify(qA.after)} B=${JSON.stringify(qB.after)} C=${JSON.stringify(qC.after)}`)
  for (const q of all3) {
    need(JSON.stringify(q.words) === JSON.stringify(wholeWords), `Words must stay on quest ${q.n}: ${JSON.stringify(q.words)}`)
    need(JSON.stringify(q.notes) === JSON.stringify(wholeNotes), `Notes must stay on quest ${q.n}: ${JSON.stringify(q.notes)}`)
    need(JSON.stringify(q.media) === JSON.stringify([pic.id]), `Media must stay on quest ${q.n}: ${JSON.stringify(q.media)}`)
    need(q.by === "owner", `by must stay on quest ${q.n}`)
  }
  need(part2RanAlongsidePart1, "Independent parts Alpha and Beta must run side by side.")
  // Gamma must be waiting before planning with no Leader started yet.
  const gammaWaiting = await c.waitFor(qC.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
  need(!gammaWaiting.leader && !part3LeaderStarted, "Dependent part Gamma must not start a Leader before Alpha delivers.")

  // Chat message posted once, not a state line, and asks no question to the owner.
  const cutMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god" && m.quest === qA.id && m.id.startsWith("cut-"))
  need(cutMsgs.length === 1, `Expected 1 cut chat message, got ${cutMsgs.length}`)
  need(!cutMsgs[0]!.asks, "No question to the owner may be part of a cut.")
  need(!statusMod.isStateLine(cutMsgs[0]!), `Cut chat message id must not be treated as a state line: ${cutMsgs[0]!.id}`)
  need(cutMsgs[0]!.text.includes(`#${qA.n}`) && cutMsgs[0]!.text.includes(`#${qB.n}`) && cutMsgs[0]!.text.includes(`#${qC.n}`),
    `Cut chat message must include all quest numbers:\n${cutMsgs[0]!.text}`)

  release1()
  release2()

  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(qC.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

  need(part3LeaderStarted && !part3LeaderBeforePart1Delivered, "Gamma Leader must start only after Alpha is delivered.")
  need(c.mainFile(p, "alpha.txt") === "alpha\n" && c.mainFile(p, "beta.txt") === "beta\n" && c.mainFile(p, "gamma.txt") === "gamma\n",
    "All three parts must land their files on main.")

  // Judge prompt of a part must NOT number the whole-wish words as wishes (only 1. <part goal>).
  const jpAlpha = judgePrompts.get("alpha") ?? ""
  const wishesBlock = jpAlpha.split("Wishes (each counts):")[1]?.split("\n\n")[0] ?? ""
  need(wishesBlock.includes("1. Write alpha.txt."), `Alpha judge Wishes must include its own goal:\n${wishesBlock}`)
  need(!wishesBlock.includes("2.") && !wishesBlock.includes("Whole wish sentence one."),
    `Alpha judge Wishes must NOT number whole-wish words as wishes:\n${wishesBlock}`)
  need(jpAlpha.includes("Whole wish sentence one.") && jpAlpha.includes("this quest does only its own goal"),
    `Alpha judge prompt must still show whole-wish words under the whole-wish heading:\n${jpAlpha}`)
  // Leader prompt of a part must also show part.goal and NOT show the cutting rule.
  const lpAlpha = leaderPrompts.get("alpha") ?? ""
  need(lpAlpha.includes("Build Alpha, Beta, and Gamma together."), `Alpha Leader prompt must show part.goal:\n${lpAlpha}`)
  need(!lpAlpha.includes('"split":['), `Alpha Leader prompt must NOT include the cut rule:\n${lpAlpha}`)
})
