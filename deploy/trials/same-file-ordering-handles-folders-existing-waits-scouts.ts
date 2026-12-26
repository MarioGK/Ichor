/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("same-file ordering handles folders, existing waits, scouts, replans, and crossed waits without circles", async c => {
  // 1. Direct readTasks() checks: folder covers file, existing direct & transitive waits get nothing more, scouts & missing files skipped, replan ignores done tasks.
  const folderTasks = quests.readTasks([
    { n: 1, title: "Touch folder", brief: "Change dir", files: ["./src/web/"], after: [] },
    { n: 2, title: "Touch file in folder", brief: "Change file", files: ["src/web/app.tsx"], after: [] },
  ])
  need(folderTasks[1]!.after.includes(1) && folderTasks[1]!.held?.length === 1 && folderTasks[1]!.held[0]!.n === 1 && folderTasks[1]!.held[0]!.file === "src/web/app.tsx",
    `Folder must cover file inside it, got ${JSON.stringify(folderTasks[1])}`)

  const alreadyOrdered = quests.readTasks([
    { n: 1, title: "First", brief: "Edit a.ts", files: ["a.ts"], after: [] },
    { n: 2, title: "Middle", brief: "Edit b.ts", files: ["b.ts"], after: [1] },
    { n: 3, title: "Third", brief: "Edit a.ts", files: ["a.ts"], after: [2] },
  ])
  need(!alreadyOrdered[1]!.held && !alreadyOrdered[2]!.held && alreadyOrdered[2]!.after.length === 1 && alreadyOrdered[2]!.after[0] === 2,
    `Already-ordered plan must get nothing more, got ${JSON.stringify(alreadyOrdered)}`)

  const scoutAndNoFiles = quests.readTasks([
    { n: 1, title: "Inspect", brief: "Read a.ts", role: "scout", files: ["a.ts"], after: [] },
    { n: 2, title: "Edit", brief: "Change a.ts", role: "builder", files: ["a.ts"], after: [] },
    { n: 3, title: "Unknown A", brief: "No files listed", role: "builder", files: [], after: [] },
    { n: 4, title: "Unknown B", brief: "No files listed", role: "builder", files: [], after: [] },
  ])
  need(scoutAndNoFiles.every(t => t.after.length === 0 && !t.held), `Scouts and tasks without files must not be ordered, got ${JSON.stringify(scoutAndNoFiles)}`)

  const replanTasks = quests.readTasks([
    { n: 1, title: "New A", brief: "Edit shared.ts", files: ["shared.ts"], after: [1] },
    { n: 2, title: "New B", brief: "Edit shared.ts", files: ["shared.ts"], after: [1] },
  ], undefined, { after: 2, done: [1] })
  need(replanTasks[0]!.n === 3 && replanTasks[0]!.after.length === 1 && replanTasks[0]!.after[0] === 1 && !replanTasks[0]!.held,
    `First replan task must only wait on done task 1, got ${JSON.stringify(replanTasks[0])}`)
  need(replanTasks[1]!.n === 4 && replanTasks[1]!.after.includes(1) && replanTasks[1]!.after.includes(3) && replanTasks[1]!.held?.[0]?.n === 3 && replanTasks[1]!.held[0]!.file === "shared.ts",
    `Second replan task must be held behind first replan task, got ${JSON.stringify(replanTasks[1])}`)

  // 2. End-to-end quest with crossed waits AND folder/file overlap: no circle, does not hang, delivers cleanly.
  const p = c.project({ push: "alone" }, { "x.txt": "0\n", "y.txt": "0\n", "dir/sub.txt": "0\n" })
  c.agent(byRole({
    leader: json({
      summary: "Crossed waits and folder overlap.",
      hard: 1,
      tasks: [
        { n: 1, title: "Cross X late", brief: "Append t1 to x.txt", role: "builder", done_means: "x.txt has t1", files: ["x.txt"], after: [4] },
        { n: 2, title: "Cross Y early", brief: "Append t2 to y.txt", role: "builder", done_means: "y.txt has t2", files: ["y.txt"], after: [3] },
        { n: 3, title: "Cross X first", brief: "Append t3 to x.txt", role: "builder", done_means: "x.txt has t3", files: ["x.txt"], after: [] },
        { n: 4, title: "Cross Y late", brief: "Append t4 to y.txt", role: "builder", done_means: "y.txt has t4", files: ["y.txt"], after: [] },
        { n: 5, title: "Folder edit", brief: "Append t5 to dir/sub.txt", role: "builder", done_means: "dir/sub.txt has t5", files: ["dir/"], after: [] },
        { n: 6, title: "Subfile edit", brief: "Append t6 to dir/sub.txt", role: "builder", done_means: "dir/sub.txt has t6", files: ["dir/sub.txt"], after: [] },
      ],
      tests: ["All files have both edits"],
      ask: false,
    }),
    builder: t => {
      const tag = t.title.includes("Cross X late") ? ["x.txt", "t1"]
        : t.title.includes("Cross Y early") ? ["y.txt", "t2"]
        : t.title.includes("Cross X first") ? ["x.txt", "t3"]
        : t.title.includes("Cross Y late") ? ["y.txt", "t4"]
        : t.title.includes("Folder edit") ? ["dir/sub.txt", "t5"]
        : ["dir/sub.txt", "t6"]
      const [file, lineText] = tag as [string, string]
      t.write(file, `${readFileSync(join(t.worktree, file), "utf8")}${lineText}\n`)
      t.ship(`Add ${lineText} to ${file}`)
      return json({ done: true, summary: `Added ${lineText} to ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: lineText }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["All files updated without conflicts"], problems: [] }),
  }))

  const q = c.post(p, { title: "Crossed waits and folders", goal: "All 6 tasks deliver without deadlock or merge conflicts" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const tasks = c.tasks(q.id)
  const t6 = tasks.find(t => t.n === 6)
  need(t6?.after.includes(5) && t6.held?.some(h => h.n === 5 && h.file === "dir/sub.txt"), `Task 6 must wait behind folder Task 5, got ${JSON.stringify(t6)}`)
  need(!(done.events ?? []).some(e => e.what === "again" && e.cause === "merge"), `Crossed waits quest must have no merge again events, got ${JSON.stringify(done.events?.filter(e => e.what === "again"))}`)
  need(c.mainFile(p, "x.txt") === "0\nt3\nt1\n", `Unexpected x.txt: ${c.mainFile(p, "x.txt")}`)
  need(c.mainFile(p, "y.txt") === "0\nt2\nt4\n", `Unexpected y.txt: ${c.mainFile(p, "y.txt")}`)
  need(c.mainFile(p, "dir/sub.txt") === "0\nt5\nt6\n", `Unexpected dir/sub.txt: ${c.mainFile(p, "dir/sub.txt")}`)
})
