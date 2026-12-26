/** Quest 90: cut parts never auto-cut into rest chains; opt-in keeps campaign on uncut quests. */
import { autoCut } from "../../src/quests.ts"
import type { Project, Quest } from "../../src/types.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const { scenario, json, byRole, passCheck } = t
  const need: Trial["need"] = t.need
  type Ctx = Parameters<Parameters<Trial["scenario"]>[1]>[0]

  const WORD = "WHOLE_WISH_WORD"
  const MIN = 60_000

  const task = (n: number, file: string) => ({ n, title: `Write ${file}`, brief: `BRIEF_${file}: write ${file}.txt`, role: "builder", done_means: "ok", proof: [{ run: `test -f ${file}.txt`, before: true }], files: [`${file}.txt`], after: [] })
  const plan = (tasks: ReturnType<typeof task>[], rest?: string) => json({ summary: "Write it.", hard: 1, tasks, tests: ["ok"], ask: false, ...(rest && { rest }) })
  const cut = json({
    campaign: "Kept Together",
    split: [
      { n: 1, title: "Cut Part 1", goal: "Write the first files.", after: [] },
      { n: 2, title: "Cut Part 2", goal: "Write other.txt.", after: [] },
    ],
    tavern: [],
    helped: [],
  })
  const verdict = json({ passed: true, evidence: ["ok"], problems: [] })

  /** Posts the wish and gives back the two parts of its cut. */
  async function cutWish(c: Ctx, p: Project) {
    c.post(p, { title: "Initial wish to cut", goal: "Write all the files", words: [WORD] })
    const parts = () => c.store.all("quest").filter(x => x.project === p.id).sort((a, b) => a.n - b.n)
    await c.waitUntil("the wish is cut into two parts", () => parts().length === 2 && parts()[0]!.title === "Cut Part 1" && parts()[0]!.part, 30_000)
    return parts() as [Quest, Quest]
  }

  /** Lets so much of the hour of this one quest be over. HOUR itself would count for every quest. */
  function passTime(c: Ctx, id: string, minutes: number) {
    const q = c.store.get("quest", id)!
    // The plan is as old as that too: one that has just come is given its time to be written first.
    const events = q.events?.map(e => e.what === "planned" ? { ...e, at: e.at - minutes * MIN } : e)
    c.store.save("quest", { ...q, events, clock: { ...q.clock, from: Date.now() - minutes * MIN } })
  }

  /** The rest that an uncut campaign quest names must still belong to its campaign, and its Leader must not be offered a cut. */
  async function checkCampaignRest(c: Ctx, id: string, leaderMessage: () => string) {
    const parent = c.store.get("quest", id)!
    const rest = c.store.all("quest").find(x => x.project === parent.project && x.n === parent.rest?.quest)
    need(rest, `Campaign quest must name its rest: ${JSON.stringify(parent.rest)}`)
    need(parent.campaign && !parent.part, `Parent must be an uncut campaign quest: ${JSON.stringify(parent)}`)
    need(rest.campaign?.id === parent.campaign.id && rest.campaign.name === parent.campaign.name, `The rest must stay in the campaign: ${JSON.stringify(rest.campaign)}`)
    const sameOrder = c.store.all("quest").filter(x => x.project === parent.project && x.campaign?.id === parent.campaign!.id && x.campaign.order === 2)
    need(rest.campaign.order === 2 && sameOrder.length === 1, `The rest must take the next free place, 2, alone: ${JSON.stringify(rest.campaign)}`)
    need(!rest.part, `The rest of an uncut campaign quest has no part: ${JSON.stringify(rest.part)}`)
    need(rest.words?.includes(WORD), `The words of the wish must not be lost: ${JSON.stringify(rest.words)}`)
    need(rest.after?.includes(parent.n), `The rest comes after its parent: ${JSON.stringify(rest.after)}`)
    await c.waitUntil("the Leader of the rest is asked", leaderMessage, 90_000)
    const message = leaderMessage()
    need(!message.includes("Cut JSON"), `The rest quest must not be offered a cut:\n${message}`)
  }

  await scenario("rest of a cut part: a cut part never auto-cuts, and opt-in keeps campaign on uncut quests", async c => {
    const p = c.project({ push: "alone" })
    const camp = c.project({ push: "alone" })
    const plain = c.project({ push: "alone" })
    let campRest = ""
    const slow = new Set<string>()
    c.agent(byRole({
      leader: t => {
        if (t.message.includes("Quest: Initial wish to cut")) return cut
        if (t.message.includes("Quest: Rest of quest")) {
          if (t.message.includes("camp")) campRest ||= t.message
          return plan([task(1, "late")])
        }
        if (t.message.includes("Quest: Cut Part 1")) return plan([task(1, "quick"), task(2, "late")])
        if (t.message.includes("Quest: Uncut campaign wish")) return plan([task(1, "campquick"), task(2, "camplate")])
        if (t.message.includes("Quest: Uncut wish")) return plan([task(1, "plainquick"), task(2, "plainlate")])
        return plan([task(1, "other")])
      },
      builder: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        const x = ["campquick", "camplate", "plainquick", "plainlate", "quick", "late", "other"].find(n => t.title.includes(`Write ${n}`))!
        // The first start of a late task never ends: it is what does not fit into the hour.
        if ((x === "late" || x === "camplate" || x === "plainlate") && !slow.has(x)) { slow.add(x); return { status: "running", text: "" } }
        t.write(`${x}.txt`, "ok\n"); t.ship(`Write ${x}`)
        return json({ done: true, summary: `Wrote ${x}` })
      },
      check: passCheck,
      judge: verdict,
    }))
    const oneDoneOneRunning = (id: string) => () => c.tasks(id).some(x => x.state === "done") && c.tasks(id).some(x => x.state === "running" && x.run)
    const countIn = (projectId: string) => c.store.all("quest").filter(x => x.project === projectId).length

    need(!autoCut.on, "autoCut must default to false.")
    const [q1] = await cutWish(c, p)
    await c.waitUntil("one task of part 1 is done and one still runs", oneDoneOneRunning(q1.id), 90_000)

    // Default off: cut part keeps its open work and creates no rest quest.
    passTime(c, q1.id, 50)
    await Bun.sleep(1_500)
    await c.waitUntil("engine checked part 1 under default autoCut off", () => true)
    need(countIn(p.id) === 2 && !c.store.get("quest", q1.id)?.rest && c.tasks(q1.id).length === 2, `Default off must not split part 1: quests=${countIn(p.id)} rest=${JSON.stringify(c.store.get("quest", q1.id)?.rest)}`)

    // Default off: uncut quest also keeps its open work and creates no rest quest.
    const alone = c.post(plain, { title: "Uncut wish", goal: "Write both plain files", words: ["Both of them"] })
    await c.waitUntil("one task of the uncut quest is done and one still runs", oneDoneOneRunning(alone.id), 90_000)
    passTime(c, alone.id, 50)
    await Bun.sleep(1_500)
    await c.waitUntil("engine checked uncut quest under default autoCut off", () => true)
    need(countIn(plain.id) === 1 && !c.store.get("quest", alone.id)?.rest && c.tasks(alone.id).length === 2, `Default off must not split uncut quest: quests=${countIn(plain.id)} rest=${JSON.stringify(c.store.get("quest", alone.id)?.rest)}`)

    // Explicit legacy opt-in: cut parts STILL must never auto-cut, while eligible uncut quests keep legacy behavior.
    try {
      autoCut.on = true
      passTime(c, q1.id, 50)
      await Bun.sleep(1_500)
      await c.waitUntil("engine checked part 1 under opt-in autoCut", () => true)
      need(countIn(p.id) === 2 && !c.store.get("quest", q1.id)?.rest && c.tasks(q1.id).length === 2, `Even with autoCut on, a cut part must never auto-cut: quests=${countIn(p.id)} rest=${JSON.stringify(c.store.get("quest", q1.id)?.rest)}`)

      const campQuest = c.post(camp, { title: "Uncut campaign wish", goal: "Write both campaign files", words: [WORD], campaign: { id: "uncut-camp", name: "Uncut Camp", order: 1 } })
      await c.waitUntil("one task of the uncut campaign quest is done and one still runs", oneDoneOneRunning(campQuest.id), 90_000)
      passTime(c, campQuest.id, 50)
      await c.waitUntil("the uncut campaign quest hands on its rest", () => c.store.get("quest", campQuest.id)?.rest?.quest !== undefined)
      await checkCampaignRest(c, campQuest.id, () => campRest)

      passTime(c, alone.id, 50)
      await c.waitUntil("the uncut quest hands on its rest", () => c.store.get("quest", alone.id)?.rest?.quest !== undefined)
      const rest = c.store.all("quest").find(x => x.project === plain.id && x.n === c.store.get("quest", alone.id)!.rest!.quest)!
      need(!rest.campaign && !rest.part, `The rest of an uncut quest has no campaign and no part: ${JSON.stringify(rest)}`)
    } finally {
      autoCut.on = false
    }
  })

  await scenario("rest of a cut part: the rest answer after the hour is rejected", async c => {
    const p = c.project({ push: "alone" })
    const replanPrompts: string[] = []
    let starts = 0, partReplans = 0, sawDefaultReject = false, sawOptInReject = false
    const q1Id = { value: "" }
    c.agent(byRole({
      leader: t => {
        if (t.message.includes("Quest: Initial wish to cut")) return cut
        if (t.message.includes("Quest: Cut Part 1")) {
          if (!t.message.includes("had its hour")) return plan([task(1, "big")])
          replanPrompts.push(t.message)
          partReplans++
          if (partReplans === 1) return plan([task(2, "small")], "REST_GOAL: rejected while off")
          if (partReplans === 2) {
            const cur = c.store.get("quest", q1Id.value)!
            sawDefaultReject = !cur.rest && cur.events!.some(e => e.what === "lost" && /moved work to "rest"/.test(e.why ?? ""))
            autoCut.on = true
            return plan([task(2, "small")], "REST_GOAL: rejected even with opt-in")
          }
          const cur = c.store.get("quest", q1Id.value)!
          sawOptInReject = !cur.rest && cur.events!.filter(e => e.what === "lost" && /moved work to "rest"/.test(e.why ?? "")).length === 2
          autoCut.on = false
          return plan([task(2, "small")])
        }
        return plan([task(1, "other")])
      },
      builder: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        const x = ["big", "small", "other"].find(n => t.title.includes(`Write ${n}`))!
        if (x === "big") { starts++; return { status: "running", text: "" } }
        t.write(`${x}.txt`, "ok\n"); t.ship(`Write ${x}`)
        return json({ done: true, summary: `Write ${x}` })
      },
      check: passCheck,
      judge: verdict,
    }))
    try {
      const [q1] = await cutWish(c, p)
      q1Id.value = q1.id
      await c.waitUntil("part 1 is being written", () => starts === 1 && c.tasks(q1.id).some(x => x.state === "running" && x.run), 90_000)
      passTime(c, q1.id, 61)
      const done = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
      need(replanPrompts.length === 3, `Expected 3 replan turns (default reject, opt-in reject, full plan), got ${replanPrompts.length}`)
      need(replanPrompts.every(m => m.includes("Do not drop any part of the wish") && !m.includes('"rest":""')), `Replan prompt on a cut part must not offer rest:\n${replanPrompts[0]}`)
      need(sawDefaultReject && sawOptInReject, `Both default-off and opt-in rest answers must be rejected (default=${sawDefaultReject}, optIn=${sawOptInReject})`)
      need(!done.rest && c.store.all("quest").filter(x => x.project === p.id).length === 2, `Cut part must never spawn a rest quest on timeout/replan: ${JSON.stringify(done.rest)}`)
      need(c.mainFile(p, "small.txt") === "ok\n", "The full replan must deliver on the existing cut part.")
    } finally {
      autoCut.on = false
    }
  })
}
