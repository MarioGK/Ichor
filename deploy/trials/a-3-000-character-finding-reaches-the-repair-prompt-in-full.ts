/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("a 3,000-character finding reaches the repair prompt in full", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "top\nline2\nline3\nline4\nline5\nline6\nline7\nbottom\n", "long.txt": `error: SHORT_START ${"output ".repeat(440)}TAIL_SHORT_3100\n` })
  const secret = ["sk", "live", "TrialSecretKey1234567890"].join("_")
  const longJudgeFinding = `LONG_START ${"detail ".repeat(220)}${secret} ${"more ".repeat(320)}TAIL_JUDGE_3100`
  const longShortSaw = `error: SHORT_START ${"output ".repeat(440)}TAIL_SHORT_3100`
  need(longJudgeFinding.length > 3_000 && longShortSaw.length > 3_000, "Test findings must exceed 3,000 chars.")
  let judgeCall = 0, repairCall = 0
  let repair1Prompt = "", repair2Prompt = ""

  c.agent(byRole({
    leader: json({
      summary: "Edit top of shared.txt and add extra.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Edit top", brief: "Change top line", role: "builder", done_means: "shared.txt updated", proof: [{ run: "if grep -q main-bottom shared.txt && grep -q v2 shared.txt; then cat long.txt; exit 1; fi", why: "trial" }], files: ["shared.txt"], after: [] },
        { n: 2, title: "Add extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt exists", files: ["extra.txt"], after: [1] },
      ],
      tests: ["shared.txt updated"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Add extra")) {
        t.write("extra.txt", "ok\n")
        t.ship("Add extra.txt")
        return json({ done: true, summary: "Added extra.txt", checks: [{ what: "cat extra.txt", passed: true, saw: "ok" }] })
      }
      t.write("shared.txt", readFileSync(join(t.worktree, "shared.txt"), "utf8").replace("top\n", "v1\n"))
      t.ship("Write v1")
      return json({ done: true, summary: "Wrote v1" })
    },
    repair: t => {
      repairCall++
      if (repairCall === 1) repair1Prompt = t.message
      if (repairCall === 2) repair2Prompt = t.message
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t.write("shared.txt", cur.replace(/v\d\n/, repairCall === 1 ? "v2\n" : "v3\n"))
      t.ship(`Repair ${t.title}`)
      return json({ done: true, summary: "Repaired", checks: [{ what: "cat shared.txt", passed: true, saw: "ok" }] })
    },
    judge: () => {
      judgeCall++
      if (judgeCall === 1) {
        return json({ passed: false, evidence: ["found long bug"], findings: [{ text: longJudgeFinding, stops: "must", was: 0 }] })
      }
      if (judgeCall === 2) {
        // Move main cleanly, so that the last test is of a new version.
        const dir = `${root}/repos/long-short-${Date.now()}`
        gitCmd(["clone", "-q", p.url, dir])
        const cur = readFileSync(join(dir, "shared.txt"), "utf8")
        writeFileSync(join(dir, "shared.txt"), cur.replace("bottom\n", "main-bottom\n"))
        gitCmd(["commit", "-qam", "Main changed bottom"], dir)
        gitCmd(["push", "-q", "origin", "main"], dir)
        rmSync(dir, { recursive: true, force: true })
        return json({ passed: true, evidence: ["v2 ok"], problems: [] })
      }
      return json({ passed: true, evidence: ["v3 ok with main"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Long finding test", goal: "shared.txt works" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(judgeCall === 3 && repairCall === 2, `Expected 3 looks of the Angel and 2 repairs, saw judge=${judgeCall} repair=${repairCall}.`)
  need(repair1Prompt.includes("LONG_START") && repair1Prompt.includes("TAIL_JUDGE_3100") && repair1Prompt.includes("(hidden)") && !repair1Prompt.includes(secret),
    "Judge 3,000+ char finding must reach repair prompt in full with secret hidden.")
  need(repair2Prompt.includes("SHORT_START") && repair2Prompt.includes("TAIL_SHORT_3100"),
    "A 3,000+ char output of the last test must reach repair prompt in full.")
  need(done.findings?.some(f => f.text.includes("TAIL_JUDGE_3100")) && done.findings?.some(f => f.text.includes("TAIL_SHORT_3100")),
    "Both long findings must be kept in full on quest.findings.")
})
