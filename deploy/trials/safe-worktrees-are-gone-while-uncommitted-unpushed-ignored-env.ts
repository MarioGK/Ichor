/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("safe worktrees are gone while uncommitted, unpushed, ignored .env and outside ones stay and are named", async c => {
  const p = c.project({ push: "alone" }, { "README.md": "# Trial\n", ".gitignore": "node_modules/\n.env\n.env.example\n" })
  const projDir = `${root}/ichor/projects/${p.id}`
  let safeWt = "", dirtyWt = "", unpushedWt = "", outsideWt = "", siblingWt = "", envWt = "", sameEnvWt = "", exampleEnvWt = "", lockedWt = "", emptyEnvWt = "", builderWt = ""

  c.agent(byRole({
    leader: json({
      summary: "Write clean.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write clean", brief: "Create clean.txt", role: "builder", done_means: "clean.txt exists", files: ["clean.txt"], after: [] }],
      tests: ["clean.txt exists"],
      ask: false,
    }),
    builder: t => {
      builderWt = t.worktree
      // node_modules inside a safe worktree may go.
      mkdirSync(join(t.worktree, "node_modules/pkg"), { recursive: true })
      writeFileSync(join(t.worktree, "node_modules/pkg/index.js"), "export default 1\n")
      t.write("clean.txt", "clean\n")
      t.ship("Add clean.txt")
      return json({ done: true, summary: "Created clean.txt", checks: [{ what: "cat clean.txt", passed: true, saw: "clean" }] })
    },
    check: passCheck,
    judge: () => {
      const qNum = q.n
      safeWt = `${t3Home}/worktrees/q${qNum}-safe`
      dirtyWt = `${t3Home}/worktrees/q${qNum}-dirty`
      unpushedWt = `${t3Home}/worktrees/q${qNum}-unpushed`
      outsideWt = `${root}/outside-q${qNum}-wt`
      siblingWt = `${t3Home}/worktrees-sibling/q${qNum}-sib`
      envWt = `${t3Home}/worktrees/q${qNum}-env`
      sameEnvWt = `${t3Home}/worktrees/q${qNum}-env-same`
      exampleEnvWt = `${t3Home}/worktrees/q${qNum}-env-example`
      lockedWt = `${t3Home}/worktrees/q${qNum}-locked`
      emptyEnvWt = `${t3Home}/worktrees/q${qNum}-env-empty`
      mkdirSync(dirname(siblingWt), { recursive: true })

      // Hide untracked files in git config so cleanup must pass --untracked-files=all.
      gitCmd(["config", "status.showUntrackedFiles", "no"], projDir)

      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-safe`, safeWt, "origin/main"], projDir)
      mkdirSync(join(safeWt, "node_modules/demo"), { recursive: true })
      writeFileSync(join(safeWt, "node_modules/demo/a.js"), "1\n")

      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-dirty`, dirtyWt, "origin/main"], projDir)
      writeFileSync(join(dirtyWt, "uncommitted.txt"), "unsaved\n")

      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-unpushed`, unpushedWt, "origin/main"], projDir)
      writeFileSync(join(unpushedWt, "local-only.txt"), "not pushed\n")
      gitCmd(["add", "local-only.txt"], unpushedWt)
      gitCmd(["commit", "-q", "-m", "Local unpushed commit"], unpushedWt)

      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-outside`, outsideWt, "origin/main"], projDir)
      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-sib`, siblingWt, "origin/main"], projDir)

      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env`, envWt, "origin/main"], projDir)
      writeFileSync(join(envWt, ".env"), "LOCAL_VALUE=123\n")

      // Identical to the project's main checkout .env: must still stay.
      writeFileSync(join(projDir, ".env"), "SHARED_VALUE=1\n")
      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env-same`, sameEnvWt, "origin/main"], projDir)
      writeFileSync(join(sameEnvWt, ".env"), "SHARED_VALUE=1\n")

      // Ignored .env.example with content: must still stay.
      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env-example`, exampleEnvWt, "origin/main"], projDir)
      writeFileSync(join(exampleEnvWt, ".env.example"), "EXAMPLE_KEY=abc\n")

      // Locked worktree: must stay.
      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-locked`, lockedWt, "origin/main"], projDir)
      gitCmd(["worktree", "lock", lockedWt], projDir)

      // Empty ignored .env: must go.
      gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env-empty`, emptyEnvWt, "origin/main"], projDir)
      writeFileSync(join(emptyEnvWt, ".env"), "")

      return json({ passed: true, evidence: ["clean.txt exists"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Worktree safety rules", goal: "clean.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.cleanup?.tries === 1 && done.cleanup.next === undefined, `Rule-kept worktrees must be final on try 1, got ${JSON.stringify(done.cleanup)}`)
  need(!existsSync(safeWt), `Safe worktree should be removed: ${safeWt}`)
  need(!existsSync(builderWt), `Builder worktree with node_modules should be removed: ${builderWt}`)
  need(!existsSync(emptyEnvWt), `Worktree with empty ignored .env should be removed: ${emptyEnvWt}`)

  const kept = done.cleanup.left.filter(x => x.kind === "worktree")
  for (const [label, wtPath, match] of [
    ["uncommitted", dirtyWt, /uncommitted/i],
    ["unpushed", unpushedWt, /not on origin/i],
    ["outside", outsideWt, /outside/i],
    ["sibling prefix", siblingWt, /outside/i],
    ["ignored .env", envWt, /\.env/i],
    ["identical .env", sameEnvWt, /\.env/i],
    ["ignored .env.example", exampleEnvWt, /\.env/i],
    ["locked", lockedWt, /locked/i],
  ] as const) {
    need(existsSync(wtPath), `${label} worktree must stay on disk: ${wtPath}`)
    const rec = kept.find(x => x.path === wtPath)
    need(rec && rec.final === true && !!rec.server && match.test(rec.why),
      `${label} worktree must be stored in cleanup.left with server, path and reason, got ${JSON.stringify(kept)}`)
  }
})
