/**
 * Reproducible historical replay of Quest 14's comparison (`eae9aa4f` against `bfd87765`)
 * using isolated checkouts and Ichor's actual proof selection and execution path.
 * Exports the pure redirect-failure verdict check so fast regressions can import and test it
 * without starting the historical replay or requiring Quest 14's historical Git commits.
 */
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { classifyBeforeOutputFailure } from "../src/proof-evidence.ts"
import type { Project, Proof, ProofRun, Server, Task } from "../src/types.ts"
import { spawnGroup, tracker } from "./side.ts"

export const REDIRECT_SCENARIO = "agent question: tool question redirected to text, asked twice, and two questions at once"
export const REDIRECT_ASSERTION = "Engine must send the tool-redirect text once."
export const REDIRECT_FAIL_LINE = `FAIL ${REDIRECT_SCENARIO}: ${REDIRECT_ASSERTION}`
export const NO_REPEAT_SCENARIO = "agent question: approval, Try again, and t3.send no-repeat"

export type RedirectReplayVerdictInput = {
  state: Proof["state"]
  why?: string
  before?: Pick<ProofRun, "code" | "late" | "error"> & { last?: string }
  beforeOutput: string
  now?: Pick<ProofRun, "code" | "late" | "error">
}

export type RedirectReplayVerdict =
  | { ok: true; matchedFailLine: string }
  | { ok: false; why: string }

