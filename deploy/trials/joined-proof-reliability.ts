import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import type { Project, Proof, Prove } from "../../src/types.ts"
import type { Kept } from "../../src/engine/kept.ts"
import { gitCmd, provingMod, scenario, type ScenarioContext } from "../trial-kit.ts"
import { need, root } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

const log = `${root}/joined-trees`
const runs = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
const tree = (p: Project) => gitCmd(["--git-dir", p.url, "rev-parse", "main^{tree}"]).trim()
const pass = json({ passed: true, evidence: ["Read value.txt"], problems: [] })
const leader = (proof: Prove[]) => json({
  summary: "Update value.txt.", hard: 1, ask: false, tests: ["Value is compatible with main"],
  tasks: [{ n: 1, title: "Update value", brief: "Change value.txt", role: "builder", done_means: "Value is compatible", files: ["value.txt"], after: [], proof }],
})

function advance(p: Project, files: Record<string, string> = {}, branch = "main") {
  const dir = `${root}/new-main`
  gitCmd(["clone", "-q", p.url, dir])
  for (const [name, text] of Object.entries(files)) writeFileSync(`${dir}/${name}`, text)
  if (branch === "main") writeFileSync(`${dir}/newer`, "main\n")
  gitCmd(["add", "-A"], dir)
  gitCmd(["commit", "-qm", `Advance ${branch}`], dir)
  gitCmd(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], dir)
  rmSync(dir, { recursive: true, force: true })
}

