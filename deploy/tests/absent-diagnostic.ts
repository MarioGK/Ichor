import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { findAbsentFiles } from "../../src/absent.ts"
import * as git from "../../src/git.ts"
import type { Project } from "../../src/types.ts"

const project: Project = {
  id: "local", name: "Local", url: "https://user:secret@example.invalid/repo", branch: "private-main",
  rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" },
}
const quest = { n: 7, project: project.id }
const run = spyOn(git, "git")
const log = spyOn(console, "warn").mockImplementation(() => {})
try {
  for (const [out, err, keepBranch, expected] of [
    ["@ready", "", false, "base branch lookup (paths=2, openQuests=1, keepBranch=false), no stderr"],
    ["@ready\n@missing private-path\n@hit 9 private-ref", "fatal: " + project.url + "\nprivate-path", true,
      "open quest branch scan (paths=2, openQuests=1, keepBranch=true), stderr withheld"],
    ["@ready", "It took too long.", true, "base branch lookup (paths=2, openQuests=1, keepBranch=true), timeout"],
  ] as const) {
    run.mockResolvedValueOnce({ ready: true, ok: false, out, err })
    const result = await findAbsentFiles(project, quest, ["private-path", "other"], [7, 9, 9, -1], { keepBranch })
    const warn = `Absent-file check failed for quest 7: ${expected}`
    assert.deepEqual(log.mock.calls, [[warn]])
    assert.deepEqual(result, { hits: [], warn })
    console.log(warn)
    log.mockClear()
  }
} finally {
  log.mockRestore()
  run.mockRestore()
}
