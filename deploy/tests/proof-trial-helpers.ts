/**
 * Fast isolated regression for trial helper preservation and candidate dependency resolution
 * across repeated proof declarations (src/proof-comparison.ts, src/proof-trial-helpers.ts, src/proving.ts):
 * - repeated declarations preserve compatible test helpers across scenario-only, reversed, and stale-runner
 *   declarations while retaining corrected manifests and existing comparison bases
 * - resolves actual direct and transitive compatible `deploy/` helpers from the candidate commit without
 *   copying production files, unrelated helpers, unrelated scenarios, or the new runner over the old one
 * - reproduces the missing-import failure (`Cannot find module '../trial-t3.ts'`) with an incomplete manifest
 * - verifies repaired comparison runs the old runner against unchanged old production code to hit the
 *   intended behavioral assertion (exit 1, no startup error) while the candidate passes (exit 0)
 * - covers helper-only blob cache invalidation, path safety, unrelated commands, and mandatory simulated
 *   `t3.send no-repeat` assertions (sendCalls === 1 && runCount === 1).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Proof, ProofRun, Quest, Server, Task } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (!Bun.deepEquals(actual, expected, true)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const root = process.env.ICHOR_PROOF_HELPERS_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proof-helpers-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROOF_HELPERS_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proof-helpers-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Proof Helpers\n\temail = proof-helpers@localhost\n[init]\n\tdefaultBranch = main\n")

function git(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out.trim()
}

function writeRel(base: string, rel: string, content: string) {
  const full = join(base, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

const cmp = await import("../../src/proof-comparison.ts")
const { collectQuestProofs, mergeProve, mergeProveDecl, mergeQuestProofs, OLD_MAIN, planProveAll, resolveBeforeFiles } = cmp
const proving = await import("../../src/proving.ts")
const { classifyBeforeOutputFailure, prove, proofText } = proving
const { correctedProofs } = await import("../../src/move-proofs.ts")
const { read } = await import("../../src/media.ts")
const { get, save, show } = await import("../../src/store.ts")

const bunExe = process.execPath
const redirectFilter = "tool question redirected to text"
const redirectCmd = `ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts '${redirectFilter}'`
const noRepeatFilter = "t3.send no-repeat"
const q1File = "deploy/trials/agent-question-1.ts"
const q2File = "deploy/trials/agent-question-2.ts"
const helperFile = "deploy/trial-t3.ts"
const subHelperFile = "deploy/fixtures/q14-sub.ts"
const unrelatedHelperFile = "deploy/unrelated-helper.ts"
const unrelatedTrialFile = "deploy/trials/unrelated.ts"

const mkTask = (over: Partial<Task> & { n: number }): Task => ({
  id: `q14-${over.n}`,
  quest: "q14",
  title: `Task ${over.n}`,
  brief: "brief",
  role: "builder",
  after: [],
  state: "done",
  tries: 1,
  ...over,
})

const mkRun = (over: Partial<ProofRun> = {}): ProofRun => ({
  key: "stale-key",
  commit: "a".repeat(40),
  tree: "b".repeat(40),
  code: 1,
  ms: 500,
  at: 1000,
  server: "local",
  last: "FAIL stale",
  ...over,
})

// --- 1. Repeated declaration merging preserves compatible helpers without blind unioning ---
{
  // Scenario + helper followed by scenario-only (the exact Quest 14 regression).
  const keepHelper = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q1File, helperFile] },
    { run: redirectCmd, before: true, files: [q1File] },
  )
  eq(keepHelper.files, [q1File, helperFile], "later scenario-only declaration must preserve earlier compatible helper")

  // Reversed order: scenario-only followed by scenario + helper.
  const reversed = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q1File] },
    { run: redirectCmd, before: true, files: [helperFile, q1File] },
  )
  eq(reversed.files, [q1File, helperFile], "reversed declaration order yields canonical scenario+helper manifest")

  // Stale runner declaration after scenario + helper never drops helper or downgrades to deploy/trial.ts.
  const staleAfter = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q1File, helperFile] },
    { run: redirectCmd, before: true, files: ["deploy/trial.ts"] },
  )
  eq(staleAfter.files, [q1File, helperFile], "stale deploy/trial.ts declaration preserves scenario and helper")

  // Stale runner + helper followed by scenario-only replaces runner with scenario and keeps helper.
  const runnerPlusHelper = mergeProveDecl(
    { run: redirectCmd, before: true, files: ["deploy/trial.ts", helperFile] },
    { run: redirectCmd, before: true, files: [q1File] },
  )
  eq(runnerPlusHelper.files, [q1File, helperFile], "stale runner+helper followed by scenario-only keeps scenario and helper")

  // Scenario-only followed by stale runner + helper keeps scenario and adopts helper.
  const scenarioThenRunnerHelper = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q1File] },
    { run: redirectCmd, before: true, files: ["deploy/trial.ts", helperFile] },
  )
  eq(scenarioThenRunnerHelper.files, [q1File, helperFile], "scenario-only followed by runner+helper keeps scenario and helper")

  // Helper-only followed by scenario-only combines both cleanly.
  const helperThenScenario = mergeProveDecl(
    { run: redirectCmd, before: true, files: [helperFile] },
    { run: redirectCmd, before: true, files: [q1File] },
  )
  eq(helperThenScenario.files, [q1File, helperFile], "helper-only followed by scenario-only keeps both")

  // Explicit corrected helper replaces earlier helper without blindly unioning.
  const correctedHelper = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q1File, unrelatedHelperFile] },
    { run: redirectCmd, before: true, files: [q1File, helperFile] },
  )
  eq(correctedHelper.files, [q1File, helperFile], "explicit corrected helper replaces earlier helper without unioning")

  // Explicit corrected scenario replaces disjoint earlier scenario without carrying its helper blindly.
  const correctedScenario = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q2File, unrelatedHelperFile] },
    { run: redirectCmd, before: true, files: [q1File] },
  )
  eq(correctedScenario.files, [q1File], "disjoint corrected scenario does not blindly union old scenario or old helper")

  // Production files, split runner files, and traversal paths are never carried into trial manifests.
  const stripped = mergeProveDecl(
    { run: redirectCmd, before: true, files: [q1File, helperFile, "deploy/trial-kit.ts", "deploy/trial-help.ts", "deploy/trial-root.ts", "deploy/trial-run.ts"] },
    { run: redirectCmd, before: true, files: [q1File, "src/ask.ts", "deploy/../src/ask.ts", "../secret.ts"] },
  )
  eq(stripped.files, [q1File, helperFile], "production files, runner files, and path traversals are stripped")

  // Repeated declarations through mergeProve + collectQuestProofs keep ownership, bases, and helper.
  const repairTasks: Task[] = [
    mkTask({
      n: 66,
      role: "repair",
      base: "bfd87765-base",
      prove: [{ run: redirectCmd, before: true, files: [q1File, helperFile] }],
      proofs: [{ id: "P1", n: 66, what: { run: redirectCmd, before: true, files: [q1File, helperFile] }, state: "ok", before: mkRun() }],
    }),
    mkTask({
      n: 67,
      role: "repair",
      base: "later-repair-base",
      prove: [{ run: redirectCmd, before: true, files: [q1File] }],
      proofs: [{ id: "P1", n: 67, what: { run: redirectCmd, before: true, files: [q1File] }, state: "bad" }],
    }),
    mkTask({
      n: 68,
      role: "repair",
      base: "third-repair-base",
      prove: [{ run: redirectCmd, before: true, files: ["deploy/trial.ts", "src/ask.ts"] }],
    }),
  ]
  const repairPlan = collectQuestProofs(repairTasks)
  eq(repairPlan.runWants.length, 1, "repeated repair declarations deduplicate to one entry")
  eq(repairPlan.runWants[0]!.files, [q1File, helperFile], "collectQuestProofs preserves compatible helper across repeated repairs")
  eq(repairPlan.runBases, ["bfd87765-base"], "repair-only comparison retains first repair base")
  eq(repairPlan.entries[0]!.n, 66, "repair-only comparison retains first repair ownership")

  // Original builder task + later repairs always stay on OLD_MAIN while preserving helper.
  const origPlan = collectQuestProofs([
    mkTask({ n: 10, role: "builder", base: "b10", prove: [{ run: redirectCmd, before: true, files: ["deploy/trial.ts"] }] }),
    ...repairTasks,
  ])
  eq(origPlan.runBases, [OLD_MAIN], "original task proof stays on OLD_MAIN")
  eq(origPlan.entries[0]!.n, 10, "original task keeps ownership")
  eq(origPlan.runWants[0]!.files, [q1File, helperFile], "original + repairs retain scenario and compatible helper")

  // Unrelated non-trial commands preserve their explicit files unchanged.
  const nonTrial = mergeProve(
    [{ run: "bun test src/widget.test.ts", before: true, files: ["src/widget.test.ts", "src/widget-helper.ts"] }],
    [{ run: "bun test src/widget.test.ts", before: true, files: ["src/widget.test.ts"] }],
  )
  eq(nonTrial[0]!.files, ["src/widget.test.ts"], "unrelated non-trial command retains explicit replacement semantics")
}

// --- 2. Direct candidate dependency resolution in resolveBeforeFiles ---
{
  const candidate = {
    blobs: new Map<string, string>([
      ["deploy/trial.ts", "blob-runner"],
      ["deploy/trial-kit.ts", "blob-kit"],
      ["deploy/trial-help.ts", "blob-help"],
      ["deploy/trial-root.ts", "blob-root"],
      ["deploy/trial-run.ts", "blob-run"],
      [q1File, "blob-q1"],
      [q2File, "blob-q2"],
      [unrelatedTrialFile, "blob-unrel-trial"],
      [helperFile, "blob-t3"],
      [subHelperFile, "blob-sub"],
      [unrelatedHelperFile, "blob-unrel-helper"],
      ["deploy/type-only-helper.ts", "blob-type-only"],
      ["deploy/commented-helper.ts", "blob-commented"],
    ]),
    scenarios: new Map<string, readonly string[]>([
      [q1File, ["agent question: tool question redirected to text, asked twice, and two questions at once"]],
      [q2File, ["agent question: approval, Try again, and t3.send no-repeat"]],
      [unrelatedTrialFile, ["unrelated scenario"]],
    ]),
    sources: new Map<string, string>([
      [q1File, [
        `import * as ask from "../../src/ask.ts"`,
        `import type { Trial } from "../trial.ts"`,
        `import { type HelperType } from "../type-only-helper.ts"`,
        `import { scenario } from "../trial-kit.ts"`,
        `// import { nope } from "../commented-helper.ts"`,
        `/* import { alsoNope } from "../unrelated-helper.ts" */`,
        `const re = /'[^']*'/g`,
        `import {\n  agentQuestion,\n  type Turn,\n} from "../trial-t3.ts"`,
        `export const FAKE = \`import { bogus } from "../unrelated-helper.ts"\``,
      ].join("\n")],
      [helperFile, [
        `import { subTag } from "./fixtures/q14-sub.ts"`,
        `export const FAKE_T3 = \`import { x } from "./unrelated-helper.ts"\``,
        `export async function agentQuestion() { const { needsYou } = await import("../src/status.ts"); return subTag + String(Boolean(needsYou)) }`,
      ].join("\n")],
      [subHelperFile, `export const subTag = "q14-sub"\n`],
    ]),
  }

  for (const [label, declared] of [
    ["scenario-only", [q1File]],
    ["stale-runner", ["deploy/trial.ts"]],
    ["empty", []],
    ["noisy-with-runner-and-src", [q1File, "deploy/trial.ts", "deploy/trial-kit.ts", "src/ask.ts", "deploy/../src/ask.ts", unrelatedTrialFile]],
  ] as const) {
    const resolved = resolveBeforeFiles(redirectCmd, declared, candidate)
    eq(
      resolved,
      [subHelperFile, helperFile, q1File].sort(),
      `resolveBeforeFiles (${label}) selects only matching scenario and actual compatible helpers`,
    )
  }
}

