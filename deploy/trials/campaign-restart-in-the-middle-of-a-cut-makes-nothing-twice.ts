/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: restart in the middle of a cut makes nothing twice", async c => {
  const p = c.project({ push: "alone" })
  let releaseLeader!: () => void
  const gateLeader = new Promise<void>(r => { releaseLeader = r })
  let origLeaderEntered = false

  c.agent(byRole({
    leader: async t => {
      if (t.message.includes("Quest: Crash recovery wish")) {
        origLeaderEntered = true
        await gateLeader
        return json({
          campaign: "Crash Camp",
          split: [
            { n: 1, title: "Recover P1", goal: "Write r1.txt.", after: [] },
            { n: 2, title: "Recover P2", goal: "Write r2.txt.", after: [] },
            { n: 3, title: "Recover P3", goal: "Write r3.txt.", after: [2] },
          ],
          tavern: [],
          helped: [],
        })
      }
      const f = t.message.includes("Quest: Recover P1") ? "r1.txt" : t.message.includes("Quest: Recover P2") ? "r2.txt" : "r3.txt"
      return json({
        summary: `Write ${f}.`, hard: 1,
        tasks: [{ n: 1, title: `Write ${f}`, brief: `Write ${f}`, role: "builder", done_means: "ok", files: [f], after: [] }],
        tests: ["ok"], ask: false,
      })
    },
    builder: t => {
      const f = /Write (r\d\.txt)/.exec(t.title)?.[1] ?? "r1.txt"
      t.write(f, `${f}\n`)
      t.ship(f)
      return json({ done: true, summary: `Wrote ${f}` })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Recovered.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  const orig = c.post(p, { title: "Crash recovery wish", goal: "Build r1, r2, r3", words: ["Whole crash wish"] })
  await c.waitUntil("orig Leader enters", () => origLeaderEntered, 20_000)

  // Pre-store Part 2 exactly as a crash right after creating Part 2 (and before Part 3 or updating orig) would leave the store.
  const preCampId = "camp-pre-crash"
  const prePart2 = c.store.save("quest", {
    id: "q-pre-part-2",
    n: orig.n + 1,
    project: p.id,
    campaign: { id: preCampId, name: "Crash Camp", order: 2 },
    part: { from: orig.id, goal: orig.goal, words: orig.words?.length ?? 0 },
    title: "Recover P2",
    goal: "Write r2.txt.",
    words: ["Whole crash wish"],
    state: "paused",
    before: "planning",
    round: 1,
    at: Date.now(),
  })

  releaseLeader()

  // Wait for applySplit to finish updating orig and creating only Part 3 (total 3 quests, never 4).
  await c.waitUntil("orig becomes Recover P1", () => c.store.get("quest", orig.id)?.title === "Recover P1", 30_000)
  const qs = c.store.all("quest").filter(x => x.project === p.id).sort((a, b) => (a.campaign?.order ?? 0) - (b.campaign?.order ?? 0))
  need(qs.length === 3, `Restart mid-cut must create nothing twice; expected 3 quests, saw ${qs.length}: ${qs.map(x => `${x.n}:${x.title}`).join(", ")}`)
  const [q1, q2, q3] = qs as [Quest, Quest, Quest]
  need(q1.id === orig.id && q2.id === prePart2.id, "Must reuse pre-existing Part 2 without creating a duplicate.")
  need(q1.campaign?.id === preCampId && q2.campaign?.id === preCampId && q3.campaign?.id === preCampId,
    `All 3 parts must share pre-crash campaign.id: ${JSON.stringify(qs.map(x => x.campaign))}`)
  need(q1.campaign?.order === 1 && q2.campaign?.order === 2 && q3.campaign?.order === 3,
    `Unexpected campaign orders: ${JSON.stringify(qs.map(x => x.campaign))}`)
  need(JSON.stringify(q3.after) === JSON.stringify([q2.n]), `Part 3 must wait for pre-existing Part 2 (#${q2.n}), got ${JSON.stringify(q3.after)}`)

  // Resume prePart2 and let all 3 deliver.
  c.act(q2, "resume")
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(c.mainFile(p, "r1.txt") === "r1.txt\n" && c.mainFile(p, "r2.txt") === "r2.txt\n" && c.mainFile(p, "r3.txt") === "r3.txt\n",
    "All three recovered parts must land on main.")
})
