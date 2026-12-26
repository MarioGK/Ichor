/**
 * Fast isolated regression for real startup/import failures on `before: true` proof trials:
 * - runs real `deploy/trial.ts` scenarios in an isolated git repository via `prove()`
 * - reproduces a real Bun missing-module error where the last non-empty output line is `Bun v...`
 *   (old trial exits 1 without running its assertion, new trial exits 0) and verifies it is rejected
 *   as inconclusive evidence AND never reused from store or server disk cache
 * - reproduces a real Bun missing-named-export error on the old commit and verifies it is rejected
 * - verifies a real completed old-code assertion failure with a passing new run is still accepted
 * - verifies secrets on startup-failure lines are redacted to `(hidden)`.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Server } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const root = process.env.ICHOR_PROOF_STARTUP_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proof-startup-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROOF_STARTUP_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proof-startup-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Startup Proof\n\temail = startup-proof@localhost\n[init]\n\tdefaultBranch = main\n")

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

const { isInconclusiveRun, prove, proofText, verdict } = await import("../../src/proving.ts")
const { read } = await import("../../src/media.ts")
const { get, save, show } = await import("../../src/store.ts")

const bunExe = process.execPath
const execLog = `${root}/trial-exec.log`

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

  // Minimal real deploy/trial.ts runner that dynamically imports matching deploy/trials/*.ts files.
  // When a trial file has a missing module or export, Bun prints the error followed by `Bun v...` and exits 1.
  const trialRunnerSrc = `import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

if (process.env.EXEC_LOG) appendFileSync(process.env.EXEC_LOG, \`run:\${process.argv.slice(2).join(" ")}\\n\`)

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
  await import(f)
}
process.exit(failed ? 1 : 0)
`

  // cBase: pre-quest implementation without src/new-train-helper.ts and without newExportName.
  writeRel(workRepo, "deploy/trial.ts", trialRunnerSrc)
  writeRel(workRepo, "src/undo-train.ts", 'export const trainUndoLabel = () => "old-label-without-quests"\n')
  writeRel(workRepo, "deploy/trials/train-real-assertion.ts", [
    'import { trainUndoLabel } from "../../src/undo-train.ts"',
    'await scenario("real assertion trial", async () => {',
    '  if (trainUndoLabel() !== "old-label-without-quests") throw new Error("unexpected old label")',
    '})',
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "base commit before quest"], workRepo)
  const cBase = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:main"], workRepo)

  // cHead: adds new helper module, adds new export, and updates/adds trial files.
  writeRel(workRepo, "src/new-train-helper.ts", 'export const helperLabel = () => "names quest 4 and quest 5"\n')
  writeRel(workRepo, "src/undo-train.ts", [
    'export const trainUndoLabel = () => "names quest 4 and quest 5"',
    'export const newExportName = () => "named-export-ok"',
  ].join("\n") + "\n")
  writeRel(workRepo, "deploy/trials/train-missing-module.ts", [
    'import { helperLabel } from "../../src/new-train-helper.ts"',
    'await scenario("missing module trial", async () => {',
    '  if (!helperLabel().includes("quest 4 and quest 5")) throw new Error("must name the other quests")',
    '})',
  ].join("\n") + "\n")
  writeRel(workRepo, "deploy/trials/train-missing-export.ts", [
    'import { newExportName } from "../../src/undo-train.ts"',
    'await scenario("missing export trial", async () => {',
    '  if (newExportName() !== "named-export-ok") throw new Error("expected named-export-ok")',
    '})',
  ].join("\n") + "\n")
  writeRel(workRepo, "deploy/trials/train-real-assertion.ts", [
    'import { trainUndoLabel } from "../../src/undo-train.ts"',
    'await scenario("real assertion trial", async () => {',
    '  if (!trainUndoLabel().includes("quest 4 and quest 5")) throw new Error("must name the other quests")',
    '})',
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "quest commit with new module and trials"], workRepo)
  const cHead = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:feat"], workRepo)

  const project: Project = save("project", {
    id: "proj-startup",
    name: "Startup Failure Demo",
    url: bareRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })

  // 1. Real missing-module import on old code (last line is `Bun v...`) MUST be rejected!
  const missingModCmd = `EXEC_LOG=${JSON.stringify(execLog)} ${bunExe} deploy/trial.ts "missing module trial"`
  const rMod1 = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: missingModCmd, before: true, files: ["deploy/trials/train-missing-module.ts"] }],
  })
  need("proofs" in rMod1, `missing-module prove failed with wait: ${"wait" in rMod1 ? rMod1.wait : ""}`)
  const pMod1 = rMod1.proofs[0]!
  eq(pMod1.now?.code, 0, "new trial with new module passed")
  eq(pMod1.before?.code, 1, "old trial with missing module exited 1")
  eq(pMod1.state, "bad", `missing-module trial on old code must be rejected, got state=${pMod1.state} why=${pMod1.why ?? ""}`)
  need(pMod1.before?.error && /Cannot find module/i.test(pMod1.before.error), `before.error must classify missing module: ${pMod1.before?.error}`)
  need(/Cannot find module|failed to run/i.test(pMod1.why ?? ""), `proof.why must explain startup failure: ${pMod1.why}`)
  eq(verdict(pMod1.what, pMod1.now!, pMod1.before!).state, "bad", "verdict rejects missing-module before run")
  eq(isInconclusiveRun(pMod1.before!), true, "isInconclusiveRun flags missing-module before run")

  // Verify the stored media really had Bun's footer line after the module error.
  const modBeforeMedia = pMod1.before?.out ? await read(pMod1.before.out) : undefined
  const modBeforeText = modBeforeMedia ? new TextDecoder().decode(modBeforeMedia.bytes) : ""
  need(/Cannot find module/i.test(modBeforeText), `stored old log must contain module error:\n${modBeforeText}`)

  const dualText = await proofText(pMod1, 3_000)
  need(dualText.includes("Old log:") && dualText.includes("New log:") && /Cannot find module/i.test(dualText), `proofText must expose startup error in Old log:\n${dualText}`)

  // 2. Persist the inconclusive missing-module proof and verify it is NEVER reused (neither store nor server cache).
  save("quest", {
    id: "q-startup-cache",
    n: 1,
    project: project.id,
    title: "Startup cache check",
    goal: "Never reuse startup failure",
    state: "judging",
    round: 1,
    at: Date.now(),
    proofs: [pMod1],
  })
  const execCountAfter1 = readFileSync(execLog, "utf8").trim().split("\n").filter(Boolean).length
  const rMod2 = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: missingModCmd, before: true, files: ["deploy/trials/train-missing-module.ts"] }],
  })
  need("proofs" in rMod2, "second missing-module prove returned proofs")
  const pMod2 = rMod2.proofs[0]!
  eq(pMod2.state, "bad", "second missing-module prove still rejected")
  eq(pMod2.before?.reused, false, "inconclusive missing-module before run must not be reused from store or server disk cache")
  eq(pMod2.before?.cache, "fresh", "inconclusive missing-module before run must execute fresh")
  const execCountAfter2 = readFileSync(execLog, "utf8").trim().split("\n").filter(Boolean).length
  need(execCountAfter2 > execCountAfter1, `inconclusive before run must re-execute instead of hitting cache (${execCountAfter1} -> ${execCountAfter2})`)

  // 3. Real missing named export on old code MUST be rejected!
  const missingExpCmd = `${bunExe} deploy/trial.ts "missing export trial"`
  const rExp = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: missingExpCmd, before: true, files: ["deploy/trials/train-missing-export.ts"] }],
  })
  need("proofs" in rExp, `missing-export prove returned wait: ${"wait" in rExp ? rExp.wait : ""}`)
  const pExp = rExp.proofs[0]!
  eq(pExp.now?.code, 0, "new trial with new export passed")
  eq(pExp.before?.code, 1, "old trial with missing export exited 1")
  eq(pExp.state, "bad", `missing-export trial on old code must be rejected, got state=${pExp.state}`)
  need(pExp.before?.error && /Export named|newExportName/i.test(pExp.before.error), `before.error must classify missing export: ${pExp.before?.error}`)

  // 4. Real completed old assertion failure MUST still be accepted!
  const realCmd = `${bunExe} deploy/trial.ts "real assertion trial"`
  const rReal = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: realCmd, before: true, files: ["deploy/trials/train-real-assertion.ts"] }],
  })
  need("proofs" in rReal, `real assertion prove returned wait: ${"wait" in rReal ? rReal.wait : ""}`)
  const pReal = rReal.proofs[0]!
  eq(pReal.now?.code, 0, "real assertion new trial passed")
  eq(pReal.before?.code, 1, "real assertion old trial failed with exit 1")
  eq(pReal.state, "ok", `completed old assertion failure must be accepted: ${pReal.why ?? ""}`)
  eq(pReal.before?.error, undefined, "completed old assertion failure has no startup error")
  const realBeforeMedia = pReal.before?.out ? await read(pReal.before.out) : undefined
  const realBeforeText = realBeforeMedia ? new TextDecoder().decode(realBeforeMedia.bytes) : ""
  need(realBeforeText.includes("must name the other quests"), `real old log shows assertion failure:\n${realBeforeText}`)

  // 5. Secret on a startup failure line must be redacted in error and last.
  const fakeKey = ["sk", "live", "STARTUPSECRET1234567890abcde"].join("_")
  const rSec = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{
      run: `if [ "$(git rev-parse HEAD)" = "${cHead}" ]; then echo PASS; else echo "error: Cannot find module '${fakeKey}'"; echo "Bun v1.5.0 (Linux x64)"; exit 1; fi`,
      before: true,
    }],
  })
  need("proofs" in rSec, "secret startup prove returned proofs")
  const pSec = rSec.proofs[0]!
  eq(pSec.state, "bad", "secret startup failure rejected")
  need(pSec.before?.error && pSec.before.error.includes("(hidden)") && !pSec.before.error.includes("STARTUPSECRET"), `startup error must hide secrets: ${pSec.before?.error}`)
  need(!pSec.before.last.includes("STARTUPSECRET"), `before.last must hide secrets: ${pSec.before.last}`)
} finally {
  clearInterval(renewLoad)
}

console.log("All proof-startup-failure tests passed.")
process.exit(0)
