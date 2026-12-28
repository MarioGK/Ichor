/**
 * End-to-end multi-repo workspace and quest verification:
 * - Project validation (`projectChange`) and member privacy (`allow`, `member.ts`)
 * - GitHub App repo matching (`workspacesOf`) and God prompt first + delta updates (`buildTurn`)
 * - Leader task repo parsing (`readTasks`) and cross-repo parallel file ordering (`fileOrder`)
 * - Real 2-repo Git quest lifecycle: branching, task commits/merges, judging join, per-repo proving
 *   (`before: true` failing on old code and passing on new), multi-repo Changes views & patches,
 *   multi-repo landing onto both bare repos' main branches, branch cleanup, and take-back.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = process.env.ICHOR_MULTI_REPO_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-multi-repo-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_MULTI_REPO_ROOT: tmp,
  }
  const child = spawnGroup([process.execPath, import.meta.path], { inherit: true, env })
  track.addChild(child)
  let code = 1
  try {
    code = await child.exited
  } finally {
    track.dropChild(child)
    if (!track.cleanDir(tmp)) {
      console.error("Temporary folder was left behind:", tmp)
      code = 1
    }
  }
  process.exit(code)
}

const { save, get, all } = await import("../../src/store.ts")
const { allow } = await import("../../src/allow.ts")
const { projectChange } = await import("../../src/project-change.ts")
const { workspacesOf } = await import("../../src/github.ts")
const { buildTurn } = await import("../../src/god/prompt.ts")
const { onlyOf, seen } = await import("../../src/member.ts")
const { isMultiRepo, primaryRepo, projectRepos, questTouchedRepos, repoGitId, repoTarget } = await import("../../src/repos.ts")
const { readTasks } = await import("../../src/engine/plan.ts")
const { fileOrder } = await import("../../src/engine/file-order.ts")
const { ensureQuestBranches, joinReposForJudging, multiRepoJudgeContext, dropQuestBranchesAcrossRepos } = await import("../../src/engine/quest-repos.ts")
const { partRefs } = await import("../../src/engine/part-refs.ts")
const { mergeAndFinish } = await import("../../src/engine/part-join.ts")
const { land } = await import("../../src/engine/land.ts")
const { prove } = await import("../../src/proving.ts")
const { changesRoute } = await import("../../src/changes.ts")
const { takeBack } = await import("../../src/takeback.ts")
const { git } = await import("../../src/git.ts")
const prompts = await import("../../src/prompts.ts")

function sh(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function makeBareRepo(name: string, files: Record<string, string>) {
  const bare = join(root!, `${name}.git`)
  const work = join(root!, `seed-${name}`)
  mkdirSync(bare, { recursive: true })
  mkdirSync(work, { recursive: true })
  sh(bare, "git", "init", "--bare", "-b", "main")
  sh(work, "git", "init", "-b", "main")
  sh(work, "git", "config", "user.name", "Test")
  sh(work, "git", "config", "user.email", "test@example.com")
  for (const [rel, content] of Object.entries(files)) {
    const full = join(work, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  sh(work, "git", "add", "-A")
  sh(work, "git", "commit", "-m", `Initial ${name}`)
  sh(work, "git", "remote", "add", "origin", bare)
  sh(work, "git", "push", "-q", "-u", "origin", "main")
  const head = sh(work, "git", "rev-parse", "HEAD")
  return { bare, work, head }
}

// 1. Project validation, privacy, GitHub matching, and God prompt delta updates
save("server", {
  id: "local",
  ssh: null,
  on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 20, totalGb: 32, diskGb: 50 },
})
save("user", { id: "u-owner", name: "Owner", email: "owner@example.com", role: "owner", at: Date.now() })
save("user", { id: "u-member", name: "Member", email: "member@example.com", role: "guest", at: Date.now() })

const baseProj = projectChange(undefined, {
  url: "https://github.com/TerraScale/terrascale",
  name: "TerraScale",
  branch: "main",
}, { now: Date.now(), id: "p-ts", projects: [], servers: all("server"), catalog: () => ({ models: [], providers: [], at: Date.now() }) })
need(!isMultiRepo(baseProj), "Single-repo project must not report isMultiRepo")

const multiProj = projectChange(baseProj, {
  id: baseProj.id,
  repos: [{ url: "https://github.com/TerraScale/ts-orchestrator", branch: "main" }],
}, { now: Date.now(), id: baseProj.id, projects: [baseProj], servers: all("server"), catalog: () => ({ models: [], providers: [], at: Date.now() }) })
need(isMultiRepo(multiProj), "Updated project must be multi-repo")
need(multiProj.repos?.length === 1 && multiProj.repos[0]!.id === "ts-orchestrator", "Extra repo id derived cleanly")
need(projectRepos(multiProj).length === 2, "projectRepos returns primary + extra")
need(repoGitId(multiProj.id, primaryRepo(multiProj)) === multiProj.id, "Primary git ID preserves legacy project.id")
need(repoGitId(multiProj.id, projectRepos(multiProj)[1]!) === `${multiProj.id}--ts-orchestrator`, "Extra git ID is projectId--repoId")

// Reject duplicate URL
let dupRejected = false
try {
  projectChange(baseProj, { id: baseProj.id, repos: [{ url: "https://github.com/TerraScale/terrascale.git" }] },
    { now: Date.now(), id: baseProj.id, projects: [baseProj], servers: all("server"), catalog: () => ({ models: [], providers: [], at: Date.now() }) })
} catch { dupRejected = true }
need(dupRejected, "Duplicate repository URL must be rejected")

save("project", { ...multiProj, members: ["u-member"] })

// Member cannot change repos
let memberBlocked = false
try {
  allow({ id: "u-member", owner: false }, "project", { id: multiProj.id, repos: [] })
} catch (e) {
  memberBlocked = String(e).includes("Only the owner can do that.")
}
need(memberBlocked, "Members must not be allowed to modify project repos")

// Member view hides extra repo names from other Gods
const otherProj = save("project", {
  ...projectChange(undefined, { url: "https://github.com/OtherOrg/other", name: "Other", branch: "main" },
    { now: Date.now(), id: "p-other", projects: all("project"), servers: all("server"), catalog: () => ({ models: [], providers: [], at: Date.now() }) }),
  members: ["u-member"],
})
const masked = onlyOf(otherProj, "Check ts-orchestrator status")
need(!masked.includes("ts-orchestrator"), `Other workspace member must not see extra repo name: ${masked}`)

// GitHub workspacesOf matches both primary and extra repo
need(workspacesOf("TerraScale/terrascale").some(p => p.id === multiProj.id), "workspacesOf matches primary repo")
need(workspacesOf("TerraScale/ts-orchestrator").some(p => p.id === multiProj.id), "workspacesOf matches extra repo")

// God prompt includes both repos on first turn AND on delta turn when repos are added to an existing thread
const note1 = save("message", { id: "m1", project: multiProj.id, from: "you", by: "u-owner", text: "Check both repos", at: Date.now(), note: "open" })
const turnSingle = buildTurn(baseProj, [note1 as any], "", { on: false, skills: [] }, undefined)
need(!turnSingle.message.includes("ts-orchestrator"), "Single-repo God prompt omits multi-repo section")
const turnDelta = buildTurn(multiProj, [note1 as any], "", { on: false, skills: [] }, turnSingle.told)
need(turnDelta.message.includes("ts-orchestrator") && turnDelta.message.includes(`~/ichor/projects/${multiProj.id}--ts-orchestrator`),
  "Delta God turn immediately delivers newly added repository and local checkout path")

// 2. Leader planning & cross-repo parallel file ordering
const leaderPrompt = prompts.leader(multiProj, { id: "q-p", n: 1, project: multiProj.id, title: "Sync schema", goal: "Update both repos", state: "planning", round: 1, at: Date.now() }, { brief: "", tavern: "", files: "" })
need(leaderPrompt.includes("ts-orchestrator") && leaderPrompt.includes('"repo":""'), "Leader prompt includes multi-repo list and repo task field")

const parsedTasks = readTasks([
  { n: 1, repo: "terrascale", title: "Update terrascale README", brief: "Edit README", role: "builder", files: ["README.md"], after: [] },
  { n: 2, repo: "ts-orchestrator", title: "Update orchestrator README", brief: "Edit README", role: "builder", files: ["README.md"], after: [] },
  { n: 3, repo: "ts-orchestrator", title: "Second orchestrator README edit", brief: "Edit README again", role: "builder", files: ["README.md"], after: [] },
], multiProj)
need(parsedTasks[0]!.repo === undefined, "Primary repo task omits repo field")
need(parsedTasks[1]!.repo === "ts-orchestrator", "Extra repo task stores repo id")
need(!parsedTasks[1]!.after.includes(1), "Same filename in DIFFERENT repos must NOT serialize tasks")
need(parsedTasks[2]!.after.includes(2), "Same filename in SAME repo MUST serialize tasks")
const ordered = fileOrder(parsedTasks as any)
need(!ordered.sharedPath(1, 2) && ordered.sharedPath(2, 3) === "README.md", "fileOrder distinguishes repos cleanly")

// 3. Real 2-repo Git quest lifecycle: branch -> task commits -> merge -> judge join -> prove -> changes -> land -> cleanup -> take-back
const repoA = makeBareRepo("terrascale", {
  "app.txt": "v1\n",
  "check.sh": "#!/bin/sh\ngrep -q '^v2$' app.txt\n",
})
const repoB = makeBareRepo("ts-orchestrator", {
  "orch.txt": "v1\n",
  "check.sh": "#!/bin/sh\ngrep -q '^v2$' orch.txt\n",
})

const localProj = save("project", {
  ...multiProj,
  id: "p-local-multi",
  name: "TerraScaleLocal",
  url: repoA.bare,
  branch: "main",
  push: "alone",
  repos: [{ id: "ts-orchestrator", name: "ts-orchestrator", url: repoB.bare, branch: "main" }],
})

const q = save("quest", {
  id: "q-multi-1",
  n: 1,
  project: localProj.id,
  title: "Upgrade protocol across terrascale and ts-orchestrator",
  goal: "Bump app.txt and orch.txt to v2 in both repos.",
  state: "working",
  round: 1,
  at: Date.now(),
}) as any

const t1 = save("task", {
  id: "q-multi-1-1",
  quest: q.id,
  n: 1,
  title: "Bump terrascale app.txt",
  brief: "Set app.txt to v2",
  role: "builder",
  files: ["app.txt"],
  prove: [{ run: "sh check.sh", before: true, files: [] }],
  after: [],
  state: "running",
  tries: 1,
  run: { server: "local", thread: "th-1", link: "", model: "test/m", branch: "ichor/q1-1-aaa", started: Date.now(), ended: Date.now() },
}) as any

const t2 = save("task", {
  id: "q-multi-1-2",
  quest: q.id,
  n: 2,
  repo: "ts-orchestrator",
  title: "Bump ts-orchestrator orch.txt",
  brief: "Set orch.txt to v2",
  role: "builder",
  files: ["orch.txt"],
  prove: [{ run: "sh check.sh", before: true, files: [] }],
  after: [],
  state: "running",
  tries: 1,
  run: { server: "local", thread: "th-2", link: "", model: "test/m", repo: "ts-orchestrator", branch: "ichor/q1-2-bbb", started: Date.now(), ended: Date.now() },
}) as any

need(questTouchedRepos(localProj, [t1, t2], q).length === 2, "Quest touches both repositories")

// 3a. Create quest branch ichor/q1 in BOTH bare repos
need(await ensureQuestBranches(localProj, q, [t1, t2], { reset: true }) === "ok", "ensureQuestBranches creates ichor/q1 in both repos")
need(sh(repoA.bare, "git", "rev-parse", "--verify", "refs/heads/ichor/q1") === repoA.head, "Repo A has ichor/q1 at main")
need(sh(repoB.bare, "git", "rev-parse", "--verify", "refs/heads/ichor/q1") === repoB.head, "Repo B has ichor/q1 at main")

// 3b. Simulate builders pushing task branches to each repo
sh(repoA.work, "git", "checkout", "-b", "ichor/q1-1-aaa", "main")
writeFileSync(join(repoA.work, "app.txt"), "v2\n")
sh(repoA.work, "git", "add", "app.txt")
sh(repoA.work, "git", "commit", "-m", "Bump app.txt to v2")
sh(repoA.work, "git", "push", "-q", "origin", "HEAD:refs/heads/ichor/q1-1-aaa")

sh(repoB.work, "git", "checkout", "-b", "ichor/q1-2-bbb", "main")
writeFileSync(join(repoB.work, "orch.txt"), "v2\n")
sh(repoB.work, "git", "add", "orch.txt")
sh(repoB.work, "git", "commit", "-m", "Bump orch.txt to v2")
sh(repoB.work, "git", "push", "-q", "origin", "HEAD:refs/heads/ichor/q1-2-bbb")

// 3c. Resolve task refs and merge each task into its repo's ichor/q1
const [ref1, ref2] = await Promise.all([
  partRefs(localProj, "ichor/q1", "ichor/q1-1-aaa", t1.repo),
  partRefs(localProj, "ichor/q1", "ichor/q1-2-bbb", t2.repo),
])
need(ref1.ready && !!ref1.commit, "partRefs resolved repo A task commit")
need(ref2.ready && !!ref2.commit, "partRefs resolved repo B task commit")

const t1Saved = save("task", { ...t1, commit: ref1.commit, base: ref1.base, proved: ref1.commit }) as any
const t2Saved = save("task", { ...t2, commit: ref2.commit, base: ref2.base, proved: ref2.commit }) as any
await mergeAndFinish(localProj, q, t1Saved, "ichor/q1")
await mergeAndFinish(localProj, q, t2Saved, "ichor/q1")
need(get("task", t1.id)?.state === "done" && get("task", t2.id)?.state === "done", "Both repo tasks merged into ichor/q1 and marked done")

// 3d. Join both repos for Angel review & verify multi-repo Angel prompt context
const joined = await joinReposForJudging(localProj, q, [get("task", t1.id)!, get("task", t2.id)!], false)
need(joined.ok, "joinReposForJudging succeeded across both repos")
const qJudging = save("quest", { ...q, state: "judging", commit: joined.primaryCommit, repos: joined.repos }) as any
const angelCtx = multiRepoJudgeContext(localProj, qJudging, [get("task", t1.id)!, get("task", t2.id)!])
need(!!angelCtx && angelCtx.includes("terrascale") && angelCtx.includes("ts-orchestrator"), "Angel context includes diff commands for both repos")

// 3e. Real per-repo proving (`before: true` fails on v1 main, passes on v2 quest commit) in BOTH repos
const [rA, rB] = projectRepos(localProj)
const proofA = await prove(localProj, {
  quest: q.id,
  repo: rA,
  commit: joined.repos[rA!.id]!.commit!,
  base: repoA.head,
  wants: [{ run: "sh check.sh", before: true, files: [] }],
})
need(!("wait" in proofA) && proofA.proofs[0]?.state === "ok" && proofA.proofs[0].before?.code === 1 && proofA.proofs[0].now?.code === 0,
  "Repo A proof failed on old code (exit 1) and passed on new code (exit 0)")

const proofB = await prove(localProj, {
  quest: q.id,
  repo: rB,
  commit: joined.repos[rB!.id]!.commit!,
  base: repoB.head,
  wants: [{ run: "sh check.sh", before: true, files: [] }],
})
need(!("wait" in proofB) && proofB.proofs[0]?.state === "ok" && proofB.proofs[0].repo === "ts-orchestrator" && proofB.proofs[0].before?.code === 1 && proofB.proofs[0].now?.code === 0,
  "Repo B proof tagged with repo id, failed on old code (exit 1) and passed on new code (exit 0)")

// 3f. Multi-repo Changes API: views list both repos, both repo summaries return the right files & patches
const ownerMe = { id: "u-owner", owner: true } as any
const viewsRes = await changesRoute(new Request("http://localhost/changes/q-multi-1/views"), new URL("http://localhost/changes/q-multi-1/views"), ownerMe)
need(viewsRes.status === 200, `changes views returned ${viewsRes.status}`)
const viewsBody = await viewsRes.json() as { views: { id: string; title: string }[]; commits: { sha: string; repo?: string }[] }
need(viewsBody.views.some(v => v.id === "quest") && viewsBody.views.some(v => v.id === "repo-ts-orchestrator"),
  `Multi-repo changes views must include quest and repo-ts-orchestrator: ${JSON.stringify(viewsBody.views)}`)

const sumARes = await changesRoute(new Request("http://localhost/changes/q-multi-1/quest"), new URL("http://localhost/changes/q-multi-1/quest"), ownerMe)
const sumA = await sumARes.json() as { files: { path: string }[]; mark: string }
need(sumA.files.some(f => f.path === "app.txt"), "Primary repo changes summary lists app.txt")

const sumBRes = await changesRoute(new Request("http://localhost/changes/q-multi-1/repo-ts-orchestrator"), new URL("http://localhost/changes/q-multi-1/repo-ts-orchestrator"), ownerMe)
const sumB = await sumBRes.json() as { files: { path: string }[]; mark: string }
need(sumB.files.some(f => f.path === "orch.txt"), "Extra repo changes summary lists orch.txt")

const patchBUrl = new URL(`http://localhost/changes/q-multi-1/repo-ts-orchestrator/file?mark=${encodeURIComponent(sumB.mark)}&path=orch.txt`)
const patchBRes = await changesRoute(new Request(patchBUrl), patchBUrl, ownerMe)
need(patchBRes.status === 200, "Extra repo file patch returned 200")
const patchB = await patchBRes.json() as { patch: string }
need(patchB.patch.includes("+v2") && patchB.patch.includes("-v1"), "Extra repo file patch shows exact diff")

// 3g. Land multi-repo quest to BOTH bare repos' main branches
save("quest", {
  ...qJudging,
  state: "pushing",
  passed: qJudging.commit,
  provedCommit: qJudging.commit,
  repos: {
    [rA!.id]: { ...joined.repos[rA!.id], passed: joined.repos[rA!.id]!.commit, provedCommit: joined.repos[rA!.id]!.commit },
    [rB!.id]: { ...joined.repos[rB!.id], passed: joined.repos[rB!.id]!.commit, provedCommit: joined.repos[rB!.id]!.commit },
  },
})
await land(localProj)
const delivered = get("quest", q.id)!
need(delivered.state === "delivered", `Expected quest delivered after multi-repo land, got ${delivered.state} (${delivered.why ?? ""})`)
need(sh(repoA.bare, "git", "show", "main:app.txt") === "v2", "Repo A main branch updated to v2")
need(sh(repoB.bare, "git", "show", "main:orch.txt") === "v2", "Repo B main branch updated to v2")
need(!!delivered.repos?.[rA!.id]?.landing?.pushed && !!delivered.repos?.[rB!.id]?.landing?.pushed, "Both repos recorded durable pushed state")

// 3h. Cleanup deletes quest branches in BOTH bare repos
await dropQuestBranchesAcrossRepos(localProj, delivered as any, { B: "ichor/q1", PARKED: "", KEEP: "" }, `[ -z "$refs" ] || git push -q origin --delete $refs`, true)
need(!sh(repoA.bare, "git", "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q1*"), "Repo A quest branches deleted")
need(!sh(repoB.bare, "git", "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q1*"), "Repo B quest branches deleted")

// 3i. Take-back reverts BOTH repos cleanly
const tbA = await takeBack(localProj, { from: repoA.head, commit: delivered.repos![rA!.id]!.commit!, n: 1, title: delivered.title })
const tbB = await takeBack(localProj, { repo: "ts-orchestrator", from: repoB.head, commit: delivered.repos![rB!.id]!.commit!, n: 1, title: delivered.title })
need("back" in tbA && "back" in tbB, "Take-back succeeded on both repos")
need(sh(repoA.bare, "git", "show", "main:app.txt") === "v1", "Repo A main reverted back to v1")
need(sh(repoB.bare, "git", "show", "main:orch.txt") === "v1", "Repo B main reverted back to v1")

console.log("Multi-repo: validation, privacy, God prompt delta, parallel planning, 2-repo Git lifecycle, proofs, Changes API, landing, cleanup and take-back passed.")
