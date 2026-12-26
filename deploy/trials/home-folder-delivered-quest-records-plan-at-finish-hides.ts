/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { renameSync } from "node:fs"
import type { Quest, Task } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { gitCmd, homeMod, setHomeUrl, makeBareRepo, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("home folder: delivered quest records plan at finish, hides secrets, caps at 40 KB, and never blocks finish", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const p = c.project({ name: "Plan World", push: "alone" })
  const leaked = ["sk", "live", "PlanSecretLeak1234567890"].join("_")
  // Seed an already-delivered old quest: finish()/tick() must NOT write a plan for old quests.
  const oldQ = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Old delivered quest", goal: "Done long ago",
    state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now() - 5_000, closed: true, cleaned: true,
  })

  c.agent(byRole({
    leader: json({
      summary: "Create plan-feature.txt cleanly.",
      hard: 1,
      tasks: [{ n: 1, title: "Write feature", brief: `Create plan-feature.txt without ${leaked}`, role: "builder", done_means: "plan-feature.txt exists", files: ["plan-feature.txt"], after: [] }],
      tests: ["plan-feature.txt is present on main"],
      ask: false,
    }),
    builder: t => {
      t.write("plan-feature.txt", "feature ok\n")
      t.ship("Add plan-feature.txt")
      return json({ done: true, summary: "Created plan-feature.txt.", checks: [{ what: "read file", passed: true, saw: "feature ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Added plan-feature.txt to the repository.", look: "Check plan-feature.txt on main.", evidence: ["Verified plan-feature.txt content on main"], problems: [] }),
  }))

  const q = c.post(p, { title: "Ship Plan Feature", goal: `Deliver plan-feature.txt (token: ${leaked})` })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.planFile === `plans/plan-world/${q.n}-ship-plan-feature.md`, `Unexpected Quest.planFile: ${done.planFile}`)

  // Wait for homeTick() to push the queued plan.
  await c.waitUntil("plan pushed to home repo", () => homeMod.status().pending === 0 && homeMod.status().state === "ok")
  const planText = gitCmd(["--git-dir", homeBare, "show", `main:${done.planFile}`])
  need(planText.includes(`# Quest ${q.n}: Ship Plan Feature`), "Plan missing title.")
  need(planText.includes("- Date:") && planText.includes(`- Rounds: ${done.round}`) && planText.includes(`- Commit: ${done.commit}`), "Plan missing date, rounds, or commit.")
  need(planText.includes("Create plan-feature.txt cleanly.") && planText.includes("Write feature") && planText.includes("Created plan-feature.txt."), "Plan missing summary or task details.")
  need(planText.includes("plan-feature.txt is present on main") && planText.includes("Added plan-feature.txt to the repository.") && planText.includes("Verified plan-feature.txt content on main"), "Plan missing tests, built, or Angel proof.")
  need(!planText.includes(leaked) && planText.includes("(hidden)") && /secret was hidden/i.test(planText), `Plan must hide secrets and note that something was hidden:\n${planText}`)
  const planTrailer = gitCmd(["--git-dir", homeBare, "log", "-1", "--format=%(trailers:key=Ichor-Save,valueonly=true)", "main", "--", done.planFile!]).trim()
  need(planTrailer === `plan-${done.id}`, `Unexpected plan trailer: ${planTrailer}`)

  // Quest document holds only planFile, not a copy of the markdown body, and old quest was not written.
  const rawQuest = JSON.stringify(c.store.get("quest", done.id))
  const hasPlanProof = (text: string) => text.includes("## Angel proof")
  need(hasPlanProof(planText), "Saved plan missing the Angel proof heading.")
  need(hasPlanProof(JSON.stringify({ plan: planText })), "A serialized copy of the plan must be detected.")
  need(!hasPlanProof(rawQuest), "Quest document must not duplicate plan file content.")
  const allFiles = await homeMod.list()
  need(!allFiles.some(f => f.path.includes(`/${oldQ.n}-old-delivered`)), "Old already-delivered quests must not be written afterwards.")

  // Repeating recordPlan with the same quest id is harmless (no second commit).
  const commitsBefore = Number(gitCmd(["--git-dir", homeBare, "rev-list", "--count", "main"]).trim())
  homeMod.recordPlan(c.store.get("project", p.id)!, done, c.tasks(done.id))
  await homeMod.refresh()
  const commitsAfter = Number(gitCmd(["--git-dir", homeBare, "rev-list", "--count", "main"]).trim())
  need(commitsAfter === commitsBefore, `Repeating recordPlan created a duplicate commit: ${commitsBefore} -> ${commitsAfter}`)

  // 40 KB cap check.
  const hugeQ: Quest = { ...done, id: c.store.newId(), n: 88, title: "Huge Plan Cap" }
  const hugeTask: Task = { id: `${hugeQ.id}-1`, quest: hugeQ.id, n: 1, title: "Big task", brief: "word ".repeat(15_000), role: "builder", after: [], state: "done", tries: 1, summary: "Done." }
  const hugePath = homeMod.recordPlan(c.store.get("project", p.id)!, hugeQ, [hugeTask])
  need(hugePath, "Expected huge plan queued.")
  await homeMod.refresh()
  const hugeText = gitCmd(["--git-dir", homeBare, "show", `main:${hugePath}`])
  need(Buffer.byteLength(hugeText, "utf8") <= 40 * 1024 && hugeText.includes("truncated at 40 KB"), `Plan exceeded 40 KB: ${Buffer.byteLength(hugeText, "utf8")}`)

  // A broken/offline home folder must NEVER hold up finish().
  const homeBareOff = `${homeBare}.gone`
  renameSync(homeBare, homeBareOff)
  try {
    c.agent(byRole({
      leader: json({
        summary: "Add offline-ok.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write offline-ok", brief: "Create offline-ok.txt", role: "builder", done_means: "offline-ok.txt exists", files: ["offline-ok.txt"], after: [] }],
        tests: ["offline-ok.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("offline-ok.txt", "ok\n")
        t.ship("Add offline-ok.txt")
        return json({ done: true, summary: "Created offline-ok.txt.", checks: [{ what: "read", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["offline-ok.txt exists"], problems: [] }),
    }))
    const qOff = c.post(c.store.get("project", p.id)!, { title: "Finish While Home Offline", goal: "offline-ok.txt exists" })
    const doneOff = await c.waitFor(qOff.id, x => x.state === "delivered" && !!x.cleaned)
    need(doneOff.closed && doneOff.cleaned && !!doneOff.planFile, "Quest must finish cleanly even when home repo is unreachable.")
    need(homeMod.status().pending >= 1, "Plan queued while home repo is offline should remain pending.")
  } finally {
    renameSync(homeBareOff, homeBare)
  }
})
