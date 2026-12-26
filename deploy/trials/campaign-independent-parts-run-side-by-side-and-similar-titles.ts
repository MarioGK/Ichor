/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, leaders, homeMod, setHomeUrl, makeBareRepo, scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: independent parts run side by side and similar titles stay separate quests", async c => {
  const cutSkill = "---\nname: cut-a-wish\ndescription: Cut a multi-part wish.\n---\nSplit into independent parts when possible.\n"
  const homeBare = makeBareRepo({ "skills/cut-a-wish/SKILL.md": cutSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const p = c.project({ name: "CampSide", push: "alone" }, { "ans.txt": "0\n", "undo.txt": "0\n", "solo.txt": "0\n" })
  const owner = c.store.save("user", { id: "u-camp-b", name: "Owner", email: "owner-b@test.invalid", role: "owner", at: 1 })
  let ansRunning = false, undoRunning = false, bothAtOnce = false
  let releaseBoth!: () => void
  const bothBarrier = new Promise<void>(r => { releaseBoth = r })
  const checkBoth = () => { if (ansRunning && undoRunning) { bothAtOnce = true; releaseBoth() } }

  c.agent(byRole({
    god: [
      () => json({ reply: "", asks: false, notes: [], read: ["skills/cut-a-wish/SKILL.md"] }),
      t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Both inbox buttons can run side by side.\nAnswer and undo land independently.",
          asks: false,
          notes: [{ id: tag, became: "quest" }],
          quests: [
            // Very similar titles where alike(title1, title2) is true!
            { title: "Inbox quick reply panel", goal: "Write answer-ready into ans.txt", campaign: "Inbox", notes: [tag] },
            { title: "Inbox quick reply panel undo", goal: "Write undo-ready into undo.txt", campaign: "Inbox", notes: [tag] },
            // Campaign of one -> must become a normal quest (no campaign, no whole).
            { title: "Solo tweak", goal: "Write solo-ready into solo.txt", campaign: "Solo", notes: [tag] },
          ],
        })
      },
    ],
    leader: t => {
      const isAns = t.message.includes("Quest: Inbox quick reply panel\n")
      const isUndo = t.message.includes("Quest: Inbox quick reply panel undo\n")
      const file = isAns ? "ans.txt" : isUndo ? "undo.txt" : "solo.txt"
      const title = isAns ? "Build answer" : isUndo ? "Build undo" : "Build solo"
      return json({
        summary: title,
        hard: 1,
        tasks: [{ n: 1, title, brief: `Write ${file}`, role: "builder", done_means: "ok", files: [file], after: [] }],
        tests: ["ok"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Build answer")) {
        ansRunning = true
        checkBoth()
        await Promise.race([bothBarrier, Bun.sleep(15_000)])
        t.write("ans.txt", "answer-ready\n")
        t.ship("Add answer")
        return json({ done: true, summary: "Added answer." })
      }
      if (t.title.includes("Build undo")) {
        undoRunning = true
        checkBoth()
        await Promise.race([bothBarrier, Bun.sleep(15_000)])
        t.write("undo.txt", "undo-ready\n")
        t.ship("Add undo")
        return json({ done: true, summary: "Added undo." })
      }
      t.write("solo.txt", "solo-ready\n")
      t.ship("Add solo")
      return json({ done: true, summary: "Added solo." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], findings: [] }),
  }))

  const note = god.wish(p, { text: "Add inbox answer and inbox undo buttons, plus a solo tweak.", by: owner.id })
  await c.waitUntil("all 3 quests posted", () =>
    c.store.get("message", note.id)?.note === "done"
    && c.store.all("quest").filter(q => q.project === p.id).length === 3,
  )
  const qs = c.store.all("quest").filter(q => q.project === p.id).sort((a, b) => a.n - b.n)
  const [qAns, qUndo, qSolo] = [qs[0]!, qs[1]!, qs[2]!]
  need(leaders.alike(qAns.title, qUndo.title), "Test titles must satisfy alike() to prove the dedup trap is fixed.")
  need(qAns.title === "Inbox quick reply panel" && qUndo.title === "Inbox quick reply panel undo", `Similar titles must stay two quests: ${qs.map(q => q.title).join(", ")}`)
  need(!!qAns.campaign?.id && qAns.campaign.id === qUndo.campaign?.id && qAns.campaign.order === 1 && qUndo.campaign?.order === 2, "Expected 2-part Inbox campaign.")
  need(!qSolo.campaign && qSolo.whole === undefined, `Campaign of one must become a normal quest: ${JSON.stringify(qSolo)}`)

  for (const q of qs) await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(bothAtOnce, "Builders of independent campaign quests without after must run at the same moment.")
  need(c.mainFile(p, "ans.txt") === "answer-ready\n" && c.mainFile(p, "undo.txt") === "undo-ready\n", "Both files must land on main.")
})
