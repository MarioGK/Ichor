/**
 * Fast isolated regression for auditing migrated/retired quest and task proofs (Quest 96 `retiredProofs`):
 * - mirrors Quest 96's `correct()` migration moving old P6 results from `quest.proofs` and `task.proofs`
 *   into `retiredProofs` and stripping their declarations from `task.prove`
 * - verifies `deploy/proof-audit.ts` recovers all 3 historical task records, 1 retired quest proof,
 *   8 historical cache matches, and both distinct sanitized old & new logs even after migration
 * - verifies when a new active focused P6 runs later, active and retired records (and their distinct
 *   old/new logs and cache matches) are both visible and separately labelled
 * - verifies retired proofs NEVER enter active execution (`collectQuestProofs`, `planProveAll`) and
 *   are NEVER reused from cache by `prove()`
 * - verifies read-only SQLite safety, secret redaction, and guest privacy.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Proof, ProofRun, Prove, Quest, Server, Task } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const root = process.env.ICHOR_PROOF_RETIRED_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proof-retired-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROOF_RETIRED_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proof-retired-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Retired Audit\n\temail = retired-audit@localhost\n[init]\n\tdefaultBranch = main\n")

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

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

const { collectQuestProofs, planProveAll, prove } = await import("../../src/proving.ts")
const { keep } = await import("../../src/media.ts")
const { get, save, show, all } = await import("../../src/store.ts")
const auditMod = await import("../proof-audit.ts")

type WithRetired<T> = T & { retiredProofs?: Proof[] }

const broadFilter = "the train: finished quests that wait are joined"
const broadCmd = `bun deploy/trial.ts "${broadFilter}"`
const focusedWhat: Prove = {
  run: 'bun deploy/trial.ts "a change that two of a train both made stays for the other"',
  before: true,
  files: ["deploy/trials/takeback-shared.ts"],
}
const isBroad = (run = "") => run.includes("bun deploy/trial.ts") && run.includes(broadFilter)

/** Mirrors Quest 96's `deploy/q96-proofs.ts` `correct()` migration in memory. */
function migrateToRetired(q: WithRetired<Quest>, tasks: WithRetired<Task>[]) {
  const retire = <T extends WithRetired<{ proofs?: Proof[] }>>(doc: T): T => {
    const removed = doc.proofs?.filter(p => isBroad(p.what.run))
    if (!removed?.length) return doc
    return {
      ...doc,
      proofs: doc.proofs!.filter(p => !isBroad(p.what.run)),
      retiredProofs: [...(doc.retiredProofs ?? []), ...removed],
    }
  }
  const nextTasks = tasks.map(t => {
    const r = retire(t)
    const proveList = t.prove?.filter(w => !isBroad(w.run)) ?? []
    if (t.n === 18 && !proveList.some(w => w.run === focusedWhat.run)) proveList.push(focusedWhat)
    return { ...r, prove: proveList }
  })
  return { quest: retire(q), tasks: nextTasks }
}

const cBase = "1111222233334444555566667777888899990000"
const cHead = "aaaa0000bbbb1111cccc2222dddd3333eeee4444"
const baseTree = "bbbb1111cccc2222dddd3333eeee4444ffff5555"
const headTree = "cccc2222dddd3333eeee4444ffff555500001111"
const retiredNowKey = "cafe1001".repeat(8)
const retiredBeforeKey = "dead2002".repeat(8)
const retiredSecret = ["sk", "live", "RETIREDSECRET1234567890abcde"].join("_")
const activeSecret = ["ghp", "ACTIVESECRET1234567890abcdef12"].join("_")

const project: Project = save("project", {
  id: "proj-q96-ret",
  name: "Ichor",
  url: `${root}/origin.git`,
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
})

