/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import type { Task } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { gitCmd, setPause, t3, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("a pause is no end: stuck task without parked ref picks up uncommitted file on Try again", async c => {
  setPause(15_000, 40)
  const p = c.project({ push: "alone" })
  let firstThread = "", firstWorktree = "", sawLegacyFile = false, sawParkedPrompt = false
  c.agent(byRole({
    leader: json({
      summary: "Write legacy.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write legacy", brief: "Create legacy.txt", role: "builder", done_means: "legacy.txt has both lines", files: ["legacy.txt"], after: [] }],
      tests: ["legacy.txt has both lines"],
      ask: false,
    }),
    builder: t => {
      if (!firstThread) {
        firstThread = t.thread
        firstWorktree = t.worktree
        t.write("legacy.txt", "left-in-folder\n")
        return "Halfway done..."
      }
      const full = join(t.worktree, "legacy.txt")
      sawLegacyFile = existsSync(full) && readFileSync(full, "utf8") === "left-in-folder\n"
      sawParkedPrompt = /unfinished work/i.test(t.message) && t.message.includes("-parked")
      t.write("legacy.txt", `${sawLegacyFile ? readFileSync(full, "utf8") : ""}picked-up\n`)
      t.ship("Finish legacy.txt")
      return json({ done: true, summary: "Finished legacy.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["legacy.txt verified"], problems: [] }),
  }))

  const q = c.post(p, { title: "Legacy stuck task pickup", goal: "legacy.txt has both lines" })
  await c.waitUntil("builder folder created", () => !!firstThread && !!c.tasks(q.id)[0]?.run?.branch)
  const t1 = c.tasks(q.id)[0]!
  const qCur = c.store.get("quest", q.id)!
  // Put task & quest into pre-repair stuck state: no parked field, no parked ref on origin, uncommitted file still in folder.
  c.store.save("task", {
    ...t1,
    state: "stuck",
    why: "It ended without a result.",
    tries: 2,
    tried: ["It ended without a result."],
    parked: undefined,
    run: { ...t1.run!, ended: Date.now() },
  } as Task)
  c.store.save("quest", { ...qCur, state: "stuck", why: "Both plans failed.", replanned: "Previous plan" } as Kept)
  const parkedBefore = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", t3.parkedRef({ thread: firstThread })]).trim()
  need(!parkedBefore, `Precondition failed: parked ref already existed: ${parkedBefore}`)
  need(existsSync(join(firstWorktree, "legacy.txt")), "Precondition failed: uncommitted file must exist in worktree.")

  setPause(150, 40)
  c.act(c.store.get("quest", q.id)!, "again")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(sawLegacyFile, "Try again must park and give the next try the uncommitted file from the stuck folder.")
  need(sawParkedPrompt, "Try again builder prompt must name the parked branch.")
  need(done.state === "delivered" && c.mainFile(p, "legacy.txt") === "left-in-folder\npicked-up\n", "Combined legacy work must reach main.")
})
