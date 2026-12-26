/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, prompts, homeMod, setHomeUrl, makeBareRepo, scenario, passCheck } from "../trial-kit.ts"

// --- Quest 48 Task 1: Campaigns in the engine and in the God's answer ---

await scenario("campaign: one that needs another reads cut skill with CUT_FORM and plans B from main with A's change", async c => {
  const cutSkill = "---\nname: cut-a-wish\ndescription: Cut a multi-part wish into small quests.\n---\nCut one multi-part wish into small quests of one topic each.\n"
  const otherSkill = "---\nname: notes\ndescription: Formatting notes.\n---\nKeep notes brief.\n"
  const homeBare = makeBareRepo({
    "god/INSTRUCTIONS.md": "Be brief.\n",
    "skills/cut-a-wish/SKILL.md": cutSkill,
    "skills/notes/SKILL.md": otherSkill,
  })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const p = c.project({ name: "CampSeq", push: "alone" }, { "shared.txt": "v0\n" })
  const owner = c.store.save("user", { id: "u-camp-a", name: "Owner", email: "owner-a@test.invalid", role: "owner", at: 1 })
  const godPrompts: string[] = []
  let releaseA!: () => void
  const gateA = new Promise<void>(r => { releaseA = r })
  let aBuilderStarted = false, bLeaderStarted = false, bLeaderSawA = false

  c.agent(byRole({
    god: [
      // Note 1: read an unrelated skill -> follow-up must NOT get CUT_FORM.
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/notes/SKILL.md"] })
      },
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Checked notes skill.", asks: false, notes: [{ id: tag, became: "answer" }] })
      },
      // Note 2: multi-part wish -> read cut-a-wish skill first, no quest yet.
      t => {
        godPrompts.push(t.message)
        return json({ reply: "", asks: false, notes: [], read: ["skills/cut-a-wish/SKILL.md"] })
      },
      // Follow-up after reading cut-a-wish -> must include CUT_FORM -> return 2-part campaign with B after A.
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "First: shared token store in shared.txt.\nThen: inbox panel on top of it.",
          asks: false,
          notes: [{ id: tag, became: "quest" }],
          quests: [
            { title: "Shared token store", goal: "Write token-store-ready into shared.txt", campaign: "Inbox", notes: [tag] },
            // Include self (2) and unknown (99) in after to verify both are ignored while 1 resolves to A.n.
            { title: "Inbox panel", goal: "Append inbox-panel-ready to shared.txt", campaign: "Inbox", after: [1, 2, 99], notes: [tag] },
          ],
        })
      },
    ],
    leader: t => {
      if (t.message.includes("Quest: Shared token store\n")) {
        return json({
          summary: "Add shared token store.",
          hard: 1,
          tasks: [{ n: 1, title: "Write shared token store", brief: "Write token-store-ready to shared.txt", role: "builder", done_means: "ok", files: ["shared.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      }
      bLeaderStarted = true
      bLeaderSawA = readFileSync(join(t.worktree, "shared.txt"), "utf8") === "token-store-ready\n"
      return json({
        summary: "Build inbox panel on shared token store.",
        hard: 1,
        tasks: [{ n: 1, title: "Build inbox panel", brief: "Append inbox-panel-ready to shared.txt", role: "builder", done_means: "ok", files: ["shared.txt"], after: [] }],
        tests: ["ok"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Write shared token store")) {
        aBuilderStarted = true
        await gateA
        t.write("shared.txt", "token-store-ready\n")
        t.ship("Add shared token store")
        return json({ done: true, summary: "Added shared token store." })
      }
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t.write("shared.txt", `${cur}inbox-panel-ready\n`)
      t.ship("Add inbox panel")
      return json({ done: true, summary: "Added inbox panel." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], findings: [] }),
  }))

  const note1 = god.wish(p, { text: "Check our notes skill.", by: owner.id })
  await c.waitUntil("note 1 closes", () => c.store.get("message", note1.id)?.note === "done")
  need(godPrompts[0]!.includes("- cut:") && godPrompts[0]!.includes("skills/cut-a-wish/SKILL.md"),
    `First God turn must offer cut ability when skill is present:\n${godPrompts[0]}`)
  need(!godPrompts[1]!.includes(prompts.CUT_FORM), `Non-cut skill read must NOT include CUT_FORM:\n${godPrompts[1]}`)

  const note2 = god.wish(p, { text: "Add a shared token store and then build the inbox panel on top of it.", by: owner.id })
  await c.waitUntil("note 2 closes with 2 campaign quests", () =>
    c.store.get("message", note2.id)?.note === "done"
    && c.store.all("quest").filter(q => q.project === p.id).length === 2,
  )
  need(godPrompts[3]!.includes(prompts.CUT_FORM), `cut-a-wish read follow-up must include CUT_FORM:\n${godPrompts[3]}`)

  const qs = c.store.all("quest").filter(q => q.project === p.id).sort((a, b) => a.n - b.n)
  const [qA, qB] = [qs[0]!, qs[1]!]
  need(!!qA.campaign?.id && qA.campaign.id === qB.campaign?.id, `Expected shared campaign id: ${JSON.stringify(qA.campaign)} vs ${JSON.stringify(qB.campaign)}`)
  need(qA.campaign.name === "Inbox" && qA.campaign.order === 1 && qB.campaign?.order === 2, "Unexpected campaign names/orders.")
  need(!qA.after?.length && JSON.stringify(qB.after) === JSON.stringify([qA.n]), `Unexpected after: A=${JSON.stringify(qA.after)} B=${JSON.stringify(qB.after)}`)
  need(qA.whole === 1 && qB.whole === 1, `Expected whole=1 on both campaign quests: A=${qA.whole} B=${qB.whole}`)

  await c.waitUntil("A builder starts", () => aBuilderStarted)
  const bWait = await c.waitFor(qB.id, x => x.state === "planning" && !!x.behind?.includes(qA.n))
  need(!bWait.leader && !bLeaderStarted, "B must have no Leader turn while A is open.")
  need(bWait.why === `Comes after quest ${qA.n}, which it builds on.`, `Unexpected B wait why: ${bWait.why}`)

  // Quest entries for the God name the campaign [Inbox 1 of 2] and [Inbox 2 of 2].
  const checkTurn = god.buildTurn(c.store.get("project", p.id)!, [note2], "", { on: true, folder: "campseq", skills: [] }, undefined)
  need(checkTurn.message.includes("[Inbox 1 of 2]") && checkTurn.message.includes("[Inbox 2 of 2]"),
    `God questEntries must name campaign:\n${checkTurn.message}`)

  releaseA()
  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(bLeaderStarted && bLeaderSawA, "B must be planned from a main that already has A's change.")
  need(c.mainFile(p, "shared.txt") === "token-store-ready\ninbox-panel-ready\n", `Unexpected shared.txt: ${c.mainFile(p, "shared.txt")}`)
})
