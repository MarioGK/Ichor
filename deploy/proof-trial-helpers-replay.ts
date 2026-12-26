/**
 * Reproducible historical replay of Quest 14's comparison (`eae9aa4f` against `bfd87765`)
 * using isolated checkouts and Ichor's actual proof selection and execution path.
 * Separate from the fast regression (`deploy/tests/proof-trial-helpers.ts`) so fresh checkouts
 * without Quest 14's historical commits stay fast and self-contained.
 */
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Project, Server, Task } from "../src/types.ts"
import { spawnGroup, tracker } from "./side.ts"

const CANDIDATE = "eae9aa4fedc81af719244aeca4578588772b00cf12a5f3441660d254679ec285"
const BASE = "bfd87765023248c536a191e4b7e86f29dd31baa22cbdc3390def30d0447fd602"
const REPO_DIR = join(import.meta.dir, "..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function git(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out.trim()
}

function hasCommit(sha: string): boolean {
  const r = Bun.spawnSync(["git", "cat-file", "-e", `${sha}^{commit}`], { cwd: REPO_DIR, stdout: "pipe", stderr: "pipe" })
  return r.exitCode === 0
}

const root = process.env.ICHOR_Q14_REPLAY_ROOT
if (!root) {
  if (!hasCommit(CANDIDATE) || !hasCommit(BASE)) {
    console.error(`Historical commits unavailable in ${REPO_DIR}: candidate=${CANDIDATE.slice(0, 8)} (${hasCommit(CANDIDATE)}), base=${BASE.slice(0, 8)} (${hasCommit(BASE)})`)
    process.exit(1)
  }
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-q14-replay-")
  track.addDir(tmp)
  const realHome = process.env.HOME ?? ""
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_Q14_REPLAY_ROOT: tmp,
    ...(realHome && existsSync(`${realHome}/.bun/install/cache`)
      ? { BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? `${realHome}/.bun/install/cache` }
      : {}),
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-q14-replay-"), "HOME is not isolated.")
writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Replay\n\temail = replay@localhost\n[init]\n\tdefaultBranch = main\n")

const { planProveAll, mergeQuestProofs } = await import("../src/proof-comparison.ts")
const { classifyBeforeOutputFailure, prove, proofText } = await import("../src/proving.ts")
const { read } = await import("../src/media.ts")
const { get, save, show } = await import("../src/store.ts")

const bunExe = process.execPath
const q1File = "deploy/trials/agent-question-1.ts"
const q2File = "deploy/trials/agent-question-2.ts"
const helperFile = "deploy/trial-t3.ts"
const redirectCmd = `ICHOR_TRIAL_JOBS=4 ${bunExe} deploy/trial.ts 'tool question redirected to text'`
const noRepeatCmd = `ICHOR_TRIAL_JOBS=4 ${bunExe} deploy/trial.ts 't3.send no-repeat'`

// Create a local bare mirror containing both named commits without touching the working repo.
const bareMirror = `${root}/q14-mirror.git`
git(["init", "--bare", "-q", bareMirror])
git(["push", "-q", bareMirror, `${BASE}:refs/heads/q14-base`, `${CANDIDATE}:refs/heads/q14-candidate`], REPO_DIR)

const q1Blob = git(["rev-parse", `${CANDIDATE}:${q1File}`], REPO_DIR)
const helperBlob = git(["rev-parse", `${CANDIDATE}:${helperFile}`], REPO_DIR)

// --- Step 1: Reproduce the missing import with the incomplete scenario-only manifest ---
{
  const incompleteWt = `${root}/incomplete-wt`
  const incompleteHome = `${root}/incomplete-home`
  mkdirSync(incompleteHome, { recursive: true })
  git(["worktree", "add", "-q", "--detach", incompleteWt, BASE], bareMirror)
  try {
    git(["checkout", CANDIDATE, "--", q1File], incompleteWt)
    if (existsSync(join(REPO_DIR, "node_modules")) && !existsSync(join(incompleteWt, "node_modules"))) {
      symlinkSync(join(REPO_DIR, "node_modules"), join(incompleteWt, "node_modules"))
    }
    const r = Bun.spawnSync([bunExe, "deploy/trial.ts", "tool question redirected to text"], {
      cwd: incompleteWt,
      env: {
        PATH: process.env.PATH!,
        HOME: incompleteHome,
        ICHOR_HOME: `${incompleteHome}/ichor`,
        T3CODE_HOME: `${incompleteHome}/t3`,
        ICHOR_TEST: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const combined = `${new TextDecoder().decode(r.stdout)}\n${new TextDecoder().decode(r.stderr)}`.trim()
    need(r.exitCode !== 0, "incomplete manifest must fail")
    need(combined.includes("Cannot find module '../trial-t3.ts'"), `expected missing import error, got:\n${combined}`)
    need(!!classifyBeforeOutputFailure(combined), "missing import must be classified inconclusive")
    console.log("=== 1. Incomplete manifest reproduction ===")
    console.log(`Base: ${BASE.slice(0, 8)} | Candidate: ${CANDIDATE.slice(0, 8)}`)
    console.log(`Before files: ${q1File}@${q1Blob.slice(0, 8)}`)
    console.log(`Exit: ${r.exitCode}`)
    console.log(combined)
  } finally {
    git(["worktree", "remove", "--force", incompleteWt], bareMirror)
  }
}

// --- Step 2: Run the actual selection + prove() path with repeated Quest 14 declarations ---
const freshLoad = () => ({
  at: Date.now(),
  online: true,
  cores: 4,
  load1: 0.1,
  freeGb: 16,
  totalGb: 32,
  diskGb: 100,
})
const localServer: Server = save("server", {
  id: "local",
  ssh: null,
  on: true,
  load: freshLoad(),
})
const renewLoad = setInterval(() => {
  const cur = get("server", localServer.id)
  if (cur) show("server", { ...cur, load: freshLoad() })
}, 1_000)
renewLoad.unref()

try {
  const project: Project = save("project", {
    id: "proj-q14-replay",
    name: "Ichor Q14 Replay",
    url: bareMirror,
    branch: "q14-base",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })

  const tasks: Task[] = [
    {
      id: "q14-66", quest: "q14", n: 66, title: "Repair with helper", brief: "b", role: "repair",
      base: BASE, after: [], state: "done", tries: 1,
      prove: [{ run: redirectCmd, before: true, files: [q1File, helperFile], minutes: 5 }],
    },
    {
      id: "q14-67", quest: "q14", n: 67, title: "Later scenario-only repair", brief: "b", role: "repair",
      base: CANDIDATE, after: [], state: "done", tries: 1,
      prove: [{ run: redirectCmd, before: true, files: [q1File], minutes: 5 }],
    },
  ]

  const batch = planProveAll([{ id: "q14", tasks }], { main: BASE })
  const res = await prove(project, {
    commit: CANDIDATE,
    wants: batch.wants,
    bases: batch.bases,
    ids: ["P1"],
  })
  need("proofs" in res, `prove returned wait: ${"wait" in res ? res.wait : ""}`)
  const merged = mergeQuestProofs(batch.plans[0]!.plan, [res.proofs[0]!])
  const proof = merged[0]!

  const manifest = (proof.before?.files ?? []).map(f => `${f.path}@${(f.blob ?? "").slice(0, 8)}`)
  const beforeOut = proof.before?.out ? new TextDecoder().decode((await read(proof.before.out))!.bytes) : ""

  console.log("\n=== 2. Repaired comparison (eae9aa4f vs bfd87765) ===")
  console.log(`Manifest: ${manifest.join(", ")}`)
  console.log(`Before exit: ${proof.before?.code} (error=${proof.before?.error ?? "none"}) | Now exit: ${proof.now?.code} | State: ${proof.state}`)
  console.log(await proofText(proof, 3_000))

  need(
    JSON.stringify(proof.what.files) === JSON.stringify([helperFile, q1File]),
    `expected resolved files [${helperFile}, ${q1File}], got ${JSON.stringify(proof.what.files)}`,
  )
  need(
    JSON.stringify(proof.before?.files) === JSON.stringify([
      { path: helperFile, blob: helperBlob },
      { path: q1File, blob: q1Blob },
    ]),
    `unexpected before provenance: ${JSON.stringify(proof.before?.files)}`,
  )
  need(proof.before?.code !== 0 && !proof.before?.error, `before must hit behavioral assertion without startup error: ${proof.why ?? ""}`)
  need(!beforeOut.includes("Cannot find module"), `before must not fail with missing import:\n${beforeOut}`)
  need(proof.now?.code === 0, `candidate must pass with exit 0, got ${proof.now?.code}`)
  need(proof.state === "ok", `repaired comparison verdict must be ok: ${proof.why ?? ""}`)

  // --- Step 3: Verify simulated t3.send no-repeat scenario on eae9aa4f ---
  const q2Src = git(["show", `${CANDIDATE}:${q2File}`], REPO_DIR)
  need(
    q2Src.includes("getSendCalls() === 1 && ft.runCount === 1"),
    "eae9aa4f:deploy/trials/agent-question-2.ts must retain sendCalls === 1 && ft.runCount === 1 assertions",
  )
  const noRepeatRes = await prove(project, {
    commit: CANDIDATE,
    wants: [{ run: noRepeatCmd, minutes: 5 }],
    ids: ["P2"],
  })
  need("proofs" in noRepeatRes, `no-repeat prove returned wait: ${"wait" in noRepeatRes ? noRepeatRes.wait : ""}`)
  const p2 = noRepeatRes.proofs[0]!
  console.log("\n=== 3. Simulated t3.send no-repeat on eae9aa4f ===")
  console.log(`Now exit: ${p2.now?.code} | State: ${p2.state}`)
  console.log(await proofText(p2, 1_500))
  need(p2.state === "ok" && p2.now?.code === 0, `t3.send no-repeat must pass on eae9aa4f: ${p2.why ?? ""}`)
} finally {
  clearInterval(renewLoad)
}

console.log("\nHistorical replay completed successfully.")
process.exit(0)