async function joined(c: ScenarioContext, proof: Prove[], seed: Record<string, string>, added: Record<string, string>, broken = false, known?: string) {
  c.rawAnswers()
  const p = c.project({ push: "alone" }, { "value.txt": "old\n", ...seed })
  if (known) c.store.save("project", { ...p, after: { commit: c.mainCommit(p), run: { run: known }, state: "ok", at: Date.now() } })
  let main = "", repairs = 0, looks = 0
  c.agent(byRole({
    leader: leader(proof),
    builder: t => {
      t.write("value.txt", "new\n")
      t.ship("Update value")
      return json({ done: true, summary: "Updated value." })
    },
    judge: () => {
      if (++looks === 1) {
        advance(p, added)
        main = c.mainCommit(p)
      }
      return pass
    },
    repair: t => {
      repairs++
      need(broken && repairs === 1, `Unexpected repair: ${t.message}`)
      need(c.mainCommit(p) === main && c.mainFile(p, "value.txt") === "old\n", "Broken merge reached main.")
      need(t.message.includes("error: incompatible value.txt"), `Missing check output: ${t.message}`)
      need(runs().length === 2 && runs()[0] === runs()[1], `Expected exactly one retry: ${runs()}`)
      t.write("value.txt", "fixed\n")
      t.ship("Restore compatibility")
      return json({ done: true, summary: "Fixed compatibility." })
    },
  }))
  const q = c.post(p, { title: "Update value", goal: "Value is compatible with main" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(looks === (broken ? 2 : 1) && repairs === Number(broken), `Looks ${looks}, repairs ${repairs}, runs ${runs()}, proofs ${JSON.stringify(done.proofs)}`)
  need(c.mainFile(p, "newer") === "main\n" && c.mainFile(p, "value.txt") === (broken ? "fixed\n" : "new\n"), "Wrong version delivered.")
  need(!c.tasks(q.id).some(t => t.role === "repair" && t.prove?.some(w => w.before)), "Repair invented a baseline.")
  return { p, done }
}

await scenario("joined proof reliability retries a transient failure exactly once without repair", async c => {
  const run = `if test -f newer && grep -q new value.txt; then git rev-parse HEAD^{tree} >> ${log}; test "$(wc -l < ${log})" -gt 1; fi`
  const { p, done } = await joined(c, [{ run }], {}, {})
  need(runs().join() === [tree(p), tree(p)].join(), `Wrong attempts: ${runs()}`)
  need(done.proofs?.some(pr => pr.what.run === run && pr.state === "ok" && pr.now?.tree === tree(p)), "The successful retry was lost.")
})

function useTrialBun() {
  // Proofs run under a fresh HOME where the host's Bun version manager may have no selected version.
  symlinkSync(process.execPath, `${root}/bin/bun`)
  writeFileSync(`${root}/.bash_profile`, 'export PATH="$HOME/bin:$PATH"\n')
}

await scenario("joined proof reliability same files still require matching candidate and main history at push", async c => {
  const { land } = await import("../../src/engine/land.ts")
  for (const stale of ["candidate", "main", "neither"]) {
    const p = c.project({}, { "value.txt": "base" })
    const dir = `${root}/work-${stale}`
    gitCmd(["clone", "-q", p.url, dir])
    const oldBase = c.mainCommit(p)
    gitCmd(["commit", "--allow-empty", "-qm", "Advance main without touching files"], dir)
    const base = gitCmd(["rev-parse", "HEAD"], dir).trim()
    gitCmd(["push", "-q", "origin", "main"], dir)
    gitCmd(["switch", "-qc", "ichor/q1"], dir)
    writeFileSync(`${dir}/value.txt`, "new")
    gitCmd(["commit", "-qam", "Feature"], dir)
    const oldCommit = gitCmd(["rev-parse", "HEAD"], dir).trim()
    gitCmd(["commit", "--allow-empty", "-qm", "Finish feature"], dir)
    gitCmd(["push", "-q", "origin", "ichor/q1"], dir)
    const commit = gitCmd(["rev-parse", "HEAD"], dir).trim()
    const tested = { commit: stale === "candidate" ? oldCommit : commit, base: stale === "main" ? oldBase : base,
      tree: gitCmd(["rev-parse", "HEAD^{tree}"], dir).trim(), with: [1] }
    const q = c.store.save("quest", { id: c.store.newId(), project: p.id, n: 1, title: "Check history", goal: "Check exact range",
      state: "pushing", round: 1, at: Date.now(), commit, passed: commit, tested } as Kept)
    c.store.save("task", { id: q.id + "-1", quest: q.id, n: 1, title: "History", brief: "Check range", after: [], state: "done",
      tries: 1, prove: [{ run: `git rev-parse origin/main HEAD >> ${log}` }] })
    const start = runs().length
    await land(p)
    need(c.mainCommit(p) === commit, JSON.stringify(c.store.get("quest", q.id)))
    const actual = runs().slice(start)
    need(actual.join() === (stale === "neither" ? "" : [base, commit].join()), `Stale ${stale} checked ${actual}`)
  }
})

await scenario("joined proof reliability Bun aliases run once through proveAll and cover the merged check", async c => {
  useTrialBun()
  const { joinAll, proveAll } = await import("../../src/engine/together.ts")
  const p = c.project({}, {
    "deploy/check.ts": `import { appendFileSync } from "node:fs"
appendFileSync("${log}", Bun.spawnSync(["git", "rev-parse", "HEAD^{tree}"]).stdout)`,
  })
  advance(p, { "work.txt": "quest" }, "ichor/q1")
  advance(p, { "package.json": JSON.stringify({ packageManager: "bun@1.2.0", scripts: { check: "bun deploy/check.ts" } }) })
  const commit = gitCmd(["--git-dir", p.url, "rev-parse", "ichor/q1"]).trim()
  const q = c.store.save("quest", { id: c.store.newId(), project: p.id, n: 1, title: "Check aliases", goal: "Run once", state: "pushing", round: 1, at: Date.now(), commit })
  const j = await joinAll(p, [q])
  need(!("wait" in j) && j.newer && j.checks?.includes("bun run check"), JSON.stringify(j))
  const on = c.store.get("server", "alpha")!
  const planned = (run: string) => c.store.save("task", {
    id: `${q.id}-1`, quest: q.id, n: 1, title: "Check", brief: "Check", after: [], state: "done", tries: 1, prove: [{ run }],
  })
  const aliases = ["bun ./deploy/check.ts", "bun run deploy/check.ts", "bun run ./deploy/check.ts", "bun check"]
  const { checkKey, readChecks } = await import("../../src/merged-checks.ts")
  const canonical = provingMod.proveKey({ run: "bun run check" })
  for (const [i, run] of aliases.entries()) {
    need(checkKey({ run, exit: 1 }, j) !== canonical, `Wrong exit counted: ${run}`)
    c.store.save("quest", { ...q, proofs: undefined })
    planned(run)
    const fresh = await proveAll(p, on, [q], j, () => false, true)
    need(fresh instanceof Map, JSON.stringify(fresh))
    const proof = fresh.get(q.id)?.find(pr => pr.what.run === run)
    need(proof?.state === "ok" && proof.now?.tree === j.tree, JSON.stringify(fresh.get(q.id)))
    need(runs().length === i + 1 && runs()[i] === j.tree, `Duplicate or missing ${run}: ${runs()}`)

    c.store.save("quest", { ...q, proofs: [proof] })
    planned("bun run check")
    const covered = await proveAll(p, on, [q], j, () => false, true)
    need(covered instanceof Map && covered.get(q.id)?.[0]?.now?.key === proof.now.key && runs().length === i + 1,
      `Existing proof for ${run} did not cover bun run check: ${runs()}`)
  }
  for (const hook of ["precheck", "postcheck"]) {
    const pkg = { packageManager: "bun", scripts: { check: "bun run ./deploy/check.ts", [hook]: "bun extra.ts" } }
    const hooked = readChecks(`@package ${Buffer.from(JSON.stringify(pkg)).toString("base64")}`)
    need(checkKey({ run: "bun check" }, hooked) === canonical, "Named checks include hooks.")
    need(checkKey({ run: "bun ./deploy/check.ts" }, hooked) !== canonical, `A direct file skipped ${hook}.`)
  }
  for (const run of ["bun ./check", "bun run deploy/tests.ts", "bun check --quick", "bun run ./deploy/check.ts || true"]) {
    need(checkKey({ run }, j) !== canonical, `Unrelated proof counted: ${run}`)
  }
})

await scenario("joined proof reliability equivalent invocations run the merged repository check once", async c => {
  useTrialBun()
  const direct = "bun deploy/check.ts", check = "bun run check"
  const { p, done } = await joined(c, [{ run: direct }], {
    "scripts/starts.sh": "exit 0\n",
    "deploy/check.ts": `import { appendFileSync } from "node:fs"
appendFileSync("${log}", Bun.spawnSync(["git", "rev-parse", "HEAD^{tree}"]).stdout)`,
  }, { "package.json": JSON.stringify({ packageManager: "bun@1.2.0", scripts: { check: direct } }) }, false, check)
  const merged = tree(p)
  need(runs().length === 1 && runs()[0] === merged, `Expected one full merged check: ${runs()}`)
  const got = done.proofs?.find(pr => pr.what.run === direct)
  need(got?.state === "ok" && got.now?.tree === merged, JSON.stringify(done.proofs))
  const after = c.store.get("project", p.id)?.after
  need(after?.state === "ok" && after.commit === c.mainCommit(p), "The merged check was not recorded at landing.")

  const { coveredChecks, mergedPlan } = await import("../../src/merged-checks.ts")
  need(got.now.comparisonMain, "The checked main was lost.")
  const repo = { checks: [check], checkScript: direct, head: c.mainCommit(p), main: got.now.comparisonMain }
  const key = provingMod.proveKey({ run: check })
  for (const run of [direct, "bun install --frozen-lockfile && bun run check"]) {
    const proof = { ...got, what: { run } }
    const plan = provingMod.collectQuestProofs(c.tasks(done.id).map(t => ({ ...t, proofs: [proof] })))
    const wants = mergedPlan(plan, undefined, true, repo.checks, undefined, direct).runWants
    need(wants.length === 1 && wants[0]?.run === run, JSON.stringify(wants))
    need(coveredChecks(merged, [proof], repo).has(key), `Missing coverage for ${run}`)
    need(!coveredChecks(merged, [
      { ...proof, state: "bad" }, { ...proof, now: { ...got.now, tree: "old" } },
      { ...proof, what: { run, exit: 1 }, now: { ...got.now, code: 1 } },
    ], repo).has(key), `Invalid evidence covered ${check}`)
  }
  need(!coveredChecks(merged, [got], { ...repo, checkScript: "bun deploy/other.ts" }).has(key), "A different script counted.")
  for (const run of ["bun test", "false || bun run check", "bun run check || true"]) {
    need(!coveredChecks(merged, [{ ...got, what: { run } }], repo).has(key), `Unverified command counted: ${run}`)
  }
})

await scenario("joined proof reliability a new repository check blocks push with starts and no named command", async c => {
  useTrialBun()
  const check = `if grep -q old value.txt; then echo passed >> ${root}/base; exit 0; fi
git rev-parse HEAD^{tree} >> ${log}
grep -q fixed value.txt || { echo 'error: incompatible value.txt'; exit 1; }`
  const { p, done } = await joined(c, [{ page: "/", why: "Read the value" }], { "scripts/starts.sh": "exit 0\n" }, {
    "package.json": JSON.stringify({ packageManager: "bun@1.2.0", scripts: { check: "bash check.sh" } }),
    "check.sh": check,
  }, true)
  need(existsSync(`${root}/base`), "The check was not compared with passing main.")
  need(runs().length === 3 && runs()[2] === tree(p), `The repair must be checked on the final tree: ${runs()}`)
  const got = done.proofs?.find(pr => pr.what.run === "bun run check")
  need(got?.state === "ok" && got.now?.tree === tree(p) && !got.what.before && !got.before, `Unexpected baseline: ${JSON.stringify(got)}`)
  need(done.proofs?.some(pr => pr.what.run === "bash scripts/starts.sh" && pr.now?.tree === tree(p)), "The merged startup proof was lost.")
})

await scenario("joined proof reliability stale proof runs again and a matching merged check runs only once", async c => {
  const { p, done } = await joined(c, [{ run: "make check", minutes: 2 }, { run: "make test" }], {
    Makefile: `check:\n\t@git rev-parse HEAD^{tree} >> ${log}\ntest:\n\t@true\n`,
  }, {})
  need(runs().length === 2 && runs()[0] !== tree(p) && runs()[1] === tree(p), `Expected old and merged trees once each: ${runs()}`)
  const checks = done.proofs?.filter(pr => pr.what.run === "make check")
  need(checks?.length === 1 && checks[0]?.now?.tree === tree(p) && checks[0].state === "ok", JSON.stringify(checks))
})

await scenario("joined proof reliability startup and another suite cannot cover the project check", async c => {
  const { p, done } = await joined(c, [{ run: "make test" }], {
    "scripts/starts.sh": "exit 0\n",
    Makefile: `check:\n\t@git rev-parse HEAD^{tree} >> ${log}\ntest:\n\t@true\nci:\n\t@git rev-parse HEAD^{tree} >> ${root}/known\n`,
  }, {}, false, "make ci")
  need(readFileSync(`${root}/known`, "utf8").trim() === tree(p), "The known project check must run once on the final tree.")
  need(runs().length === 1 && runs()[0] === tree(p), `Missing or repeated merged check: ${runs()}`)
  need(["make check", "make test", "bash scripts/starts.sh"].every(run => done.proofs?.some(pr => pr.what.run === run && pr.state === "ok" && pr.now?.tree === tree(p))), JSON.stringify(done.proofs))
  const after = c.store.get("project", p.id)?.after
  need(after?.state === "ok" && after.commit === c.mainCommit(p), "Already covered check queued after landing.")
})

await scenario("joined proof reliability a fix must fail on old code with the supplied test file", async c => {
  c.rawAnswers()
  const p = c.project({}, { "value.txt": "old\n" })
  let repairs = 0
  c.agent(byRole({
    leader: leader([{ run: "bash regression.sh", before: true, files: ["regression.sh"] }]),
    builder: t => {
      t.write("value.txt", "new\n")
      t.write("regression.sh", "test -s value.txt\n")
      t.ship("Update value and add weak test")
      return json({ done: true, summary: "Updated value." })
    },
    repair: t => {
      repairs++
      need(t.message.includes("also passes on the code from before"), t.message)
      t.write("regression.sh", "grep -q new value.txt\n")
      t.ship("Check the new value")
      return json({ done: true, summary: "Require the new value." })
    },
    judge: () => {
      need(repairs === 1, "A passing baseline reached the Angel.")
      advance(p)
      return pass
    },
  }))
  const q = c.post(p, { title: "Fix value", goal: "Value must be new" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const got = done.proofs?.find(pr => pr.what.run === "bash regression.sh")
  need(got?.what.before && got.what.files?.[0] === "regression.sh" && got.before?.code === 1 && got.now?.code === 0 && got.now.tree === tree(p), JSON.stringify(got))
})

await scenario("joined proof reliability a bounded baseline timeout cannot prove a fix or suppress the next run", async c => {
  const p = c.project()
  const base = c.mainCommit(p)
  advance(p)
  const run = `if test ! -f newer; then echo base >> ${log}; if test "$(wc -l < ${log})" = 1; then sleep 30; fi; fi`
  const on = c.store.get("server", "alpha")!
  const proof = { on, commit: c.mainCommit(p), base, most: 2, wants: [{ run, before: true }] }
  const first = await provingMod.prove(p, proof)
  const second = await provingMod.prove(p, proof)
  need("proofs" in first && "proofs" in second, JSON.stringify({ first, second }))
  const cut = first.proofs[0]!, fresh = second.proofs[0]!
  need(runs().join() === "base,base", `The same baseline must execute twice: ${runs()}`)
  need(cut.now?.code === 0 && cut.before?.late && cut.state === "none", JSON.stringify(cut))
  need(fresh.now?.code === 0 && fresh.before?.code === 0 && fresh.state === "bad" && fresh.why?.includes("also passes"), JSON.stringify(fresh))
})

await scenario("joined proof reliability only completed matching now evidence covers a tree", async () => {
  const { coveredChecks } = await import("../../src/merged-checks.ts")
  const repo = { head: "head", main: "main" }
  const now = { key: "key", tree: "joined", commit: repo.head, comparisonMain: repo.main, code: 0, ms: 5, at: 1, server: "alpha", last: "" }
  const ok: Proof = { id: "P1", state: "ok", what: { run: "make check" }, now }
  const rejected: Proof[] = [
    { ...ok, now: undefined, before: now }, { ...ok, now: { ...now, tree: "old" } },
    { ...ok, now: { ...now, late: true } }, { ...ok, now: { ...now, code: null } },
    { ...ok, now: { ...now, code: 1 } }, { ...ok, state: "bad" }, { ...ok, state: "waits" }, { ...ok, state: "none" },
  ]
  need(!coveredChecks("joined", rejected, repo).size, "Invalid evidence counted as success.")
  const other = { ...ok, what: { run: "make check", exit: 1 }, now: { ...now, code: 1 } }
  need(coveredChecks("joined", [ok, other], repo).size === 2, "Different expected exits were conflated.")
})