// --- 3. End-to-end isolated git + prove() + planProveAll() + cache invalidation + no-repeat ---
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
  const bareRepo = `${root}/q14-origin.git`
  const workRepo = `${root}/q14-work`
  const runLog = `${root}/q14-runs.log`
  git(["init", "--bare", "-q", bareRepo])
  git(["init", "-q", workRepo])
  git(["remote", "add", "origin", bareRepo], workRepo)

  const makeRunnerSrc = (gen: "old-runner" | "new-runner") => `import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export type Trial = unknown
const dir = import.meta.dir
const trialsDir = join(dir, "trials")
const trialFiles = existsSync(trialsDir)
  ? readdirSync(trialsDir).filter(f => f.endsWith(".ts")).sort().map(f => join(trialsDir, f))
  : []
const filter = process.argv.slice(2).join(" ")
const matched = []
for (const f of trialFiles) {
  const src = readFileSync(f, "utf8")
  for (const m of src.matchAll(/^\\s*await scenario\\("([^"]+)"/gm)) {
    if (!filter || m[1].includes(filter)) matched.push({ file: f, name: m[1] })
  }
}
if (!matched.length) {
  console.error(\`No scenario matched "\${filter}".\`)
  process.exit(1)
}
let failed = 0
const kit = {
  runnerGen: ${JSON.stringify(gen)},
  need(ok, what) { if (!ok) throw new Error(what) },
  async scenario(name, fn) {
    if (filter && !name.includes(filter)) return
    try {
      await fn()
      console.log(\`PASS \${name}\`)
    } catch (e) {
      failed++
      console.error(\`FAIL \${name}: \${e instanceof Error ? e.message : String(e)}\`)
    }
  },
  log(entry) { appendFileSync(${JSON.stringify(runLog)}, \`${gen}|\${entry}\\n\`) },
}
for (const f of new Set(matched.map(x => x.file))) {
  const mod = await import(f)
  if (typeof mod.default === "function") await mod.default(kit)
}
process.exit(failed ? 1 : 0)
`

  // cBase (modeled after bfd87765): old monolithic deploy/trial.ts, NO deploy/trial-t3.ts, buggy src/ask.ts.
  writeRel(workRepo, "deploy/trial.ts", makeRunnerSrc("old-runner"))
  writeRel(workRepo, "src/status.ts", `export const needsYou = (q: { state: string; questions?: { state: string }[] }) => q.state === "working" && !!(q.questions?.some(k => k.state === "open"))\n`)
  writeRel(workRepo, "src/ask.ts", [
    `export const impl = "old-impl"`,
    `export function handleToolQuestion(pendingRequestCount: number, ids?: string[] | null) {`,
    `  // Old bug: empty/missing IDs treated as approval instead of redirecting to text.`,
    `  return pendingRequestCount > 0 && !(ids && ids.length) ? { kind: "approval", sawRedirect: false } : { kind: "asked", sawRedirect: true }`,
    `}`,
    `export function simulateNoRepeatSend() {`,
    `  // Old bug: repeats send after pending question disappears.`,
    `  return { sendCalls: 2, runCount: 2 }`,
    `}`,
  ].join("\n") + "\n")
  writeRel(workRepo, q1File, [
    `import * as askMod from "../../src/ask.ts"`,
    `export default async (t: any) => {`,
    `  const { scenario } = t`,
    `  await scenario("agent question: tool question redirected to text, asked twice, and two questions at once", async () => {`,
    `    t.log(\`\${askMod.impl}|old-q1\`)`,
    `    const r = askMod.handleToolQuestion(1, null)`,
    `    t.need(r.kind === "approval", "old test expected approval")`,
    `  })`,
    `}`,
  ].join("\n") + "\n")
  writeRel(workRepo, q2File, [
    `import * as askMod from "../../src/ask.ts"`,
    `export default async (t: any) => {`,
    `  const { scenario } = t`,
    `  await scenario("agent question: approval, Try again, and t3.send no-repeat", async () => {`,
    `    t.log(\`\${askMod.impl}|old-q2\`)`,
    `    const r = askMod.simulateNoRepeatSend()`,
    `    t.need(r.sendCalls >= 1, "old test allowed repeat")`,
    `  })`,
    `}`,
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "base commit before trial split and redirect fix"], workRepo)
  const cBase = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:main"], workRepo)

  // cHead (modeled after eae9aa4f): split runner + deploy/trial-t3.ts + transitive sub-helper + fixed src/ask.ts.
  writeRel(workRepo, "deploy/trial.ts", makeRunnerSrc("new-runner"))
  writeRel(workRepo, "deploy/trial-kit.ts", `import { newOnlySymbol } from "../src/new-only.ts"\nexport const kitCheck = newOnlySymbol\n`)
  writeRel(workRepo, "src/new-only.ts", `export const newOnlySymbol = "only-on-candidate"\n`)
  writeRel(workRepo, unrelatedHelperFile, `export const unrelatedMarker = "must-not-be-copied"\n`)
  writeRel(workRepo, subHelperFile, `export const helperVersion = "sub-v1"\n`)
  const makeTrialT3 = (tag: string) => [
    `import { helperVersion } from "./fixtures/q14-sub.ts"`,
    `export const helperTag = ${JSON.stringify(tag)} + ":" + helperVersion`,
    `export const FAKE_T3 = \`import { unrelatedMarker } from "./unrelated-helper.ts"\``,
    `export async function agentQuestion() {`,
    `  const { needsYou } = await import("../src/status.ts")`,
    `  if (!needsYou({ state: "working", questions: [{ state: "open" }] })) {`,
    `    throw new Error("An open agent question on a working quest must appear in Needs you")`,
    `  }`,
    `  return import("../src/ask.ts")`,
    `}`,
  ].join("\n") + "\n"
  writeRel(workRepo, helperFile, makeTrialT3("t3-v1"))
  writeRel(workRepo, "src/ask.ts", [
    `export const impl = "new-impl"`,
    `export function handleToolQuestion(pendingRequestCount: number, ids?: string[] | null) {`,
    `  return pendingRequestCount > 0 ? { kind: "asked", sawRedirect: true } : { kind: "none", sawRedirect: false }`,
    `}`,
    `export function simulateNoRepeatSend() {`,
    `  return { sendCalls: 1, runCount: 1 }`,
    `}`,
  ].join("\n") + "\n")
  writeRel(workRepo, q1File, [
    `import type { Trial } from "../trial.ts"`,
    `import { agentQuestion, helperTag } from "../trial-t3.ts"`,
    `export default async (t: any) => {`,
    `  const { scenario } = t`,
    `  await scenario("agent question: tool question redirected to text, asked twice, and two questions at once", async () => {`,
    `    const askMod = await agentQuestion()`,
    `    t.log(\`\${askMod.impl}|\${helperTag}|redirect\`)`,
    `    const res = askMod.handleToolQuestion(1, null)`,
    `    t.need(res.sawRedirect, "Engine must send the tool-redirect text once.")`,
    `    t.need(res.kind === "asked", "Redirected tool question must become a normal asked question.")`,
    `  })`,
    `}`,
  ].join("\n") + "\n")
  writeRel(workRepo, q2File, [
    `import type { Trial } from "../trial.ts"`,
    `import { agentQuestion, helperTag } from "../trial-t3.ts"`,
    `export default async (t: any) => {`,
    `  const { scenario } = t`,
    `  await scenario("agent question: approval, Try again, and t3.send no-repeat", async () => {`,
    `    const askMod = await agentQuestion()`,
    `    t.log(\`\${askMod.impl}|\${helperTag}|no-repeat\`)`,
    `    const res = askMod.simulateNoRepeatSend()`,
    `    t.need(res.sendCalls === 1 && res.runCount === 1, \`t3.send must not repeat after pending question disappeared: sendCalls=\${res.sendCalls} runCount=\${res.runCount}\`)`,
    `  })`,
    `}`,
  ].join("\n") + "\n")
  writeRel(workRepo, unrelatedTrialFile, [
    `import { unrelatedMarker } from "../unrelated-helper.ts"`,
    `export default async (t: any) => {`,
    `  const { scenario } = t`,
    `  await scenario("unrelated scenario", async () => {`,
    `    t.log(unrelatedMarker)`,
    `  })`,
    `}`,
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "candidate with trial-t3 helper and redirect/no-repeat fixes"], workRepo)
  const cHead = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:ichor/q14"], workRepo)

  const blobOfHead = (rel: string, commit = cHead) => git(["rev-parse", `${commit}:${rel}`], workRepo)

  // 3a. Reproduce the exact missing-import failure when only the scenario file is copied onto cBase.
  {
    const incompleteWt = `${root}/incomplete-wt`
    git(["worktree", "add", "-q", "--detach", incompleteWt, cBase], workRepo)
    try {
      git(["checkout", cHead, "--", q1File], incompleteWt)
      const badRun = Bun.spawnSync([bunExe, "deploy/trial.ts", redirectFilter], {
        cwd: incompleteWt,
        stdout: "pipe",
        stderr: "pipe",
      })
      const badOut = `${new TextDecoder().decode(badRun.stdout)}\n${new TextDecoder().decode(badRun.stderr)}`
      need(badRun.exitCode !== 0, "incomplete manifest without deploy/trial-t3.ts must fail")
      need(badOut.includes("Cannot find module '../trial-t3.ts'"), `expected missing-import error, got:\n${badOut}`)
      need(!!classifyBeforeOutputFailure(badOut), `missing-import failure must be classified inconclusive:\n${badOut}`)
    } finally {
      git(["worktree", "remove", "--force", incompleteWt], workRepo)
    }
  }

  const project: Project = save("project", {
    id: "proj-q14-helpers",
    name: "Ichor Q14 Helpers",
    url: bareRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })

  const fullRedirectCmd = `ICHOR_TRIAL_JOBS=4 ${bunExe} deploy/trial.ts '${redirectFilter}'`
  const fullNoRepeatCmd = `ICHOR_TRIAL_JOBS=4 ${bunExe} deploy/trial.ts '${noRepeatFilter}'`

  // 3b. Repeated declarations (earlier scenario+helper, later scenario-only, later stale runner + src) -> prove().
  const tasks: Task[] = [
    mkTask({
      n: 66,
      role: "repair",
      base: cBase,
      prove: [{ run: fullRedirectCmd, before: true, files: [q1File, helperFile] }],
    }),
    mkTask({
      n: 67,
      role: "repair",
      base: cHead,
      prove: [{ run: fullRedirectCmd, before: true, files: [q1File] }],
    }),
    mkTask({
      n: 68,
      role: "repair",
      base: cHead,
      prove: [{ run: fullRedirectCmd, before: true, files: ["deploy/trial.ts", "deploy/trial-kit.ts", "src/ask.ts"] }],
    }),
  ]
  const batch = planProveAll([{ id: "q14", tasks }], { main: cBase })
  eq(batch.wants.length, 1, "repeated declarations collapse to one want")
  eq(batch.wants[0]!.files, [q1File, helperFile], "planned want keeps compatible helper after scenario-only and stale-runner repeats")
  eq(batch.bases, [cBase], "comparison base stays on cBase")

  const res = await prove(project, {
    commit: cHead,
    wants: batch.wants,
    bases: batch.bases,
    ids: ["P1"],
  })
  need("proofs" in res, `prove returned wait: ${"wait" in res ? res.wait : ""}`)
  const merged = mergeQuestProofs(batch.plans[0]!.plan, [res.proofs[0]!])
  const p1 = merged[0]!
  eq(p1.state, "ok", `repaired comparison must pass now and fail behaviorally before: ${p1.why ?? ""}`)
  eq(p1.now?.code, 0, "candidate commit passes with exit 0")
  eq(p1.before?.code, 1, "old commit fails with exit 1")
  eq(p1.before?.error, undefined, "old commit reaches behavioral assertion without startup/import error")
  eq(p1.before?.commit, cBase, "before ran on cBase")
  eq(p1.before?.from, cHead, "before recorded candidate commit provenance")
  eq(p1.what.files, [subHelperFile, helperFile, q1File].sort(), "resolved manifest includes scenario and both direct + transitive helpers only")
  eq(p1.before?.files, [
    { path: subHelperFile, blob: blobOfHead(subHelperFile) },
    { path: helperFile, blob: blobOfHead(helperFile) },
    { path: q1File, blob: blobOfHead(q1File) },
  ], "before.files carries exact candidate blob provenance for scenario and every selected helper")

  const beforeBody = p1.before?.out ? new TextDecoder().decode((await read(p1.before.out))!.bytes) : ""
  need(beforeBody.includes("Engine must send the tool-redirect text once."), `old run must hit behavioral assertion:\n${beforeBody}`)
  need(!beforeBody.includes("Cannot find module"), `old run must not hit missing-import error:\n${beforeBody}`)

  const rendered = await proofText(p1, 4_000)
  need(rendered.includes(`${helperFile}@${blobOfHead(helperFile).slice(0, 8)}`), `proofText must include helper blob provenance:\n${rendered}`)
  need(rendered.includes(`${subHelperFile}@${blobOfHead(subHelperFile).slice(0, 8)}`), `proofText must include transitive helper blob provenance:\n${rendered}`)
  need(rendered.includes(`${q1File}@${blobOfHead(q1File).slice(0, 8)}`), `proofText must include scenario blob provenance:\n${rendered}`)

  const runs1 = readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean)
  need(runs1.includes("old-runner|old-impl|t3-v1:sub-v1|redirect"), `before must keep old runner and unchanged old production code: ${JSON.stringify(runs1)}`)
  need(runs1.includes("new-runner|new-impl|t3-v1:sub-v1|redirect"), `now must run new runner and candidate code: ${JSON.stringify(runs1)}`)
  need(!runs1.some(l => l.includes("must-not-be-copied")), `unrelated helper must never run: ${JSON.stringify(runs1)}`)

  // 3c. Scenario-only declaration (without any declared helper!) resolves helpers from candidate automatically.
  const storedQuest: Quest = save("quest", {
    id: "q14",
    n: 14,
    project: project.id,
    title: "Questions",
    goal: "Redirect tool questions",
    state: "judging",
    round: 2,
    at: Date.now(),
    proofs: merged,
  })
  save("task", { ...tasks[0]!, proofs: [p1] })

  const countAfterFirst = runs1.length
  const scenarioOnlyRes = await prove(project, {
    commit: cHead,
    wants: [{ run: fullRedirectCmd, before: true, files: [q1File] }],
    bases: [cBase],
  })
  need("proofs" in scenarioOnlyRes, "scenario-only prove succeeded")
  eq(scenarioOnlyRes.proofs[0]!.state, "ok", "scenario-only declaration resolves identical manifest and reuses exact cached before")
  eq(scenarioOnlyRes.proofs[0]!.what.files, [subHelperFile, helperFile, q1File].sort(), "scenario-only declaration resolves required helpers")
  eq(scenarioOnlyRes.proofs[0]!.before?.key, p1.before!.key, "identical resolved manifest + blobs hits exact cache key")
  eq(scenarioOnlyRes.proofs[0]!.before?.reused, true, "exact match reuses stored before run")
  eq(readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean).length, countAfterFirst, "exact cache hit did not re-execute")

  // 3d. Helper-only blob change invalidates old before evidence and forces a fresh run.
  writeRel(workRepo, helperFile, makeTrialT3("t3-v2"))
  git(["add", helperFile], workRepo)
  git(["commit", "-q", "-m", "helper-only blob change"], workRepo)
  const cHead2 = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:ichor/q14"], workRepo)
  eq(blobOfHead(q1File, cHead2), blobOfHead(q1File, cHead), "scenario blob is unchanged")
  need(blobOfHead(helperFile, cHead2) !== blobOfHead(helperFile, cHead), "helper blob changed")

  const helperChangeRes = await prove(project, {
    commit: cHead2,
    wants: [{ run: fullRedirectCmd, before: true, files: [q1File] }],
    bases: [cBase],
  })
  need("proofs" in helperChangeRes, "helper-only change prove succeeded")
  const pHelperChanged = helperChangeRes.proofs[0]!
  eq(pHelperChanged.state, "ok", `helper-only change comparison passed: ${pHelperChanged.why ?? ""}`)
  need(pHelperChanged.before?.key !== p1.before!.key, "helper-only blob change must invalidate old beforeKey")
  eq(pHelperChanged.before?.reused, false, "helper-only blob change must run freshly")
  eq(pHelperChanged.before?.files, [
    { path: subHelperFile, blob: blobOfHead(subHelperFile, cHead2) },
    { path: helperFile, blob: blobOfHead(helperFile, cHead2) },
    { path: q1File, blob: blobOfHead(q1File, cHead2) },
  ], "before.files records updated helper blob")
  const runs2 = readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean)
  need(runs2.includes("old-runner|old-impl|t3-v2:sub-v1|redirect"), `updated helper blob ran freshly against old impl: ${JSON.stringify(runs2)}`)
  need(storedQuest.id === "q14", "stored quest preserved")

  // 3e. Simulated t3.send no-repeat scenario (sendCalls === 1 && runCount === 1) + move-proofs rule preserved.
  const noRepeatRes = await prove(project, {
    commit: cHead2,
    wants: [{ run: fullNoRepeatCmd, before: true, files: [q2File] }],
    bases: [cBase],
  })
  need("proofs" in noRepeatRes, "t3.send no-repeat prove succeeded")
  const pNoRepeat = noRepeatRes.proofs[0]!
  eq(pNoRepeat.state, "ok", `t3.send no-repeat comparison must pass: ${pNoRepeat.why ?? ""}`)
  eq(pNoRepeat.before?.code, 1, "t3.send no-repeat fails on buggy base")
  eq(pNoRepeat.now?.code, 0, "t3.send no-repeat passes on fixed candidate")
  eq(pNoRepeat.what.files, [subHelperFile, helperFile, q2File].sort(), "t3.send no-repeat resolves matching scenario and helpers")
  const noRepeatBeforeBody = pNoRepeat.before?.out ? new TextDecoder().decode((await read(pNoRepeat.before.out))!.bytes) : ""
  need(noRepeatBeforeBody.includes("sendCalls=2 runCount=2"), `no-repeat old run must fail send-count and run-count assertion:\n${noRepeatBeforeBody}`)

  {
    const q14Doc = { n: 14, id: "01a2ace86e29e1225c630e2b", project: "01a2aa13fb9b396f1200307f", state: "judging" } as any
    const mk = (n: number, run: string) => ({
      n, quest: q14Doc.id, role: "builder", state: "done", prove: [{ run }],
      proofs: [{ id: "P1", what: { run }, state: "ok" }],
    }) as any
    const moved = correctedProofs(q14Doc, [
      mk(1, "bun deploy/ask-real.ts --cases 4 --providers"),
      mk(2, 'bun deploy/trial.ts "t3.send no-repeat"'),
    ])
    need(!!moved, "Quest 14 move-proofs rule must keep real-provider measurement optional in favor of simulated t3.send no-repeat")
    const q14Plan = collectQuestProofs([...moved.changed, mk(2, 'bun deploy/trial.ts "t3.send no-repeat"')])
    eq(q14Plan.runWants.map(w => w.run), ['bun deploy/trial.ts "t3.send no-repeat"'], "simulated t3.send no-repeat remains the required check")
  }

  // 3f. Path safety in prove(): traversal paths are rejected cleanly.
  for (const unsafe of ["../outside.ts", "deploy/../src/ask.ts"]) {
    const badPathRes = await prove(project, {
      commit: cHead2,
      wants: [{ run: fullRedirectCmd, before: true, files: [unsafe] }],
      bases: [cBase],
    })
    need("proofs" in badPathRes, "unsafe path returns proof error")
    eq(badPathRes.proofs[0]!.state, "bad", `unsafe path ${unsafe} must fail`)
    need(badPathRes.proofs[0]!.why?.includes("Invalid test file path"), `unsafe path ${unsafe} must report invalid path: ${badPathRes.proofs[0]!.why}`)
  }

  // 3g. Unrelated non-trial project preserves explicit test files unchanged.
  const otherBare = `${root}/other-origin.git`
  const otherWork = `${root}/other-work`
  git(["init", "--bare", "-q", otherBare])
  git(["init", "-q", otherWork])
  git(["remote", "add", "origin", otherBare], otherWork)
  writeRel(otherWork, "src/calc.js", "export const add = (a, b) => a - b;\n")
  git(["add", "."], otherWork)
  git(["commit", "-q", "-m", "other base"], otherWork)
  const oBase = git(["rev-parse", "HEAD"], otherWork)
  git(["push", "-q", "origin", "HEAD:main"], otherWork)
  writeRel(otherWork, "src/calc.js", "export const add = (a, b) => a + b;\n")
  writeRel(otherWork, "src/calc.test.js", "import { add } from './calc.js'; if (add(2, 3) !== 5) process.exit(1);\n")
  git(["add", "."], otherWork)
  git(["commit", "-q", "-m", "other fix"], otherWork)
  const oHead = git(["rev-parse", "HEAD"], otherWork)
  git(["push", "-q", "origin", "HEAD:feat"], otherWork)

  const otherProject: Project = save("project", {
    id: "proj-other-helpers",
    name: "Other Helpers",
    url: otherBare,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })
  const otherRes = await prove(otherProject, {
    commit: oHead,
    base: oBase,
    wants: [{ run: `${bunExe} src/calc.test.js`, before: true, files: ["src/calc.test.js"] }],
  })
  need("proofs" in otherRes, "unrelated project prove succeeded")
  eq(otherRes.proofs[0]!.state, "ok", "unrelated command comparison passed")
  eq(otherRes.proofs[0]!.before?.code, 1, "unrelated command fails on old base")
  eq(otherRes.proofs[0]!.now?.code, 0, "unrelated command passes on candidate")
  eq(otherRes.proofs[0]!.what.files, ["src/calc.test.js"], "unrelated command keeps explicit test file")
} finally {
  clearInterval(renewLoad)
}

console.log("All proof-trial-helpers tests passed.")
process.exit(0)