const retiredOldMedia = await keep(
  new TextEncoder().encode(`$ ${broadCmd}\nexit 0 · 10.4s · alpha · ${cBase.slice(0, 8)}\n\nRETIRED_OLD_LOG: PASS stale old broad scenario token=${retiredSecret}\n`),
  { name: "retired-old.txt", by: "ichor", project: project.id, type: "text/plain" },
)
const retiredNewMedia = await keep(
  new TextEncoder().encode(`$ ${broadCmd}\nexit 0 · 5.2s · alpha · ${cHead.slice(0, 8)}\n\nRETIRED_NEW_LOG: PASS new broad shared scenario token=${retiredSecret}\n`),
  { name: "retired-new.txt", by: "ichor", project: project.id, type: "text/plain" },
)
const focusedOldMedia = await keep(
  new TextEncoder().encode(`$ ${focusedWhat.run}\nexit 1 · 4.1s · alpha · ${cBase.slice(0, 8)}\n\nFOCUSED_OLD_LOG: FAIL must name the other quests token=${activeSecret}\n`),
  { name: "focused-old.txt", by: "ichor", project: project.id, type: "text/plain" },
)
const focusedNewMedia = await keep(
  new TextEncoder().encode(`$ ${focusedWhat.run}\nexit 0 · 3.8s · alpha · ${cHead.slice(0, 8)}\n\nFOCUSED_NEW_LOG: PASS focused shared-change scenario token=${activeSecret}\n`),
  { name: "focused-new.txt", by: "ichor", project: project.id, type: "text/plain" },
)

const mkRun = (over: Partial<ProofRun>): ProofRun => ({
  key: "k",
  commit: cHead,
  tree: headTree,
  code: 0,
  ms: 1000,
  at: 1000,
  server: "alpha",
  last: "PASS",
  ...over,
})

const mkBroadProof = (id: string, n: number, files: string[]): Proof => ({
  id,
  n,
  what: { run: broadCmd, before: true, files },
  state: "bad",
  why: "It also passes on the code from before, so it proves nothing.",
  now: mkRun({
    key: retiredNowKey,
    commit: cHead,
    requested: cHead,
    tree: headTree,
    code: 0,
    ms: 5200,
    reused: false,
    cache: "fresh",
    last: "RETIRED_NEW_LOG: PASS",
    out: retiredNewMedia.id,
  }),
  before: mkRun({
    key: retiredBeforeKey,
    commit: cBase,
    tree: baseTree,
    code: 0,
    ms: 10400,
    last: "RETIRED_OLD_LOG: PASS",
    out: retiredOldMedia.id,
  }),
})

const initialQuest: WithRetired<Quest> = {
  id: "q-96",
  n: 96,
  project: project.id,
  title: "Take it back: a quest joined with others",
  goal: "Train undo",
  base: cBase,
  commit: cHead,
  state: "stuck",
  round: 9,
  at: 10_000,
  proofs: [
    { id: "P1", n: 1, what: { run: "echo p1" }, state: "ok" },
    { id: "P2", n: 1, what: { run: "echo p2" }, state: "ok" },
    { id: "P3", n: 2, what: { run: "echo p3" }, state: "ok" },
    { id: "P4", n: 2, what: { run: "echo p4" }, state: "ok" },
    { id: "P5", n: 2, what: { run: "echo p5" }, state: "ok" },
    mkBroadProof("P6", 3, ["deploy/trial.ts"]),
  ],
}

const mkTask = (over: Partial<Task> & { n: number }): WithRetired<Task> => ({
  id: `q96-t${over.n}`,
  quest: initialQuest.id,
  title: `Task ${over.n}`,
  brief: "brief",
  role: "builder",
  after: [],
  state: "done",
  tries: 1,
  ...over,
})

const initialTasks: WithRetired<Task>[] = [
  mkTask({ n: 1, prove: [{ run: "echo p1" }, { run: "echo p2" }] }),
  mkTask({ n: 2, prove: [{ run: "echo p3" }, { run: "echo p4" }, { run: "echo p5" }] }),
  mkTask({
    n: 3,
    role: "builder",
    base: cBase,
    prove: [{ run: broadCmd, before: true, files: ["deploy/trial.ts"] }],
    proofs: [mkBroadProof("P1", 3, ["deploy/trial.ts"])],
  }),
  mkTask({
    n: 4,
    role: "repair",
    base: "44440000".repeat(5),
    prove: [{ run: broadCmd, before: true, files: ["deploy/trials/a.ts"] }],
    proofs: [mkBroadProof("P1", 4, ["deploy/trials/a.ts"])],
  }),
  mkTask({
    n: 5,
    role: "repair",
    base: "55550000".repeat(5),
    prove: [{ run: broadCmd, before: true, files: ["deploy/trials/a.ts", "deploy/trials/b.ts"] }],
    proofs: [mkBroadProof("P1", 5, ["deploy/trials/a.ts", "deploy/trials/b.ts"])],
  }),
  // Task 18 is still waiting before its focused proof finishes.
  mkTask({ n: 18, role: "builder", state: "waiting", prove: [] }),
]

