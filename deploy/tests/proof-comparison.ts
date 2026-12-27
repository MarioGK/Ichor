/**
 * Fast isolated regression for proof comparison selection (src/proof-comparison.ts, src/proving.ts, src/quests.ts):
 * - mergeProve resolves duplicate declarations without dropping before:true or copying product files
 * - collectQuestProofs keeps stable P6 ID, original task ownership, and OLD_MAIN base across repair duplicates
 *   (including planned entries, task proofs, strengthening by repair, and reverse ordering)
 * - genuinely repair-only proofs keep their own pre-repair base
 * - mergeQuestProofs never overwrites a newly returned before result with an older task result
 * - end-to-end git + prove() + planProveAll() resolves moved and newly added matching deploy/trials/*.ts files
 *   from the candidate commit, keeps the old implementation intact with zero product files, rejects stale
 *   evidence when a trial blob or base commit changes, and preserves unrelated projects' explicit test files.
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

const root = process.env.ICHOR_PROOF_CMP_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proof-cmp-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROOF_CMP_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proof-cmp-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Proof Cmp\n\temail = proof-cmp@localhost\n[init]\n\tdefaultBranch = main\n")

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

const proving = await import("../../src/proving.ts")
const { collectQuestProofs, mergeProve, mergeQuestProofs, OLD_MAIN, prove } = proving
const { read } = await import("../../src/media.ts")
const { get, save, show } = await import("../../src/store.ts")

const bunExe = process.execPath
const trainFilter = "the train: finished quests that wait are joined"
const trainCmd = `bun deploy/trial.ts "${trainFilter}"`
const trainFile1 = "deploy/trials/the-train-finished-quests-that-wait-are-joined.ts"
const trainFile2 = "deploy/trials/the-train-finished-quests-that-wait-are-joined-shared-change.ts"

const mkRun = (over: Partial<ProofRun> = {}): ProofRun => ({
  key: "stale-key",
  commit: "a".repeat(40),
  tree: "b".repeat(40),
  code: 0,
  ms: 1200,
  at: 1000,
  server: "local",
  last: "PASS stale",
  ...over,
})

const mkTask = (over: Partial<Task> & { n: number }): Task => ({
  id: `q96-${over.n}`,
  quest: "q96",
  title: `Task ${over.n}`,
  brief: "brief",
  role: "builder",
  after: [],
  state: "done",
  tries: 1,
  ...over,
})

// --- 1. mergeProve merges duplicates instead of dropping later revisions or leaking product files ---
{
  const replaced = mergeProve(
    [{ run: trainCmd, before: true, files: ["deploy/trial.ts"], minutes: 3 }],
    [{ run: trainCmd, before: true, files: [trainFile1, trainFile2], minutes: 5 }],
  )
  eq(replaced, [{ run: trainCmd, before: true, files: [trainFile1, trainFile2], minutes: 5 }], "later explicit trial manifest replaces obsolete deploy/trial.ts")

  const keepBefore = mergeProve(
    [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }],
    [{ run: trainCmd, files: [trainFile1] }],
  )
  eq(keepBefore, [{ run: trainCmd, before: true, files: [trainFile1] }], "later manifest never drops before:true")

  const keepFiles = mergeProve(
    [{ run: trainCmd, before: true, files: [trainFile1] }],
    [{ run: trainCmd }],
  )
  eq(keepFiles, [{ run: trainCmd, before: true, files: [trainFile1] }], "duplicate without files preserves manifest and before:true")

  const noDowngrade = mergeProve(
    [{ run: trainCmd, before: true, files: [trainFile1, trainFile2] }],
    [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }],
  )
  eq(noDowngrade, [{ run: trainCmd, before: true, files: [trainFile1, trainFile2] }], "obsolete deploy/trial.ts never downgrades specific trial files")

  const noProduct = mergeProve(
    [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }],
    [{ run: trainCmd, before: true, files: ["src/undo-train.ts", trainFile1] }],
  )
  eq(noProduct, [{ run: trainCmd, before: true, files: [trainFile1] }], "product files are never carried into trial comparison manifest")

  const unrelated = mergeProve(
    [{ run: "bun test src/widget.test.ts", before: true, files: ["src/widget.test.ts"] }],
    [{ run: "bun test src/widget.test.ts" }],
  )
  eq(unrelated, [{ run: "bun test src/widget.test.ts", before: true, files: ["src/widget.test.ts"] }], "unrelated project explicit test files stay intact")
}

// --- 2. collectQuestProofs: original P6 + repair duplicates + planned entries + task proofs + ordering ---
{
  const existing: Proof[] = [
    { id: "P1", n: 1, what: { run: "bun deploy/tests/a.ts" }, state: "ok" },
    { id: "P2", n: 1, what: { run: "bun deploy/tests/b.ts" }, state: "ok" },
    { id: "P3", n: 2, what: { run: "bun deploy/tests/c.ts" }, state: "ok" },
    { id: "P4", n: 2, what: { run: "bun deploy/tests/d.ts" }, state: "ok" },
    { id: "P5", n: 2, what: { run: "bun deploy/tests/e.ts" }, state: "ok" },
    { id: "P6", n: 3, what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] }, state: "bad", before: mkRun({ key: "old-quest-before", code: 0 }) },
  ]
  const t1 = mkTask({ n: 1, prove: [{ run: "bun deploy/tests/a.ts" }, { run: "bun deploy/tests/b.ts" }] })
  const t2 = mkTask({ n: 2, prove: [{ run: "bun deploy/tests/c.ts" }, { run: "bun deploy/tests/d.ts" }, { run: "bun deploy/tests/e.ts" }] })
  // Original task 3 has planned before:true in t.prove, while t.proofs dropped before:true and holds a stale before run.
  const t3 = mkTask({
    n: 3,
    role: "builder",
    base: "task-3-base",
    files: ["src/undo-train.ts", "src/quests.ts"],
    prove: [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }],
    proofs: [{ id: "P1", n: 3, what: { run: trainCmd }, state: "bad", before: mkRun({ key: "stale-task3-before", code: 0 }) }],
  })
  // Repair 4 repeats P6 with a mixed product+trial manifest and introduces a genuinely repair-only proof.
  const t4 = mkTask({
    n: 4,
    role: "repair",
    base: "repair-4-base",
    files: ["src/undo-train.ts"],
    prove: [
      { run: trainCmd, before: true, files: ["src/undo-train.ts", trainFile1] },
      { run: "bun deploy/tests/repair-only.ts", before: true, files: ["deploy/tests/repair-only.ts"] },
    ],
    proofs: [
      { id: "P1", n: 4, what: { run: trainCmd, before: true, files: ["src/undo-train.ts", trainFile1] }, state: "bad", before: mkRun({ key: "stale-repair4-before", code: 0 }) },
    ],
  })
  // Repair 5 updates to both revised trial files and repeats the repair-only proof.
  const t5 = mkTask({
    n: 5,
    role: "repair",
    base: "repair-5-base",
    prove: [
      { run: trainCmd, before: true, files: [trainFile1, trainFile2] },
      { run: "bun deploy/tests/repair-only.ts", before: true },
    ],
  })
  // Repair 6 repeats P6 without before/files and with obsolete deploy/trial.ts.
  const t6 = mkTask({
    n: 6,
    role: "repair",
    base: "repair-6-base",
    prove: [{ run: trainCmd }],
    proofs: [{ id: "P1", n: 6, what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] }, state: "waits" }],
  })

  for (const [label, list] of [
    ["in-order", [t1, t2, t3, t4, t5, t6]],
    ["shuffled", [t6, t4, t2, t5, t3, t1]],
  ] as const) {
    const plan = collectQuestProofs(list, existing)
    const p6Matches = plan.entries.filter(e => e.what.run === trainCmd)
    eq(p6Matches.length, 1, `${label}: exactly one P6 entry`)
    const p6 = p6Matches[0]!
    eq(p6.id, "P6", `${label}: stable P6 ID`)
    eq(p6.n, 3, `${label}: original task ownership stays on task 3`)
    eq(p6.base, OLD_MAIN, `${label}: original quest proof stays on OLD_MAIN, never repair base`)
    eq(p6.what.before, true, `${label}: before:true preserved`)
    eq(p6.what.files, [trainFile1, trainFile2], `${label}: resolved trial manifest has both trial files and zero product files`)

    const p7 = plan.entries.find(e => e.what.run === "bun deploy/tests/repair-only.ts")!
    need(p7, `${label}: repair-only proof collected`)
    eq(p7.id, "P7", `${label}: repair-only gets next stable ID`)
    eq(p7.n, 4, `${label}: repair-only owned by first repair`)
    eq(p7.base, "repair-4-base", `${label}: repair-only keeps first repair pre-repair base`)
  }

  // Strengthening case: original task omitted before:true, later repair adds before:true -> MUST still use OLD_MAIN!
  const strengthened = collectQuestProofs([
    mkTask({ n: 1, role: "builder", base: "b1", prove: [{ run: trainCmd }] }),
    mkTask({ n: 2, role: "repair", base: "repair-2-base", prove: [{ run: trainCmd, before: true, files: [trainFile1] }] }),
  ])
  eq(strengthened.runBases, [OLD_MAIN], "repair strengthening an original task proof must still compare against OLD_MAIN")
  eq(strengthened.entries[0]!.n, 1, "original task keeps ownership when repair strengthens proof")
  eq(strengthened.entries[0]!.what.before, true, "strengthened proof keeps before:true")
  eq(strengthened.entries[0]!.what.files, [trainFile1], "strengthened proof keeps repair trial manifest")

  // Reverse task-number case: repair appears with lower n than builder -> still resolves to OLD_MAIN and builder ownership.
  const reverseRole = collectQuestProofs([
    mkTask({ n: 1, role: "repair", base: "repair-1-base", prove: [{ run: trainCmd, before: true, files: [trainFile1] }] }),
    mkTask({ n: 2, role: "builder", base: "b2", prove: [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }] }),
  ])
  eq(reverseRole.runBases, [OLD_MAIN], "original non-repair declaration always forces OLD_MAIN regardless of order")
  eq(reverseRole.entries[0]!.n, 2, "original non-repair task takes ownership")
  eq(reverseRole.entries[0]!.what.files, [trainFile1], "specific trial files are not downgraded by obsolete deploy/trial.ts")
}

// --- 3. mergeQuestProofs never overwrites a fresh before result with an older task result ---
{
  const staleBefore = mkRun({ key: "old-task-before", code: 0, last: "PASS old" })
  const freshBefore = mkRun({ key: "fresh-before", code: 1, last: "FAIL old code missing other quests" })
  const freshNow = mkRun({ key: "fresh-now", code: 0, last: "PASS both scenarios" })
  const plan = collectQuestProofs(
    [mkTask({
      n: 3,
      proofs: [{ id: "P1", n: 3, what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] }, state: "bad", before: staleBefore }],
    })],
    [{ id: "P6", n: 3, what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] }, state: "bad", before: staleBefore }],
  )
  const merged = mergeQuestProofs(plan, [{
    id: "P6",
    what: { run: trainCmd, before: true, files: [trainFile1, trainFile2] },
    state: "ok",
    now: freshNow,
    before: freshBefore,
  }])
  eq(merged[0]!.id, "P6", "mergeQuestProofs keeps stable P6 ID")
  eq(merged[0]!.n, 3, "mergeQuestProofs keeps original task n")
  eq(merged[0]!.before?.key, "fresh-before", "newly returned before result is never overwritten by older task before")
  eq(merged[0]!.before?.code, 1, "fresh before exit code preserved")
  eq(merged[0]!.what.files, [trainFile1, trainFile2], "resolved files from prove() are preserved")

  const running = mergeQuestProofs(plan)
  eq(running[0]!.state, "runs", "initial state is runs")
  eq(running[0]!.before, undefined, "stale task before is not attached to fresh running state")

  const failedEarly = mergeQuestProofs(plan, [{
    id: "P6",
    what: { run: trainCmd, before: true, files: [trainFile1] },
    state: "bad",
    why: "File missing",
  }])
  eq(failedEarly[0]!.before, undefined, "stale task before is not attached when before run did not produce fresh evidence")
}

// --- 4. Direct unit checks on src/proof-comparison.ts exports ---
const cmp = await import("../../src/proof-comparison.ts")
{
  eq(cmp.parseTrialFilter(`bun deploy/trial.ts "${trainFilter}"`), trainFilter, "parses double-quoted deploy/trial.ts filter")
  eq(cmp.parseTrialFilter(`bun run trial -- '${trainFilter}'`), trainFilter, "parses bun run trial -- single-quoted filter")
  eq(cmp.parseTrialFilter(`ICHOR_TRIAL_JOBS=1 ${bunExe} ./deploy/trial.ts "${trainFilter}"`), trainFilter, "parses env-prefixed bun path")
  eq(cmp.parseTrialFilter(`/tools/bun.native deploy/trial.ts "${trainFilter}"`), trainFilter, "parses the Vite Plus Bun executable")
  eq(cmp.parseTrialFilter("bun deploy/trial.ts"), undefined, "unfiltered deploy/trial.ts returns undefined")
  eq(cmp.parseTrialFilter("bun deploy/tests/proof-comparison.ts"), undefined, "unit test command returns undefined")
}

// --- 5. End-to-end isolated git + planProveAll + prove() + mergeQuestProofs regression ---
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
  const bareRepo = `${root}/ichor-origin.git`
  const workRepo = `${root}/ichor-work`
  const runLog = `${root}/trial-runs.log`
  git(["init", "--bare", "-q", bareRepo])
  git(["init", "-q", workRepo])
  git(["remote", "add", "origin", bareRepo], workRepo)

  const trialRunnerSrc = `import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const dir = import.meta.dir
const trialsDir = join(dir, "trials")
const trialFiles = existsSync(trialsDir)
  ? readdirSync(trialsDir).filter(f => f.endsWith(".ts")).sort().map(f => join(trialsDir, f))
  : []
const files = [import.meta.path, ...trialFiles]
const filter = process.argv.slice(2).join(" ")
const matched = []
for (const f of files) {
  const src = readFileSync(f, "utf8")
  for (const m of src.matchAll(/^\\s*await scenario\\("([^"]+)"/gm)) {
    if (!filter || m[1].includes(filter)) matched.push({ file: f, name: m[1] })
  }
}
if (!matched.length) {
  console.error(\`No scenario matched "\${filter}".\`)
  process.exit(1)
}
const names = new Set(matched.map(x => x.name))
if (names.size !== matched.length) {
  console.error("Duplicate scenario name.")
  process.exit(1)
}
let failed = 0
globalThis.scenario = async (name, fn) => {
  if (filter && !name.includes(filter)) return
  try {
    await fn()
    console.log(\`PASS \${name}\`)
  } catch (e) {
    failed++
    console.error(\`FAIL \${name}: \${e instanceof Error ? e.message : String(e)}\`)
  }
}
for (const f of new Set(matched.map(x => x.file))) {
  if (f !== import.meta.path) await import(f)
}
process.exit(failed ? 1 : 0)
`

  // cMain: pre-quest main (scenarios already moved out of deploy/trial.ts into deploy/trials/).
  writeRel(workRepo, "deploy/trial.ts", trialRunnerSrc)
  writeRel(workRepo, "src/undo-train.ts", `export const impl = "old"\nexport const trainUndoLabel = () => "unknown"\nexport const sharedChangeStays = () => false\n`)
  writeRel(workRepo, "src/repair-target.ts", `export const repairFixed = () => false\n`)
  writeRel(workRepo, trainFile1, [
    `import { appendFileSync } from "node:fs"`,
    `import { impl, trainUndoLabel } from "../../src/undo-train.ts"`,
    `await scenario("the train: finished quests that wait are joined, tested, looked at and landed together", async () => {`,
    `  appendFileSync(${JSON.stringify(runLog)}, \`\${impl}|old-trial\\n\`)`,
    `  if (trainUndoLabel() !== "unknown") throw new Error("unexpected old label")`,
    `})`,
  ].join("\n") + "\n")
  writeRel(workRepo, "deploy/trials/unrelated.ts", [
    `import { appendFileSync } from "node:fs"`,
    `await scenario("unrelated scenario", async () => {`,
    `  appendFileSync(${JSON.stringify(runLog)}, "unrelated\\n")`,
    `})`,
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "main before quest 96"], workRepo)
  const cMain = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:main"], workRepo)

  // cPreRepair: initial quest implementation BEFORE repair (already implements undo-train, still has repair-target bug).
  writeRel(workRepo, "src/undo-train.ts", `export const impl = "new"\nexport const trainUndoLabel = () => "names quest 4 and quest 5"\nexport const sharedChangeStays = () => true\n`)
  writeRel(workRepo, trainFile1, [
    `import { appendFileSync } from "node:fs"`,
    `import { impl, trainUndoLabel } from "../../src/undo-train.ts"`,
    `await scenario("the train: finished quests that wait are joined, tested, looked at and landed together", async () => {`,
    `  appendFileSync(${JSON.stringify(runLog)}, \`\${impl}|revised-main\\n\`)`,
    `  if (!trainUndoLabel().includes("quest 4 and quest 5")) throw new Error("must name the other quests")`,
    `})`,
  ].join("\n") + "\n")
  writeRel(workRepo, trainFile2, [
    `import { appendFileSync } from "node:fs"`,
    `import { impl, sharedChangeStays } from "../../src/undo-train.ts"`,
    `await scenario("the train: finished quests that wait are joined — take it back: a change that two of a train both made stays for the other", async () => {`,
    `  appendFileSync(${JSON.stringify(runLog)}, \`\${impl}|new-shared\\n\`)`,
    `  if (!sharedChangeStays()) throw new Error("shared change was lost for the other quest")`,
    `})`,
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "quest 96 initial build"], workRepo)
  const cPreRepair = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:ichor/q96-pre-repair"], workRepo)

  // cHead: after repair (fixes repair-target and adds repair-only test; keeps revised trials and undo-train).
  writeRel(workRepo, "src/repair-target.ts", `export const repairFixed = () => true\n`)
  writeRel(workRepo, "deploy/tests/repair-only.ts", [
    `import { repairFixed } from "../../src/repair-target.ts"`,
    `if (!repairFixed()) { console.error("repair target not fixed"); process.exit(1) }`,
    `console.log("repair target ok")`,
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "quest 96 after repair"], workRepo)
  const cHead = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:ichor/q96"], workRepo)

  const project: Project = save("project", {
    id: "proj-ichor-cmp",
    name: "Ichor Cmp",
    url: bareRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })

  const filteredCmd = `${bunExe} deploy/trial.ts "${trainFilter}"`
  const repairCmd = `${bunExe} deploy/tests/repair-only.ts`
  // Stale failed before from an earlier round — must NOT cause proveAll to skip before:true!
  const staleFailedBefore = mkRun({ key: "stale-failed-before", commit: cPreRepair, code: 1, last: "FAIL stale" })
  const existingProofs: Proof[] = [
    { id: "P1", n: 1, what: { run: "echo p1" }, state: "ok" },
    { id: "P2", n: 1, what: { run: "echo p2" }, state: "ok" },
    { id: "P3", n: 2, what: { run: "echo p3" }, state: "ok" },
    { id: "P4", n: 2, what: { run: "echo p4" }, state: "ok" },
    { id: "P5", n: 2, what: { run: "echo p5" }, state: "ok" },
    { id: "P6", n: 3, what: { run: filteredCmd, before: true, files: ["deploy/trial.ts"] }, state: "bad", before: staleFailedBefore },
  ]
  const tasks: Task[] = [
    mkTask({ n: 1, prove: [{ run: "echo p1" }, { run: "echo p2" }] }),
    mkTask({ n: 2, prove: [{ run: "echo p3" }, { run: "echo p4" }, { run: "echo p5" }] }),
    mkTask({
      n: 3,
      role: "builder",
      files: ["src/undo-train.ts"],
      prove: [{ run: filteredCmd, before: true, files: ["deploy/trial.ts"] }],
      proofs: [{ id: "P1", n: 3, what: { run: filteredCmd, before: true, files: ["deploy/trial.ts"] }, state: "bad", before: staleFailedBefore }],
    }),
    mkTask({
      n: 4,
      role: "repair",
      base: cPreRepair,
      files: ["src/undo-train.ts", "src/repair-target.ts"],
      prove: [
        { run: filteredCmd, before: true, files: ["deploy/trial.ts", "src/undo-train.ts"] },
        { run: repairCmd, before: true, files: ["deploy/tests/repair-only.ts"] },
      ],
    }),
    mkTask({
      n: 5,
      role: "repair",
      base: cPreRepair,
      prove: [{ run: filteredCmd }],
    }),
  ]

  const batch = cmp.planProveAll([{ id: "q96", tasks, proofs: existingProofs }], { main: cMain })
  const p6EntryIdx = batch.plans[0]!.plan.runIds.indexOf("P6")
  const p7EntryIdx = batch.plans[0]!.plan.runIds.indexOf("P7")
  need(p6EntryIdx >= 0 && p7EntryIdx >= 0, `expected P6 and P7 in plan: ${JSON.stringify(batch.plans[0]!.plan.runIds)}`)
  const p6WantIdx = batch.plans[0]!.where[p6EntryIdx]!
  const p7WantIdx = batch.plans[0]!.where[p7EntryIdx]!
  eq(batch.wants[p6WantIdx]!.before, true, "planProveAll keeps before:true even when stale failed before exists")
  eq(batch.bases[p6WantIdx], cMain, "P6 resolves to pre-quest main commit, not pre-repair base")
  eq(batch.bases[p7WantIdx], cPreRepair, "repair-only P7 retains its own pre-repair base")

  const res = await prove(project, {
    commit: cHead,
    wants: batch.wants,
    bases: batch.bases,
    first: batch.first,
    main: cMain,
    news: batch.news,
  })
  need("proofs" in res, `prove returned wait: ${"wait" in res ? res.wait : ""}`)
  const merged = mergeQuestProofs(
    batch.plans[0]!.plan,
    batch.plans[0]!.where.map(k => res.proofs[k]!),
    existingProofs,
  )
  const p6 = merged.find(p => p.id === "P6")!
  const p7 = merged.find(p => p.id === "P7")!
  need(p6 && p7, "merged proofs include stable P6 and P7")
  eq(p6.n, 3, "P6 keeps original task ownership")
  eq(p6.state, "ok", `P6 must pass on new and fail on pre-quest main: ${p6.why ?? ""}`)
  eq(p6.now?.code, 0, "P6 passes on candidate commit")
  eq(p6.before?.code, 1, "P6 fails on pre-quest main commit")
  eq(p6.before?.commit, cMain, "P6 before ran on pre-quest main commit")
  need(p6.before?.key !== staleFailedBefore.key, "P6 carries fresh before result, not stale task result")
  eq(p6.what.files, [trainFile2, trainFile1].sort(), "P6 resolved both revised matching trial files and zero product/obsolete files")

  const beforeMedia = p6.before?.out ? await read(p6.before.out) : undefined
  const beforeOut = beforeMedia ? new TextDecoder().decode(beforeMedia.bytes) : ""
  need(beforeOut.includes("must name the other quests"), `old implementation must fail the naming-other-quests assertion:\n${beforeOut}`)
  need(beforeOut.includes("shared change was lost"), `old implementation must also run the newly added matching scenario:\n${beforeOut}`)

  const logLines1 = readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean)
  need(logLines1.includes("old|revised-main") && logLines1.includes("old|new-shared"), `before ran both revised trials against old impl: ${JSON.stringify(logLines1)}`)
  need(logLines1.includes("new|revised-main") && logLines1.includes("new|new-shared"), `now ran both revised trials against new impl: ${JSON.stringify(logLines1)}`)
  need(!logLines1.some(l => l.includes("unrelated")), `unrelated scenario must not run: ${JSON.stringify(logLines1)}`)

  eq(p7.n, 4, "repair-only P7 keeps repair task ownership")
  eq(p7.state, "ok", `repair-only P7 passes on cHead and fails on cPreRepair: ${p7.why ?? ""}`)
  eq(p7.before?.commit, cPreRepair, "repair-only P7 ran on pre-repair base")
  eq(p7.before?.code, 1, "repair-only P7 failed before repair")
  eq(p7.now?.code, 0, "repair-only P7 passed after repair")

  // --- 6. Exact comparison cache hit vs invalidation on trial blob change or base change ---
  const storedQuest: Quest = save("quest", {
    id: "q96",
    n: 96,
    project: project.id,
    title: "Take it back",
    goal: "Train undo",
    state: "judging",
    round: 2,
    at: Date.now(),
    proofs: merged,
  })
  save("task", { ...tasks[2]!, proofs: [p6] })

  // 6a. Exact same candidate + exact same base -> reuses cached before without re-executing.
  const countBeforeCacheHit = readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean).length
  const hitRes = await prove(project, {
    commit: cHead,
    main: cMain,
    wants: [batch.wants[p6WantIdx]!],
    bases: [cMain],
  })
  need("proofs" in hitRes, "cache hit prove succeeded")
  eq(hitRes.proofs[0]!.before?.key, p6.before!.key, "unchanged base and trial blobs reuse exact beforeKey")
  eq(hitRes.proofs[0]!.before?.at, p6.before!.at, "unchanged comparison reuses stored ProofRun")
  eq(readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean).length, countBeforeCacheHit, "exact cache hit did not re-run trials")

  // 6b. Changing one trial file blob invalidates stale before evidence and forces a fresh run.
  writeRel(workRepo, trainFile1, [
    `import { appendFileSync } from "node:fs"`,
    `import { impl, trainUndoLabel } from "../../src/undo-train.ts"`,
    `await scenario("the train: finished quests that wait are joined, tested, looked at and landed together", async () => {`,
    `  appendFileSync(${JSON.stringify(runLog)}, \`\${impl}|revised-main-v2\\n\`)`,
    `  if (!trainUndoLabel().includes("quest 4 and quest 5")) throw new Error("must name the other quests v2")`,
    `})`,
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "revise trial blob"], workRepo)
  const cHead2 = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:ichor/q96"], workRepo)

  const batchBlob = cmp.planProveAll([{ id: storedQuest.id, tasks: tasks.map(t => t.n === 3 ? { ...t, proofs: [p6] } : t), proofs: merged }], { main: cMain })
  const p6BlobWant = batchBlob.plans[0]!.where[batchBlob.plans[0]!.plan.runIds.indexOf("P6")!]!
  eq(batchBlob.wants[p6BlobWant]!.before, true, "stored passing before does not bypass comparison on new candidate")
  const blobRes = await prove(project, {
    commit: cHead2,
    main: cMain,
    ids: ["P6"],
    wants: [batchBlob.wants[p6BlobWant]!],
    bases: [batchBlob.bases[p6BlobWant]],
  })
  need("proofs" in blobRes, "trial blob change prove succeeded")
  const p6Blob: Proof = { ...blobRes.proofs[0]!, id: "P6", n: 3 }
  eq(p6Blob.state, "ok", "trial blob change comparison passed")
  need(p6Blob.before?.key !== p6.before!.key, "changing a trial blob must produce a new beforeKey")
  const logLines2 = readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean)
  need(logLines2.includes("old|revised-main-v2"), `revised trial blob ran freshly on old impl: ${JSON.stringify(logLines2)}`)

  // 6c. Changing the main base commit tree invalidates stale before evidence and runs against the new base.
  const mergedAfterBlob = merged.map(p => p.id === "P6" ? p6Blob : p)
  save("quest", { ...storedQuest, proofs: mergedAfterBlob })
  save("task", { ...tasks[2]!, proofs: [p6Blob] })

  git(["checkout", "-q", "-B", "main", cMain], workRepo)
  writeRel(workRepo, "README.md", "main moved forward\n")
  git(["add", "README.md"], workRepo)
  git(["commit", "-q", "-m", "main moved"], workRepo)
  const cMain2 = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:main"], workRepo)

  const batchBase = cmp.planProveAll([{ id: storedQuest.id, tasks: tasks.map(t => t.n === 3 ? { ...t, proofs: [p6Blob] } : t), proofs: mergedAfterBlob }], { main: cMain2 })
  const p6BaseIdx = batchBase.plans[0]!.plan.runIds.indexOf("P6")
  need(p6BaseIdx >= 0, "P6 present in base-change batch")
  const p6BaseWant = batchBase.plans[0]!.where[p6BaseIdx]!
  eq(batchBase.bases[p6BaseWant], cMain2, "resolved base tracks new main commit")
  const baseRes = await prove(project, {
    commit: cHead2,
    main: cMain2,
    ids: ["P6"],
    wants: [batchBase.wants[p6BaseWant]!],
    bases: [batchBase.bases[p6BaseWant]],
  })
  need("proofs" in baseRes, "base change prove succeeded")
  const p6Base = baseRes.proofs[0]!
  eq(p6Base.state, "ok", "base change comparison passed")
  eq(p6Base.before?.commit, cMain2, "before ran on new main base commit")
  need(p6Base.before?.key !== p6Blob.before!.key, "changing base commit tree must produce a new beforeKey")
  const logLines3 = readFileSync(runLog, "utf8").trim().split("\n").filter(Boolean)
  need(logLines3.length > logLines2.length, `base change re-ran trials on new base: ${logLines2.length} -> ${logLines3.length}`)

  // --- 7. Unrelated project's explicit test file behavior is preserved ---
  const otherBare = `${root}/other-origin.git`
  const otherWork = `${root}/other-work`
  git(["init", "--bare", "-q", otherBare])
  git(["init", "-q", otherWork])
  git(["remote", "add", "origin", otherBare], otherWork)

  writeRel(otherWork, "src/calc.js", "export const mul = (a, b) => a + b;\n")
  git(["add", "."], otherWork)
  git(["commit", "-q", "-m", "other base"], otherWork)
  const oBase = git(["rev-parse", "HEAD"], otherWork)
  git(["push", "-q", "origin", "HEAD:main"], otherWork)

  writeRel(otherWork, "src/calc.js", "export const mul = (a, b) => a * b;\n")
  writeRel(otherWork, "src/calc.test.js", [
    "import { mul } from './calc.js';",
    "if (mul(3, 4) !== 12) { console.error('expected 12, got', mul(3, 4)); process.exit(1); }",
    "console.log('mul test ok');",
  ].join("\n") + "\n")
  git(["add", "."], otherWork)
  git(["commit", "-q", "-m", "other fix"], otherWork)
  const oHead = git(["rev-parse", "HEAD"], otherWork)
  git(["push", "-q", "origin", "HEAD:feat"], otherWork)

  const otherProject: Project = save("project", {
    id: "proj-other",
    name: "Other Project",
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
  eq(otherRes.proofs[0]!.state, "ok", `unrelated project proof passed: ${otherRes.proofs[0]!.why ?? ""}`)
  eq(otherRes.proofs[0]!.before?.code, 1, "unrelated project test failed on old code")
  eq(otherRes.proofs[0]!.now?.code, 0, "unrelated project test passed on new code")
  eq(otherRes.proofs[0]!.what.files, ["src/calc.test.js"], "unrelated project explicit test file under src/ preserved")
} finally {
  clearInterval(renewLoad)
}

console.log("All proof-comparison tests passed.")
process.exit(0)
