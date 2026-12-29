/** A secondary repository can move without changing the primary or its compiler receipt. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { WorkspaceRepo } from "../../src/repos.ts"
import type { Proof } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-seraph-repos-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.ICHOR_REPO = "https://example.invalid/ichor"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { BALANCED, FLASH_ANGEL } = await import("../../src/model-sets.ts")
  const { reviewPrompt } = await import("../../src/engine/review-prompt.ts")
  const { plan, seraphText, nextText } = await import("../../src/engine/seraph-plan.ts")
  const { openReview, reviewKey, liveReview, reviewCounts } = await import("../../src/engine/seraphim.ts")
  const git = await import("../../src/git.ts")
  const sha = "a".repeat(40), api = "b".repeat(40), moved = "c".repeat(40)
  const p = save("project", { id: "shop", name: "Shop", url: "https://example.invalid/shop", branch: "main",
    push: "ask", rule: "any", servers: [], models: BALANCED,
    repos: [{ id: "api", name: "API", url: "https://example.invalid/api", branch: "main" }] })
  const q: Kept = { id: "one", n: 7, project: p.id, at: 1, title: "Save", goal: "Save the draft.",
    state: "judging", round: 1, commit: sha, provedCommit: sha, repos: { shop: { commit: sha }, api: { commit: api } } }
  const cases: string[] = []
  const check = (condition: boolean, label: string) => {
    if (!condition) cases.push(label)
    console.log(condition ? "ok" : "FAIL", label)
  }
  let fault = "refused"
  mock.module("../../src/git.ts", () => ({ ...git, git: async (_p: unknown, _script: string, env: { COMMIT: string }, _d: boolean, repo: WorkspaceRepo) => {
    if (repo.id === "api") {
      assert.equal(env.COMMIT, api)
      if (fault === "throw") throw new Error("offline")
      if (fault === "refused") return { ok: false, ready: false, out: "", err: "offline" }
      if (fault === "truncated") return { ok: true, ready: true, out: "@full\0", err: "" }
      return { ok: true, ready: true, out: "@full\0@end", err: "" }
    }
    assert.equal(env.COMMIT, sha)
    return { ok: true, ready: true, out: "@full\0" + "9\t1\tsrc/auth.ts\0@end", err: "" }
  } }))
  for (fault of ["refused", "throw", "truncated", "empty"]) {
    const saved = save("quest", { ...q, id: fault } as Kept) as Kept
    const result = await openReview(p, saved)
    const latest = get("quest", fault) as Kept
    const r = latest.review!
    const c = r.checks.find(item => item.repo === "api")!
    const again = await openReview(p, latest)
    check(!!result.lead && /could not measure[^.]*api/.test(result.lead) === (fault !== "empty") && again.lead === result.lead,
      fault + " measurement is accurate and survives lead replacement")
    check(r.files === 1 && r.checks.some(item => item.areas.includes("access")), fault + " keeps measured primary risks")
    if (fault !== "refused") continue
    for (const render of [seraphText, nextText]) {
      const prompt = render(c, sha, r.commits)
      check(prompt.includes(api) && !prompt.includes(sha), render.name + " uses the secondary commit")
      const missing = render(c, sha, { api: null })
      check(missing.includes("unavailable") && !missing.includes(sha), render.name + " never substitutes a missing commit")
    }
    for (const model of [FLASH_ANGEL, BALANCED.leader]) {
      const lead = reviewPrompt(p, latest, { model, files: "" })
      const prompt = reviewPrompt(p, latest, { model, files: "", seraph: true, scope: seraphText(c, sha, r.commits) })
      check(lead.includes("Inspect EVERY touched repository") && !prompt.includes("Inspect EVERY touched repository")
        && prompt.includes("Review commit " + api + " in repository api.") && prompt.includes("shop--api diff"),
        model + " reserves the whole-repository instruction for the lead and gives the Seraph the API diff")
    }
    const other = { ...latest, repos: { ...latest.repos, api: { commit: moved } } }
    check(!liveReview(p, other), "moved secondary stops the active review")
    check(!reviewCounts(p, { ...other, state: "working", round: 2, reviewed: { commit: sha, round: 1, seen: [] } }, r),
      "moved secondary stops late findings during repair")
  }

  const ids = ["shop", "api", "web", "worker", "cli", "docs", "sdk", "infra", "mobile"]
  const commits = Object.fromEntries(ids.map((id, i) => [id, i.toString(16).repeat(40)]))
  for (const most of [1, 2, 7]) {
    const split = plan({ wishes: [{ n: 1, text: "Save it." }], known: new Set(), repos: ids,
      changed: [{ repo: "shop", path: "src/auth.ts", lines: 40 }], most })
    const found = split.checks.flatMap(c => c.repos ?? (c.repo ? [c.repo] : []))
    check(split.checks.length <= most && JSON.stringify(found.sort()) === JSON.stringify(ids.slice(1).sort()),
      "every repository stays distinct with " + most + " checks")
    for (const c of split.checks) for (const id of c.repos ?? (c.repo ? [c.repo] : [])) {
      const prompt = nextText(c, sha, commits)
      check(prompt.includes(id) && prompt.includes(commits[id]!), "folded check targets " + id)
    }
  }

  const compiler = await import("../../src/ichor-typecheck.ts")
  // Exercise candidate identity independently of running a compiler. No production receipts or workers.
  mock.module("../../src/ichor-typecheck.ts", () => ({ ...compiler, validIchorTypecheck: () => true }))
  const ichor = { ...p, url: process.env.ICHOR_REPO! }
  const tested = { ...q, tested: { commit: sha, tree: moved, with: [q.n] },
    proofs: [{ id: compiler.ICHOR_TSC_ID, now: { key: "fixture" } } as Proof] }
  const original = reviewKey(ichor, tested)
  assert.ok(original)
  assert.equal(reviewKey(ichor, { ...tested, repos: { api: { commit: api }, shop: { commit: sha } } }), original)
  const changes: Kept["repos"][] = [{ shop: { commit: sha }, api: { commit: moved } }, { shop: { commit: sha } },
    { shop: { commit: sha }, web: { commit: api } }]
  for (const repos of changes) {
    check(reviewKey(ichor, { ...tested, repos }) !== original, "Ichor invalidates changed, removed or renamed repositories")
  }
  assert.deepEqual(cases, [])
} finally { rmSync(home, { recursive: true, force: true }) }