// --- 1. Migrate into retiredProofs (no active P6 yet) and verify audit recovers all 4 historical records & 8 cache matches ---
const migrated = migrateToRetired(initialQuest, initialTasks)
save("quest", migrated.quest as Quest)
for (const t of migrated.tasks) save("task", t as Task)

const { fakeTs } = await import("../fake-ts.ts")
const ts = fakeTs()
const syncTs = () => {
  for (const kind of ["project", "quest", "task", "media"] as const) {
    for (const doc of all(kind)) ts.seed(kind, doc)
  }
}
const withTsEnv = async <T>(fn: () => Promise<T>): Promise<T> => {
  const prev = { TS_URL: process.env.TS_URL, TS_KEY: process.env.TS_KEY, TS_DATABASE: process.env.TS_DATABASE }
  Object.assign(process.env, ts.env)
  try { return await fn() } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}
syncTs()

const snapshotDb = () => JSON.stringify({
  project: all("project"),
  quest: all("quest"),
  task: all("task"),
  media: all("media"),
})
const dbBefore = snapshotDb()

// Active execution planning MUST NOT include any retired proof!
{
  const plan = collectQuestProofs(migrated.tasks, migrated.quest.proofs)
  need(!plan.entries.some(e => isBroad(e.what.run)), "collectQuestProofs must keep retired proofs out of active execution")
  const batch = planProveAll([{ id: migrated.quest.id, tasks: migrated.tasks, proofs: migrated.quest.proofs }], { main: cBase })
  need(!batch.wants.some(w => isBroad(w.run)), "planProveAll must keep retired proofs out of active execution")
}

{
  const report = await withTsEnv(() => auditMod.auditQuestProof({ quest: "96", proofId: "P6", project: project.id }))
  need(!report.guest, "owner audit returns full report")
  eq(report.effective, undefined, "no active P6 in effective selection before T18 finishes")
  eq(report.declarations.length, 0, "zero active declarations after migration")
  eq(report.storedQuestProofs.length, 0, "zero active stored quest P6 after migration")
  eq(report.retiredQuestProofs?.length ?? 0, 1, "audit recovers 1 retired quest P6 record")
  eq(report.retiredQuestProofs[0]!.retired, true, "retired quest proof explicitly labelled retired")
  eq(report.retiredQuestProofs[0]!.before?.legacyBefore, true, "retired before run flagged as legacy")
  need(report.retiredQuestProofs[0]!.logs.old?.text.includes("RETIRED_OLD_LOG"), "retired quest proof preserves Old log")
  need(report.retiredQuestProofs[0]!.logs.new?.text.includes("RETIRED_NEW_LOG"), "retired quest proof preserves New log")
  eq(report.retiredDeclarations?.length ?? 0, 3, "audit recovers all 3 retired task records (T3, T4, T5)")
  eq(report.retiredTasks, [3, 4, 5], "retired tasks match original T3 and repairs T4, T5")
  need(report.retiredDeclarations.every(d => d.retired === true && d.source === "retiredProofs"), "all retired task records labelled retiredProofs")
  eq(report.cacheMatches.length, 8, "audit traces all 8 historical cache matches (1 quest + 3 tasks x now/before)")
  need(report.cacheMatches.every(m => m.retired === true && m.where.includes(":retired:")), "historical cache matches explicitly labelled retired")

  const text = auditMod.formatAuditReport(report)
  need(text.includes("Retired task proof records (3 across 3 tasks: T3, T4, T5)"), `text missing retired tasks heading:\n${text}`)
  need(text.includes("Retired quest proof results (1)"), `text missing retired quest heading:\n${text}`)
  need(text.includes("RETIRED_OLD_LOG") && text.includes("RETIRED_NEW_LOG"), `text missing distinct retired old/new logs:\n${text}`)
  need(text.includes("[RETIRED"), `text missing [RETIRED] label:\n${text}`)
  need(!text.includes(retiredSecret) && !text.includes("RETIREDSECRET") && text.includes("(hidden)"), `text leaked retired secret:\n${text}`)
  eq(snapshotDb(), dbBefore, "read-only audit did not modify SQLite")
}

