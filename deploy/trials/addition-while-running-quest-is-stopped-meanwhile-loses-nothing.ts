/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, syncServerLoads, finishFakeThread, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("addition while running quest is stopped meanwhile loses nothing", async c => {
  const p1 = c.project({ push: "alone" })
  const p2 = c.project({ push: "alone" })
  let godThread = "", godTag = ""
  let q1Num = 0
  const words1 = "Keep this addition even though Q1 stopped."
  const words2 = "Keep this timed-out addition in the campaign even though Q2 stopped."

  c.agent(byRole({
    god: t => {
      if (t.message.includes("Not done yet")) {
        return json({
          reply: "Opened as the next quest in the campaign.",
          asks: false,
          notes: [{ id: godTag, became: "quest", quest: q1Num }],
          quests: [{ title: "Stopped mid-note", goal: `Builds on quest ${q1Num}: ${words1}`, notes: [godTag] }],
        })
      }
      godThread = t.thread
      godTag = /\[([0-9a-f]{6})\]/.exec(t.message)?.[1] ?? ""
      return { text: "", status: "running" }
    },
    leader: t => {
      const file = t.message.includes("follow-up") || t.message.includes("Builds on quest") ? "follow.txt" : "base.txt"
      return json({
        summary: `Write ${file}.`, hard: 1,
        tasks: [{ n: 1, title: `Write ${file}`, brief: `Write ${file}`, role: "builder", done_means: "ok", files: [file], after: [] }],
        tests: ["ok"], ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Write base.txt")) return { text: "", status: "running" }
      t.write("follow.txt", "follow\n")
      t.ship("follow")
      return json({ done: true, summary: "Wrote follow.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  // Part 1: God answers steer(add) after Q1 (in a campaign) was stopped while the note was open -> follow-up joins campaign!
  const q1 = c.post(p1, {
    title: "Stopped mid-note", goal: "Write base.txt.", words: ["Base 1"],
    campaign: { id: "camp-stop-1", name: "Billing", order: 1 },
  })
  q1Num = q1.n
  await c.waitUntil("q1 building", () => c.tasks(q1.id).some(t => t.state === "running" && !!t.run && !t.run.ended), 45_000)
  const r1 = c.act(q1, "say", words1)
  need(!!r1?.note, "act(say) on q1 must create note")
  await c.waitUntil("god reading m1", () => !!godThread && !!c.store.get("project", p1.id)?.reading?.includes(r1!.note!), 45_000)
  c.act(q1, "stop")
  need(c.store.get("quest", q1.id)?.state === "stopped", "q1 must be stopped while note is open")
  finishFakeThread(godThread, json({
    reply: "Steered Q1.",
    asks: false,
    notes: [{ id: godTag, became: "steer", quest: q1Num }],
    steer: [{ quest: q1Num, do: "add", text: words1 }],
  }))
  await c.waitUntil("m1 closed after q1 stopped", () => c.store.get("message", r1!.note!)?.note === "done", 45_000)
  const m1 = c.store.get("message", r1!.note!)!
  const p1Quests = c.store.all("quest").filter(x => x.project === p1.id)
  need(p1Quests.length === 2, `Expected follow-up quest after stopped Q1, got ${p1Quests.length}`)
  const follow1 = p1Quests.find(x => x.id !== q1.id)!
  need(m1.became?.quest === follow1.id, `Closed note must link to follow-up quest: ${JSON.stringify(m1.became)}`)
  need(follow1.words?.includes(words1), `Follow-up must keep words1: ${JSON.stringify(follow1.words)}`)
  need(follow1.campaign?.id === "camp-stop-1" && follow1.campaign.order === 2,
    `Follow-up of stopped campaign quest must join campaign at order 2: ${JSON.stringify(follow1.campaign)}`)
  await c.waitFor(follow1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  need(c.mainFile(p1, "follow.txt") === "follow\n", "Follow-up quest must deliver.")

  // Part 2: Q2 is stopped while note is open AND God never answers (servers full) -> timeout fallback makes follow-up in campaign!
  const q2 = c.post(p2, {
    title: "Stopped before timeout", goal: "Write base.txt.", words: ["Base 2"],
    campaign: { id: "camp-stop-2", name: "Alerts", order: 1 },
  })
  await c.waitUntil("q2 building", () => c.tasks(q2.id).some(t => t.state === "running" && !!t.run && !t.run.ended), 45_000)
  god.aboutTiming.waitMs = 150
  world.fullServers = true
  syncServerLoads()
  const r2 = c.act(q2, "say", words2)
  need(!!r2?.note, "act(say) on q2 must create note")
  c.act(q2, "stop")
  await c.waitUntil("m2 timed-out fallback after q2 stopped", () => c.store.get("message", r2!.note!)?.note === "done", 45_000)
  const m2 = c.store.get("message", r2!.note!)!
  const p2Quests = c.store.all("quest").filter(x => x.project === p2.id)
  need(p2Quests.length === 2, `Expected follow-up quest after stopped Q2 timeout, got ${p2Quests.length}`)
  const follow2 = p2Quests.find(x => x.id !== q2.id)!
  need(m2.became?.kind === "steer" && m2.became.quest === follow2.id, `Timed-out note must link to follow-up: ${JSON.stringify(m2.became)}`)
  need(follow2.words?.includes(words2) && follow2.campaign?.id === "camp-stop-2" && follow2.campaign.order === 2,
    `Timed-out follow-up must carry words2 and campaign order 2: ${JSON.stringify(follow2)}`)
  world.fullServers = false
  syncServerLoads()
  await c.waitFor(follow2.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
})
