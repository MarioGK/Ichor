/**
 * Checks that prompts.small() tells the fast lane builder what the lane never touches,
 * which tests builder and Angel run, and that the God's fixed prompt stays within 400 characters.
 */
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-small-prompt-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")

  const p = { id: "p1", name: "Ichor", branch: "main" } as unknown as Project
  const q = { id: "q1", n: 1, project: "p1", title: "Small change", goal: "Change one label." } as unknown as Quest
  const t = { id: "t1", quest: "q1", n: 1, title: "Small change", brief: "", after: [], state: "running", tries: 0 } as unknown as Task

  const text = prompts.small(p, q, t, { base: "origin/ichor/q1", branch: "ichor/q1-1", before: [], files: "" })

  const expected = [
    "rent-*.ts",
    "access.ts",
    "rights.ts",
    "allow.ts",
    "member.ts",
    "github-app.ts",
    "money (money, rent, wallet",
    "Ichor checks the files you really changed",
    "fast lane builder",
    "done:false, small:false",
  ]
  for (const needle of expected) {
    need(text.includes(needle), `prompts.small() missing "${needle}":\n${text}`)
  }

  // With the whole check run after going live, builder and Angel run only the tests that concern the change.
  const live = { ...p, after: { commit: "abc", run: { run: "bun run check" }, at: 0, state: "ok" } } as unknown as Project
  const tasked = (project: Project) => [
    prompts.small(project, q, t, { base: "origin/ichor/q1", branch: "ichor/q1-1", before: [], files: "" }),
    prompts.look(project, q, { files: "" }),
  ]
  for (const one of tasked(live)) {
    need(one.includes("only the tests that concern it") && !one.includes("the checks of the repository"), `With p.after only the tests that concern it:\n${one}`)
  }
  for (const one of tasked(p)) {
    need(one.includes("the checks of the repository") && !one.includes("only the tests that concern it"), `Without p.after the checks of the repository:\n${one}`)
  }

  need(prompts.GOD.length <= 400, `prompts.GOD exceeds 400 characters: ${prompts.GOD.length}`)

  console.log("All small-prompt checks passed.")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
