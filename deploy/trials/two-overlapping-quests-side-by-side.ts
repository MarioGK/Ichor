/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole, type RecordedTurn } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"
import { sharedInfrastructure } from "../trial-help.ts"

await scenario("two overlapping quests side by side", async c => {
  const roleOf = (title: string): "leader" | "builder" | "check" | "repair" | "judge" => {
    if (title.includes("[LEADER]")) return "leader"
    if (title.includes("[ANGEL") || title.includes("[JUDGE")) return "judge"
    if (title.includes("[CHECK]") || title.includes("[HELPER]")) return "check"
    if (title.includes("[REPAIR]")) return "repair"
    return "builder"
  }
  const tally = (turns: RecordedTurn[]) => {
    const by = { leader: 0, builder: 0, check: 0, repair: 0, judge: 0 }
    let chars = 0
    for (const t of turns) {
      by[roleOf(t.title)]++
      chars += t.message.length
    }
    const sum = by.leader + by.builder + by.check + by.repair + by.judge
    return { by, sum, chars }
  }
  const runPair = async (mode: "clean" | "conflict") => {
    const startTurns = c.turns.length
    const seed = mode === "clean"
      ? { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n" }
      : { "shared.txt": "header\n" }
    const p = c.project({ push: "alone" }, seed)
    sharedInfrastructure(c, p)
    let releaseA!: () => void, releaseB1!: () => void
    const b1Started = new Promise<void>(r => { releaseA = r })
    const aReachedMain = new Promise<void>(r => { releaseB1 = r })

    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("Quest A side")
        return json({
          summary: isA ? "Quest A updates a1, a2 and shared.txt." : "Quest B updates b1, b2 and shared.txt.",
          hard: 1,
          tasks: isA
            ? [
                { n: 1, title: "A step one", brief: "Write a1.txt", role: "builder", done_means: "a1.txt exists", files: ["a1.txt", "a3.txt", "a4.txt"], after: [] },
                { n: 2, title: "A step two", brief: "Update shared.txt and write a2.txt", role: "builder", done_means: "shared.txt has from-A and a2.txt exists", files: ["shared.txt", "a2.txt"], after: [1] },
              ]
            : [
                { n: 1, title: "B step one", brief: "Write b1.txt", role: "builder", done_means: "b1.txt exists", files: ["b1.txt", "b3.txt", "b4.txt"], after: [] },
                { n: 2, title: "B step two", brief: "Update shared.txt and write b2.txt", role: "builder", done_means: "shared.txt has from-B and b2.txt exists", files: ["shared.txt", "b2.txt"], after: [1] },
              ],
          tests: ["All files and both edits in shared.txt exist"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("A step one")) {
          await b1Started
          t.write("a1.txt", "a1\n")
          t.ship("Add a1.txt")
          return json({ done: true, summary: "Created a1.txt", checks: [{ what: "cat a1.txt", passed: true, saw: "a1" }] })
        }
        if (t.title.includes("A step two")) {
          const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
          const next = mode === "clean" ? cur.replace("l1\n", "from-A\n") : `${cur}from-A\n`
          t.write("shared.txt", next)
          t.write("a2.txt", "a2\n")
          t.ship("Quest A shared.txt and a2.txt")
          return json({ done: true, summary: "Updated shared.txt and created a2.txt", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
        }
        if (t.title.includes("B step one")) {
          releaseA()
          await aReachedMain
          t.write("b1.txt", "b1\n")
          t.ship("Add b1.txt")
          return json({ done: true, summary: "Created b1.txt", checks: [{ what: "cat b1.txt", passed: true, saw: "b1" }] })
        }
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        const next = mode === "clean" ? cur.replace("l10\n", "from-B\n") : `${cur}from-B\n`
        t.write("shared.txt", next)
        t.write("b2.txt", "b2\n")
        t.ship("Quest B shared.txt and b2.txt")
        return json({ done: true, summary: "Updated shared.txt and created b2.txt", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
      },
      check: passCheck,
      repair: t => {
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
        t.write("shared.txt", "header\nfrom-A\nfrom-B\n")
        t.ship("Merge origin/main keeping both sides")
        return json({ done: true, summary: "Merged origin/main keeping both sides", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
      },
      judge: json({ passed: true, evidence: ["Both files and shared.txt verified"], problems: [] }),
    }))

    const qA = c.post(p, { title: `Quest A side (${mode})`, goal: "Quest A side adds a1.txt, a2.txt and from-A in shared.txt" })
    const qB = c.post(p, { title: `Quest B side (${mode})`, goal: "Quest B side adds b1.txt, b2.txt and from-B in shared.txt" })
    c.act(qA, "anyway")
    c.act(qB, "anyway")
    const doneA = await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    releaseB1()
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(doneA.state === "delivered" && doneB.state === "delivered", `${mode}: both quests must deliver.`)
    const shared = c.mainFile(p, "shared.txt")
    need(shared.includes("from-A") && shared.includes("from-B"), `${mode}: both sides must be on main, got: ${shared}`)
    need(c.mainFile(p, "a1.txt") === "a1\n" && c.mainFile(p, "a2.txt") === "a2\n", `${mode}: A files must be on main.`)
    need(c.mainFile(p, "b1.txt") === "b1\n" && c.mainFile(p, "b2.txt") === "b2\n", `${mode}: B files must be on main.`)
    return tally(c.turns.slice(startTurns))
  }

  const clean = await runPair("clean")
  const conflict = await runPair("conflict")
  const total = {
    leader: clean.by.leader + conflict.by.leader,
    builder: clean.by.builder + conflict.by.builder,
    check: clean.by.check + conflict.by.check,
    repair: clean.by.repair + conflict.by.repair,
    judge: clean.by.judge + conflict.by.judge,
    sum: clean.sum + conflict.sum,
    chars: clean.chars + conflict.chars,
  }
  console.log(`MEASURE clean:    turns=${JSON.stringify(clean.by)} sum=${clean.sum} prompt_chars=${clean.chars}`)
  console.log(`MEASURE conflict: turns=${JSON.stringify(conflict.by)} sum=${conflict.sum} prompt_chars=${conflict.chars}`)
  console.log(`MEASURE total:    turns=${JSON.stringify({ leader: total.leader, builder: total.builder, check: total.check, repair: total.repair, judge: total.judge })} sum=${total.sum} prompt_chars=${total.chars}`)
})
