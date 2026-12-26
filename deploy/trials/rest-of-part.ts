/** Quest 90: what does not fit into the hour of a part of a cut stays in its campaign. */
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

  /** The rest that part 1 names must still belong to the campaign and to the cut, and so must what its Leader reads. */
  async function checkRest(c: Ctx, id: string, leaderMessage: () => string) {
    const part = c.store.get("quest", id)!
    const rest = c.store.all("quest").find(x => x.project === part.project && x.n === part.rest?.quest)
    need(rest, `Part 1 must name its rest: ${JSON.stringify(part.rest)}`)
    need(part.campaign && part.part, `Part 1 must be a part of a cut: ${JSON.stringify(part)}`)
    need(rest.campaign?.id === part.campaign.id && rest.campaign.name === part.campaign.name, `The rest must stay in the campaign: ${JSON.stringify(rest.campaign)}`)
    const sameOrder = c.store.all("quest").filter(x => x.campaign?.id === part.campaign!.id && x.campaign.order === 3)
    need(rest.campaign.order === 3 && sameOrder.length === 1, `The rest must take the next free place, 3, alone: ${JSON.stringify(rest.campaign)}`)
    need(rest.part?.from === part.part.from && rest.part.goal === part.part.goal && rest.part.words === part.part.words, `The rest must keep what was before the cut: ${JSON.stringify(rest.part)}`)
    need(rest.words?.includes(WORD), `The words of the wish must not be lost: ${JSON.stringify(rest.words)}`)
    need(rest.after?.includes(part.n), `The rest comes after part 1: ${JSON.stringify(rest.after)}`)
    await c.waitUntil("the Leader of the rest is asked", leaderMessage, 90_000)
    const message = leaderMessage()
    need(!message.includes("Cut JSON"), `The rest of a part must not be offered a cut:\n${message}`)
    need(message.includes("Goal of the whole wish before the cut:"), `The Leader of the rest must know the whole goal:\n${message}`)
    const head = message.split("\n").findIndex(l => l.startsWith("Whole wish and campaign"))
    const first = message.split("\n").findIndex(l => l.includes(WORD))
    need(head >= 0 && first > head, `The words of the whole wish must stand only as such:\n${message}`)
  }

  await scenario("rest of a cut part: the hour rule keeps campaign and part", async c => {
    const p = c.project({ push: "alone" })
    const plain = c.project({ push: "alone" })
    let partRest = ""
    const slow = new Set<string>()
    c.agent(byRole({
      leader: t => {
        if (t.message.includes("Quest: Initial wish to cut")) return cut
        if (t.message.includes("Quest: Rest of quest")) { partRest ||= t.message; return plan([task(1, "late")]) }
        if (t.message.includes("Quest: Cut Part 1")) return plan([task(1, "quick"), task(2, "late")])
        if (t.message.includes("Quest: Uncut wish")) return plan([task(1, "plainquick"), task(2, "plainlate")])
        return plan([task(1, "other")])
      },
      builder: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        const x = ["plainquick", "plainlate", "quick", "late", "other"].find(n => t.title.includes(`Write ${n}`))!
        // The first start of a late task never ends: it is what does not fit into the hour.
        if ((x === "late" || x === "plainlate") && !slow.has(x)) { slow.add(x); return { status: "running", text: "" } }
        t.write(`${x}.txt`, "ok\n"); t.ship(`Write ${x}`)
        return json({ done: true, summary: `Wrote ${x}` })
      },
      check: passCheck,
      judge: verdict,
    }))
    const oneDoneOneRunning = (id: string) => () => c.tasks(id).some(x => x.state === "done") && c.tasks(id).some(x => x.state === "running" && x.run)

    const [q1] = await cutWish(c, p)
    await c.waitUntil("one task of part 1 is done and one still runs", oneDoneOneRunning(q1.id), 90_000)
    passTime(c, q1.id, 50)
    await c.waitUntil("part 1 hands on its rest", () => c.store.get("quest", q1.id)?.rest?.quest !== undefined)
    await checkRest(c, q1.id, () => partRest)

    const alone = c.post(plain, { title: "Uncut wish", goal: "Write both plain files", words: ["Both of them"] })
    await c.waitUntil("one task of the uncut quest is done and one still runs", oneDoneOneRunning(alone.id), 90_000)
    passTime(c, alone.id, 50)
    await c.waitUntil("the uncut quest hands on its rest", () => c.store.get("quest", alone.id)?.rest?.quest !== undefined)
    const rest = c.store.all("quest").find(x => x.project === plain.id && x.n === c.store.get("quest", alone.id)!.rest!.quest)!
    need(!rest.campaign && !rest.part, `The rest of an uncut quest has no campaign and no part: ${JSON.stringify(rest)}`)
  })

  await scenario("rest of a cut part: the rest answer after the hour keeps campaign and part", async c => {
    const p = c.project({ push: "alone" })
    let restMessage = "", again = "", starts = 0
    c.agent(byRole({
      leader: t => {
        if (t.message.includes("Quest: Initial wish to cut")) return cut
        if (t.message.includes("Quest: Rest of quest")) { restMessage ||= t.message; return plan([task(1, "late")]) }
        if (t.message.includes("Quest: Cut Part 1")) {
          if (!t.message.includes("had its hour")) return plan([task(1, "big")])
          again = t.message
          return plan([task(2, "small")], "REST_GOAL: everything else")
        }
        return plan([task(1, "other")])
      },
      builder: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        const x = ["big", "small", "late", "other"].find(n => t.title.includes(`Write ${n}`))!
        if (x === "big") { starts++; return { status: "running", text: "" } }
        t.write(`${x}.txt`, "ok\n"); t.ship(`Write ${x}`)
        return json({ done: true, summary: `Wrote ${x}` })
      },
      check: passCheck,
      judge: verdict,
    }))
    const [q1] = await cutWish(c, p)
    await c.waitUntil("part 1 is being written", () => starts === 1 && c.tasks(q1.id).some(x => x.state === "running" && x.run), 90_000)
    passTime(c, q1.id, 61)
    await c.waitUntil("part 1 is planned again and hands on its rest", () => c.store.get("quest", q1.id)?.rest?.quest !== undefined, 90_000)
    need(again, "The Leader must have been told that the quest had its hour.")
    await checkRest(c, q1.id, () => restMessage)
  })
}
