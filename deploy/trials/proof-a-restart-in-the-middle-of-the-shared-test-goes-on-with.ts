/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("proof: a restart in the middle of the shared test goes on with the same version, though main moved", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "res.txt": "0\n" }), log = `${root}/versions.log`, wt = `${root}/seed-again`
  gitCmd(["clone", "-q", p.url, wt])
  const main = gitCmd(["rev-parse", "HEAD"], wt).trim()
  writeFileSync(`${wt}/res.txt`, "restarted\n")
  gitCmd(["commit", "-qam", "Write restarted"], wt)
  const commit = gitCmd(["rev-parse", "HEAD"], wt).trim(), tree = gitCmd(["rev-parse", "HEAD^{tree}"], wt).trim()
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q1"], wt)
  // Meanwhile somebody else brought something to main, so a new join would give another version.
  gitCmd(["checkout", "-q", "main"], wt)
  gitCmd(["reset", "-q", "--hard", main], wt)
  writeFileSync(`${wt}/other.txt`, "other\n")
  gitCmd(["add", "other.txt"], wt)
  gitCmd(["commit", "-q", "-m", "Other"], wt)
  gitCmd(["push", "-q", "origin", "main"], wt)
  rmSync(wt, { recursive: true, force: true })
  const run = `git rev-parse HEAD >> ${log}; grep -q restarted res.txt`
  const q = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Restart shared test", goal: "res.txt says restarted", state: "judging", round: 1, at: Date.now(), ready: Date.now(),
    commit, moved: { at: Date.now() }, trying: { commits: `1 ${commit}`, join: `@in 1\n@main ${main}\n@head ${commit} ${tree} \n@subj x` },
  } as Kept)
  c.store.save("task", { id: `${q.id}-1`, quest: q.id, n: 1, title: "Write res", brief: "x", role: "builder", done_means: "x", prove: [{ run, why: "x" }], files: ["res.txt"], after: [], state: "done", tries: 1, commit, base: main })
  c.agent(byRole({ judge: json({ passed: true, built: "Wrote it.", evidence: ["ok"], asked: [{ of: 1, what: "x", there: true, saw: "ok", proof: ["P1"] }], findings: [] }) }))
  await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const seen = readFileSync(log, "utf8").trim().split("\n")
  need(seen[0] === commit && seen.length === 2 && seen[1] === c.mainCommit(p), `First the version of before the restart (${commit}), then exactly what goes live (${c.mainCommit(p)}), saw ${seen.join(", ")}.`)
})