const ANSI_ESCAPE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b(?:[()#%*+][0-9A-Za-z]|[@-Z\\-_])/g
const STORAGE_HEADER_META = /^(?:exit (?:\d+|timeout)|error) · /
const TIMEOUT_OUTPUT_LINE = /^(?:(?:FAIL\s+.*?:|error:|Error:|fatal:)\s*.*\b(?:timed out|ETIMEDOUT|time limit)\b|Timed out\b|Stopped after \d+ minutes? \(time limit\))/i
const LEFT_BEHIND_LINE = /^Temporary folder was left behind:/

function stripProofHeader(raw: string): string {
  const normalized = raw.replace(ANSI_ESCAPE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = normalized.split("\n")
  if (lines.length >= 2 && lines[0]!.startsWith("$ ") && STORAGE_HEADER_META.test(lines[1]!)) {
    const start = lines[2] === "" ? 3 : 2
    return lines.slice(start).join("\n")
  }
  return normalized
}

/**
 * Validates the Quest 14 historical comparison verdict for the redirected tool-question scenario.
 * Requires the old run to exit with 1, have no infrastructure/import error or timeout, and emit
 * the exact unindented FAIL line for the redirected tool-question scenario ending in
 * `Engine must send the tool-redirect text once.`, while the candidate passes with exit 0.
 */
export function checkRedirectReplayVerdict(input: RedirectReplayVerdictInput): RedirectReplayVerdict {
  const { before, now } = input
  if (!before) {
    return { ok: false, why: "before run is missing" }
  }
  if (before.error) {
    return { ok: false, why: `before run had infrastructure/startup error: ${before.error}` }
  }
  if (before.late) {
    return { ok: false, why: "before run timed out" }
  }
  if (before.code !== 1) {
    return { ok: false, why: `before run must exit with 1, got ${String(before.code)}` }
  }

  const body = stripProofHeader(input.beforeOutput ?? "")
  if (!body.trim()) {
    return { ok: false, why: "before run produced empty output" }
  }

  const classified = classifyBeforeOutputFailure(body)
    ?? (before.last ? classifyBeforeOutputFailure(before.last) : undefined)
  if (classified) {
    return { ok: false, why: `before run had infrastructure/import error or timeout: ${classified}` }
  }

  const lines = body.split("\n").map(line => line.replace(/[ \t]+$/, ""))

  const timeoutLine = lines.find(line => TIMEOUT_OUTPUT_LINE.test(line.trim()))
  if (timeoutLine) {
    return { ok: false, why: `before run timed out: ${timeoutLine.trim()}` }
  }

  const leftBehind = lines.find(line => LEFT_BEHIND_LINE.test(line.trim()))
  if (leftBehind) {
    return { ok: false, why: `before run had infrastructure cleanup failure: ${leftBehind.trim()}` }
  }

  if (lines.some(line => line.startsWith(`PASS ${REDIRECT_SCENARIO}`))) {
    return { ok: false, why: "before run reported PASS for the redirected tool-question scenario" }
  }

  const failLines = lines.filter(line => line.startsWith("FAIL "))
  const unrelatedFail = failLines.find(line => line !== REDIRECT_FAIL_LINE)
  if (unrelatedFail) {
    return { ok: false, why: `before run failed with unrelated assertion: ${unrelatedFail}` }
  }

  const matchedFailLine = failLines.find(line => line === REDIRECT_FAIL_LINE)
  if (!matchedFailLine) {
    return {
      ok: false,
      why: `before run did not emit expected FAIL line (${REDIRECT_FAIL_LINE})`,
    }
  }

  if (!now) {
    return { ok: false, why: "candidate run is missing" }
  }
  if (now.error) {
    return { ok: false, why: `candidate run errored: ${now.error}` }
  }
  if (now.late) {
    return { ok: false, why: "candidate run timed out" }
  }
  if (now.code !== 0) {
    return { ok: false, why: `candidate must pass with exit 0, got ${String(now.code)}` }
  }
  if (input.state !== "ok") {
    return {
      ok: false,
      why: `repaired comparison verdict must be ok, got ${input.state}${input.why ? `: ${input.why}` : ""}`,
    }
  }

  return { ok: true, matchedFailLine }
}

const CANDIDATE = "eae9aa4fedc81af719244aeca4578588772b00cf12a5f3441660d254679ec285"
const BASE = "bfd87765023248c536a191e4b7e86f29dd31baa22cbdc3390def30d0447fd602"
const REPO_DIR = join(import.meta.dir, "..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function gitWithEnv(args: string[], cwd?: string, env?: Record<string, string | undefined>): { ok: boolean; out: string; err: string } {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
  return {
    ok: r.exitCode === 0,
    out: new TextDecoder().decode(r.stdout).trim(),
    err: new TextDecoder().decode(r.stderr).trim(),
  }
}

function git(args: string[], cwd?: string): string {
  const r = gitWithEnv(args, cwd)
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err || r.out}`)
  return r.out
}

function hasCommit(sha: string, dir = REPO_DIR): boolean {
  return gitWithEnv(["cat-file", "-e", `${sha}^{commit}`], dir).ok
}

async function runHistoricalReplay(): Promise<void> {
  const root = process.env.ICHOR_Q14_REPLAY_ROOT
  if (!root) {
    const track = tracker()
    const tmp = mkdtempSync("/tmp/ichor-q14-replay-")
    track.addDir(tmp)
    const realHome = process.env.HOME ?? ""
    const bunCache = process.env.BUN_INSTALL_CACHE_DIR
      || (realHome && existsSync(`${realHome}/.bun/install/cache`) ? `${realHome}/.bun/install/cache` : "")
    const realGitConfig = process.env.GIT_CONFIG_GLOBAL
      || (realHome && existsSync(`${realHome}/.gitconfig`) ? `${realHome}/.gitconfig` : "")
    const env: Record<string, string> = {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_TEST: "1",
      ICHOR_Q14_REPLAY_ROOT: tmp,
      ...(bunCache ? { BUN_INSTALL_CACHE_DIR: bunCache } : {}),
      ...(realHome ? { ICHOR_Q14_REPLAY_REAL_HOME: realHome } : {}),
      ...(realGitConfig ? { ICHOR_Q14_REPLAY_GIT_CONFIG: realGitConfig } : {}),
      ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
      ...(process.env.GIT_SSH_COMMAND ? { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND } : {}),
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
  const { prove, proofText } = await import("../src/proving.ts")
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
  const objectFormat = gitWithEnv(["rev-parse", "--show-object-format"], REPO_DIR).out || "sha256"
  git(["init", "--bare", "-q", `--object-format=${objectFormat}`, bareMirror])
  const localRefs: string[] = []
  if (hasCommit(BASE, REPO_DIR)) localRefs.push(`${BASE}:refs/heads/q14-base`)
  if (hasCommit(CANDIDATE, REPO_DIR)) localRefs.push(`${CANDIDATE}:refs/heads/q14-candidate`)
  if (localRefs.length) git(["push", "-q", bareMirror, ...localRefs], REPO_DIR)
  if (!hasCommit(BASE, bareMirror) || !hasCommit(CANDIDATE, bareMirror)) {
    const originUrl = gitWithEnv(["config", "--get", "remote.origin.url"], REPO_DIR).out
    if (originUrl) {
      const fetchEnv: Record<string, string | undefined> = {
        ...process.env,
        ...(process.env.ICHOR_Q14_REPLAY_REAL_HOME ? { HOME: process.env.ICHOR_Q14_REPLAY_REAL_HOME } : {}),
        GIT_TERMINAL_PROMPT: "0",
        ...(process.env.ICHOR_Q14_REPLAY_GIT_CONFIG ? { GIT_CONFIG_GLOBAL: process.env.ICHOR_Q14_REPLAY_GIT_CONFIG } : {}),
      }
      gitWithEnv(["fetch", "-q", originUrl, `${BASE}:refs/heads/q14-base`, `${CANDIDATE}:refs/heads/q14-candidate`], bareMirror, fetchEnv)
      if (!hasCommit(BASE, bareMirror) || !hasCommit(CANDIDATE, bareMirror)) {
        gitWithEnv(["fetch", "-q", originUrl, "refs/heads/ichor/q14:refs/heads/q14-branch"], bareMirror, fetchEnv)
      }
    }
  }
  if (!hasCommit(CANDIDATE, bareMirror) || !hasCommit(BASE, bareMirror)) {
    console.error(`Historical commits unavailable in ${REPO_DIR}: candidate=${CANDIDATE.slice(0, 8)} (${hasCommit(CANDIDATE, bareMirror)}), base=${BASE.slice(0, 8)} (${hasCommit(BASE, bareMirror)})`)
    process.exit(1)
  }
  git(["update-ref", "refs/heads/q14-base", BASE], bareMirror)
  git(["update-ref", "refs/heads/q14-candidate", CANDIDATE], bareMirror)

  const baseTree = git(["rev-parse", `${BASE}^{tree}`], bareMirror)
  const candidateTree = git(["rev-parse", `${CANDIDATE}^{tree}`], bareMirror)
  const q1Blob = git(["rev-parse", `${CANDIDATE}:${q1File}`], bareMirror)
  const helperBlob = git(["rev-parse", `${CANDIDATE}:${helperFile}`], bareMirror)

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
    const beforeMedia = proof.before?.out ? await read(proof.before.out) : undefined
    const beforeOut = beforeMedia ? new TextDecoder().decode(beforeMedia.bytes) : ""
    const verdict = checkRedirectReplayVerdict({
      state: proof.state,
      why: proof.why,
      before: proof.before,
      beforeOutput: beforeOut,
      now: proof.now,
    })

    console.log("\n=== 2. Repaired comparison (eae9aa4f vs bfd87765) ===")
    console.log(`Base: ${BASE.slice(0, 8)} (actual ${(proof.before?.commit ?? "").slice(0, 8)}, tree ${(proof.before?.tree ?? "").slice(0, 8)}) | Candidate: ${CANDIDATE.slice(0, 8)} (actual ${(proof.now?.commit ?? "").slice(0, 8)}, tree ${(proof.now?.tree ?? "").slice(0, 8)})`)
    console.log(`Manifest: ${manifest.join(", ")}`)
    console.log(`Before exit: ${proof.before?.code} (error=${proof.before?.error ?? "none"}, late=${proof.before?.late ? "true" : "false"}) | Now exit: ${proof.now?.code} | State: ${proof.state}`)
    if (verdict.ok) {
      console.log(`Matched failure line: ${verdict.matchedFailLine}`)
    } else {
      console.log(`Verdict rejected: ${verdict.why}`)
    }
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
    need(
      proof.before?.commit === BASE && proof.before?.tree === baseTree && proof.before?.from === CANDIDATE,
      `before run must execute on unchanged old checkout ${BASE.slice(0, 8)} (tree ${baseTree.slice(0, 8)}) with helpers from ${CANDIDATE.slice(0, 8)}, got commit=${proof.before?.commit} tree=${proof.before?.tree} from=${proof.before?.from}`,
    )
    need(
      proof.now?.commit === CANDIDATE && proof.now?.tree === candidateTree,
      `candidate run must execute on ${CANDIDATE.slice(0, 8)} (tree ${candidateTree.slice(0, 8)}), got commit=${proof.now?.commit} tree=${proof.now?.tree}`,
    )
    need(verdict.ok, verdict.ok ? "" : verdict.why)

    // --- Step 3: Verify simulated t3.send no-repeat scenario on eae9aa4f (real-provider measurements remain optional) ---
    const q2Src = git(["show", `${CANDIDATE}:${q2File}`], bareMirror)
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
    const noRepeatMedia = p2.now?.out ? await read(p2.now.out) : undefined
    const noRepeatOut = noRepeatMedia ? new TextDecoder().decode(noRepeatMedia.bytes) : ""
    console.log("\n=== 3. Simulated t3.send no-repeat on eae9aa4f ===")
    console.log(`Now exit: ${p2.now?.code} | State: ${p2.state}`)
    console.log(await proofText(p2, 1_500))
    need(p2.state === "ok" && p2.now?.code === 0, `t3.send no-repeat must pass on eae9aa4f: ${p2.why ?? ""}`)
    need(
      noRepeatOut.includes(`PASS ${NO_REPEAT_SCENARIO} (`),
      `t3.send no-repeat must report PASS for "${NO_REPEAT_SCENARIO}":\n${noRepeatOut}`,
    )
  } finally {
    clearInterval(renewLoad)
  }

  console.log("\nHistorical replay completed successfully.")
  process.exit(0)
}

if (import.meta.main) {
  await runHistoricalReplay()
}
