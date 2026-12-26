/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { prompts, stuckMod, stuckFixtures, scenario } from "../trial-kit.ts"

await scenario("stuck god a: quest 36 both plans fail, god repairs, builder gets words from pushed branch", async c => {
  stuckMod.stuckHelp.on = true
  const p = c.project({ push: "alone" }, {
    "package.json": '{"name":"app"}\n',
    "deploy/push.ts": "export const deps = ['@terrascale/sdk','react','react-dom']\n",
    "deploy/tests/kinds.ts": "export const expected = 7\n",
  })
  let planNum = 0
  let godPrompt = ""
  let godFolder = ""
  let builderSawOverride = false
  let builderSawPushedFile = false
  let godCalled = 0

  c.agent(byRole({
    leader: () => {
      planNum++
      if (planNum === 1) {
        return json({
          summary: "Add safe file reading.",
          hard: 2,
          tasks: [
            { n: 1, title: stuckFixtures.Q36.taskTitle, brief: "Add pdfjs-dist to package.json and implement src/readable.ts. Only modify package.json and bun.lock among existing files.", role: "builder", done_means: "bun run check passes", files: ["package.json", "src/readable.ts"], after: [] },
            { n: 2, title: "Document readable files", brief: "Add docs/readable.md", role: "builder", done_means: "docs/readable.md exists", files: ["docs/readable.md"], after: [] },
          ],
          tests: ["bun run check passes"],
          ask: false,
        })
      }
      return json({
        summary: "Retry safe file reading.",
        hard: 2,
        tasks: [
          { n: 3, title: stuckFixtures.Q36.taskTitle, brief: "Add pdfjs-dist to package.json and implement src/readable.ts. Only modify package.json and bun.lock among existing files.", role: "builder", done_means: "bun run check passes", files: ["package.json", "src/readable.ts"], after: [2] },
        ],
        tests: ["bun run check passes"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Document readable")) {
        t.write("docs/readable.md", "# Readable\n")
        t.ship("Add docs")
        return json({ done: true, summary: "Added docs/readable.md" })
      }
      if (t.message.includes(stuckMod.OVERRIDE_LINE)) {
        builderSawOverride = true
        builderSawPushedFile = existsSync(join(t.worktree, "pushed-from-plan2.txt"))
        t.write("src/readable.ts", "export const safe = 'fixed'\n")
        t.ship("Apply God repair from pushed branch")
        return json({ done: true, summary: "Applied God repair on top of pushed branch." })
      }
      t.write("src/readable.ts", `export const safe = "p${planNum}-t${t.turn}"\n`)
      t.write("deploy/push.ts", "export const deps = ['@terrascale/sdk','react','react-dom','pdfjs-dist']\n")
      t.write("deploy/tests/kinds.ts", "export const expected = 8\n")
      if (planNum >= 2) t.write("pushed-from-plan2.txt", "kept\n")
      t.ship("Implement readable files")
      return json({ done: false, summary: stuckFixtures.Q36.checkText })
    },
    god: t => {
      godCalled++
      godPrompt = t.message
      const dirMatch = /Files:\s+(\S+)/.exec(t.message)
      need(!!dirMatch, `Wake prompt missing folder path:\n${t.message}`)
      godFolder = dirMatch[1]!
      need(existsSync(`${godFolder}/00-start.md`), `00-start.md missing at ${godFolder}`)
      const tasksMd = readFileSync(`${godFolder}/tasks.md`, "utf8")
      need(tasksMd.includes(stuckFixtures.Q36.checkText), "tasks.md must hold full Q36 check text.")
      need(tasksMd.includes("First plan failed tasks (lostTasks)"), "tasks.md must hold lostTasks from first plan.")
      return json({
        reply: "Helper check rejected needed 1-line updates in deploy/push.ts and deploy/tests/kinds.ts.\nResuming from the pushed branch with both 1-line updates explicitly allowed.",
        fix: {
          do: "repair",
          text: "Allow the 1-line updates in deploy/push.ts and deploy/tests/kinds.ts (keep manifest.length === 8) and ensure locked.pdf reports password reliably.",
        },
      })
    },
    judge: json({ passed: true, built: "Added safe file reading with updated manifest checks.", evidence: ["bun run check passed"], problems: [] }),
  }))

  const q = c.post(p, { title: "Read files safely", goal: "Support reading files safely including PDFs." })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(godCalled === 1, `Expected God wake once, got ${godCalled}`)
  need(godPrompt.includes(prompts.FIX), "Wake prompt must include FIX.")
  need(!godPrompt.includes(stuckFixtures.Q36.checkText), "Wake prompt must not inline findings/check reasons.")
  need(builderSawOverride, "Builder must receive God's repair under override line.")
  need(builderSawPushedFile, "Stuck task must continue from its own pushed branch via task.parked/PICKUP.")
  need(c.mainFile(p, "pushed-from-plan2.txt") === "kept\n", "Work from pushed branch must land on main.")
  need(!c.store.all("message").some(m => m.quest === q.id && m.id.startsWith("stuck-")), "Old stuck- chat line must not be sent while God looks.")
  const fixMsg = c.store.get("message", stuckMod.fixChatId(q.id, 1))
  need(!!fixMsg && fixMsg.asks === false && fixMsg.text.split("\n").length <= 2, `Missing or invalid fix chat message: ${JSON.stringify(fixMsg)}`)
  need(done.state === "delivered", "Quest 36 must deliver.")
})