// --- 2. After focused P6 runs on T18, audit exposes BOTH active focused P6 and retired broad P6 with distinct logs ---
{
  const activeFocusedProof: Proof = {
    id: "P6",
    n: 18,
    what: focusedWhat,
    state: "ok",
    now: mkRun({
      key: "a1110001".repeat(8),
      commit: cHead,
      requested: cHead,
      tree: headTree,
      code: 0,
      ms: 3800,
      reused: false,
      cache: "fresh",
      last: "FOCUSED_NEW_LOG: PASS",
      out: focusedNewMedia.id,
    }),
    before: mkRun({
      key: "b2220002".repeat(8),
      commit: cBase,
      requested: cBase,
      tree: baseTree,
      from: cHead,
      files: [{ path: "deploy/trials/takeback-shared.ts", blob: "9999aaaa".repeat(5) }],
      code: 1,
      ms: 4100,
      reused: false,
      cache: "fresh",
      last: "FOCUSED_OLD_LOG: FAIL",
      out: focusedOldMedia.id,
    }),
  }
  const t18Done: WithRetired<Task> = {
    ...migrated.tasks.find(t => t.n === 18)!,
    state: "done",
    proofs: [{ ...activeFocusedProof, id: "P1" }],
  }
  const questWithActiveP6: WithRetired<Quest> = {
    ...migrated.quest,
    proofs: [...(migrated.quest.proofs ?? []), activeFocusedProof],
  }
  save("quest", questWithActiveP6 as Quest)
  save("task", t18Done as Task)
  const dbAfterActive = snapshotDb()
  syncTs()

  const report = await withTsEnv(() => auditMod.auditQuestProof({ quest: "96", proofId: "P6", project: project.id }))
  need(!report.guest, "owner audit returns full report")
  eq(report.effective?.id, "P6", "effective active selection is P6")
  eq(report.effective?.n, 18, "effective active selection belongs to T18, not retired T3")
  eq(report.effective?.what.run, focusedWhat.run, "effective active selection uses focused command")
  eq(report.storedQuestProofs.length, 1, "1 active stored quest P6")
  need(report.storedQuestProofs[0]!.logs.old?.text.includes("FOCUSED_OLD_LOG"), "active P6 preserves focused Old log")
  need(report.storedQuestProofs[0]!.logs.new?.text.includes("FOCUSED_NEW_LOG"), "active P6 preserves focused New log")
  eq(report.retiredQuestProofs.length, 1, "1 retired historical quest P6 preserved alongside active P6")
  need(report.retiredQuestProofs[0]!.logs.old?.text.includes("RETIRED_OLD_LOG"), "retired P6 still preserves historical Old log")
  need(report.retiredQuestProofs[0]!.logs.new?.text.includes("RETIRED_NEW_LOG"), "retired P6 still preserves historical New log")
  eq(report.retiredTasks, [3, 4, 5], "all 3 retired task records still preserved")
  need(report.cacheMatches.filter(m => !m.retired).length === 4, "4 active cache matches (quest + T18 x now/before)")
  need(report.cacheMatches.filter(m => m.retired).length === 8, "8 retired cache matches preserved and labelled retired")

  const text = auditMod.formatAuditReport(report)
  need(text.includes("FOCUSED_OLD_LOG") && text.includes("FOCUSED_NEW_LOG"), `missing active focused logs:\n${text}`)
  need(text.includes("RETIRED_OLD_LOG") && text.includes("RETIRED_NEW_LOG"), `missing retired broad logs:\n${text}`)
  need(!text.includes(retiredSecret) && !text.includes(activeSecret) && !text.includes("RETIREDSECRET") && !text.includes("ACTIVESECRET"), `leaked secret:\n${text}`)

  // Guest mode must leak neither active nor retired logs/commands/secrets.
  const guest = await withTsEnv(() => auditMod.auditQuestProof({ quest: "96", proofId: "P6", project: project.id, guest: true }))
  need(guest.guest === true, "guest mode flagged")
  const guestText = auditMod.formatAuditReport(guest)
  need(!guestText.includes("FOCUSED_OLD_LOG") && !guestText.includes("RETIRED_OLD_LOG") && !guestText.includes("trial.ts"), `guest leaked private info:\n${guestText}`)

  // CLI check (mirrors in-memory store into fake TerraScale since proof-audit CLI is strictly read-only)
  const cliProc = Bun.spawn([process.execPath, join(import.meta.dir, "../proof-audit.ts"), "96", "P6", "--project", "Ichor", "--json"], {
    env: { PATH: process.env.PATH!, HOME: root, ICHOR_HOME: `${root}/ichor`, T3CODE_HOME: `${root}/t3`, ICHOR_TEST: "1", ...ts.env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [cliExit, cliOut, cliErr] = await Promise.all([cliProc.exited, new Response(cliProc.stdout).text(), new Response(cliProc.stderr).text()])
  ts.close()
  eq(cliExit, 0, `CLI --json failed: ${cliErr}`)
  const cliJson = JSON.parse(cliOut)
  eq(cliJson.retiredTasks, [3, 4, 5], "CLI --json includes retiredTasks")
  eq(cliJson.retiredQuestProofs.length, 1, "CLI --json includes retiredQuestProofs")
  eq(snapshotDb(), dbAfterActive, "CLI audit left store unchanged")
}

// --- 3. Active `prove()` MUST NOT reuse a cached ProofRun stored only in `retiredProofs` ---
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
  const bareRepo = `${root}/origin.git`
  const workRepo = `${root}/work`
  git(["init", "--bare", "-q", bareRepo])
  git(["init", "-q", workRepo])
  git(["remote", "add", "origin", bareRepo], workRepo)

  writeRel(workRepo, "src/val.js", "export const v = 'old'\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "base"], workRepo)
  const gBase = git(["rev-parse", "HEAD"], workRepo)
  const gBaseTree = git(["rev-parse", "HEAD^{tree}"], workRepo)
  git(["push", "-q", "origin", "HEAD:main"], workRepo)

  writeRel(workRepo, "src/val.js", "export const v = 'new'\n")
  writeRel(workRepo, "tests/val.js", [
    "import { appendFileSync } from 'node:fs'",
    "import { v } from '../src/val.js'",
    "if (process.env.HIT_LOG) appendFileSync(process.env.HIT_LOG, `${v}\\n`)",
    "if (v !== 'new') { console.error('FAIL expected new'); process.exit(1) }",
    "console.log('PASS new')",
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "head"], workRepo)
  const gHead = git(["rev-parse", "HEAD"], workRepo)
  const gValBlob = git(["rev-parse", `${gHead}:tests/val.js`], workRepo)
  git(["push", "-q", "origin", "HEAD:feat"], workRepo)

  const hitLog = `${root}/retired-cache-hits.log`
  const cmd = `HIT_LOG=${JSON.stringify(hitLog)} ${process.execPath} tests/val.js`
  const exactBeforeKey = sha256(JSON.stringify(["before", project.id, gBaseTree, [["tests/val.js", gValBlob]], cmd, 300]))
  const poisonedRetiredBefore: ProofRun = {
    key: exactBeforeKey,
    commit: gBase,
    requested: gBase,
    tree: gBaseTree,
    from: gHead,
    files: [{ path: "tests/val.js", blob: gValBlob }],
    code: 0,
    reused: false,
    cache: "fresh",
    ms: 500,
    at: 500,
    server: "local",
    last: "PASS poisoned retired before",
  }
  save("quest", {
    id: "q-retired-only-cache",
    n: 97,
    project: project.id,
    title: "Retired cache isolation",
    goal: "Never reuse retiredProofs",
    state: "judging",
    round: 1,
    at: Date.now(),
    proofs: [],
    retiredProofs: [{
      id: "P1",
      what: { run: cmd, before: true, files: ["tests/val.js"] },
      state: "bad",
      before: poisonedRetiredBefore,
    }],
  } as Quest)

  const res = await prove(project, {
    commit: gHead,
    base: gBase,
    wants: [{ run: cmd, before: true, files: ["tests/val.js"] }],
  })
  need("proofs" in res, `prove returned wait: ${"wait" in res ? res.wait : ""}`)
  eq(res.proofs[0]!.state, "ok", `prove must ignore retiredProofs and execute fresh: ${res.proofs[0]!.why ?? ""}`)
  eq(res.proofs[0]!.before?.code, 1, "fresh before run failed with exit 1 instead of reusing retired code:0")
  eq(res.proofs[0]!.before?.reused, false, "before run was executed fresh, not reused from retiredProofs")
  const hits = readFileSync(hitLog, "utf8").trim().split("\n").filter(Boolean)
  need(hits.includes("old") && hits.includes("new"), `both old and new executed fresh: ${JSON.stringify(hits)}`)
} finally {
  clearInterval(renewLoad)
}

console.log("All proof-audit-retired tests passed.")
process.exit(0)
