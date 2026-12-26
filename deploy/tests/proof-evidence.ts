/**
 * Fast isolated regression for proof evidence validation, provenance, dual-log formatting,
 * legacy/inconclusive cache rejection, and the read-only proof audit diagnostic:
 * - verdict() rejects timeout, null exit, checkout error, infrastructure failures, and passes-on-both
 *   on the old side, while accepting a completed old assertion failure with a passing new run
 * - proofText() and formatProofs() expose separately labelled sanitized old & new logs with base,
 *   file manifest, and cache source without hiding before.out behind now.out or leaking secrets
 * - prove() records comparison provenance (requested/actual commit, tree, copied paths + blob IDs,
 *   cache key, reused/cache source) without mutating shared cached objects
 * - prove() invalidates legacy cached before runs lacking provenance, never reuses inconclusive
 *   cached runs, rejects old-side timeouts, and preserves missing-file errors as unsuccessful evidence
 * - deploy/proof-audit.ts enumerates duplicate task/repair declarations, stored results, effective
 *   selection, cache provenance, and sanitized old/new logs without modifying stored records,
 *   leaking secrets, or exposing private logs to guests.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Proof, ProofRun, Quest, Server, Task } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const root = process.env.ICHOR_PROOF_EVIDENCE_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proof-evidence-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROOF_EVIDENCE_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proof-evidence-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Proof Evidence\n\temail = proof-evidence@localhost\n[init]\n\tdefaultBranch = main\n")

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

const { formatProofs, prove, proofText, timing, verdict } = await import("../../src/proving.ts")
const { proofLine } = await import("../../src/proven.ts")
const { keep } = await import("../../src/media.ts")
const { all, get, save, show } = await import("../../src/store.ts")

const bunExe = process.execPath

const mkRun = (over: Partial<ProofRun> = {}): ProofRun => ({
  key: "k-default",
  commit: "a".repeat(40),
  tree: "b".repeat(40),
  code: 0,
  ms: 1200,
  at: 1000,
  server: "local",
  last: "PASS ok",
  ...over,
})

// --- 1. Verdict API rejects inconclusive old runs and passes-on-both, accepts completed old assertion failure ---
{
  const want = { run: "bun deploy/trial.ts \"the train: finished quests\"", before: true, minutes: 3 }
  const okNow = mkRun({ code: 0, last: "PASS both scenarios" })

  const lateBefore = verdict(want, okNow, mkRun({ code: null, late: true, last: "" }))
  eq(lateBefore.state, "bad", "old timeout must be rejected")
  need(/timed out|proves nothing/i.test(lateBefore.why ?? ""), `old timeout reason: ${lateBefore.why}`)

  const nullBefore = verdict(want, okNow, mkRun({ code: null, last: "" }))
  eq(nullBefore.state, "bad", "old null exit must be rejected")
  need(/exit code|proves nothing/i.test(nullBefore.why ?? ""), `old null-exit reason: ${nullBefore.why}`)

  const checkoutBefore = verdict(
    want,
    okNow,
    mkRun({ code: null, error: 'File "deploy/trial.ts" could not be checked out from the new commit.' }),
  )
  eq(checkoutBefore.state, "bad", "old checkout error must be rejected")
  need(checkoutBefore.why?.includes("deploy/trial.ts"), `old checkout error reason: ${checkoutBefore.why}`)

  for (const infraCode of [124, 126, 127, 128, 137, 143]) {
    const infraRes = verdict(want, okNow, mkRun({ code: infraCode, last: `exit ${infraCode}` }))
    eq(infraRes.state, "bad", `old infrastructure exit ${infraCode} must be rejected`)
  }

  const noScenario = verdict(want, okNow, mkRun({ code: 1, last: 'No scenario matched "the train: finished quests".' }))
  eq(noScenario.state, "bad", "missing scenario on old side must be rejected")

  const gitPathspec = verdict(want, okNow, mkRun({ code: 1, last: "fatal: pathspec 'deploy/trial.ts' did not match any file(s)" }))
  eq(gitPathspec.state, "bad", "git pathspec error on old side must be rejected")

  const bothPass = verdict(want, okNow, mkRun({ code: 0, last: "PASS old scenario" }))
  eq(bothPass.state, "bad", "passes-on-both must be rejected")
  need(bothPass.why?.includes("passes on the code from before"), `passes-on-both reason: ${bothPass.why}`)

  const goodCompare = verdict(want, okNow, mkRun({ code: 1, last: "FAIL must name the other quests" }))
  eq(goodCompare.state, "ok", "completed old assertion failure with passing new run must be accepted")
}

// --- 2. proofText() and formatProofs() show both sanitized logs, provenance, and keep guests private ---
{
  const oldSecret = ["sk", "live", "OLDLOGSECRET1234567890abcdef"].join("_")
  const newSecret = ["ghp", "NEWLOGSECRET1234567890abcdef12"].join("_")
  const oldMedia = await keep(
    new TextEncoder().encode(`$ bun deploy/trial.ts "train"\nexit 0 · 2.1s · alpha · 11112222\n\nOLD_LOG_MARKER: PASS old train scenario with token ${oldSecret}\n`),
    { name: "old-proof.txt", by: "ichor", project: "proj-ev", type: "text/plain" },
  )
  const newMedia = await keep(
    new TextEncoder().encode(`$ bun deploy/trial.ts "train"\nexit 0 · 1.4s · alpha · 33334444\n\nNEW_LOG_MARKER: PASS new train scenario with token ${newSecret}\n`),
    { name: "new-proof.txt", by: "ichor", project: "proj-ev", type: "text/plain" },
  )
  const dualProof: Proof = {
    id: "P6",
    n: 3,
    what: { run: 'bun deploy/trial.ts "train"', before: true, files: ["deploy/trials/train.ts"] },
    state: "bad",
    why: "It also passes on the code from before, so it proves nothing.",
    now: mkRun({
      key: "k-now-dual",
      commit: "33334444".repeat(5),
      requested: "33334444".repeat(5),
      tree: "55556666".repeat(5),
      code: 0,
      ms: 1400,
      reused: false,
      cache: "fresh",
      last: "NEW_LOG_MARKER: PASS",
      out: newMedia.id,
    }),
    before: mkRun({
      key: "k-before-dual",
      commit: "11112222".repeat(5),
      requested: "main",
      tree: "77778888".repeat(5),
      from: "33334444".repeat(5),
      files: [{ path: "deploy/trials/train.ts", blob: "9999aaaa".repeat(5) }],
      code: 0,
      ms: 2100,
      reused: true,
      cache: "store",
      cacheFrom: "quest:q96:P6",
      last: "OLD_LOG_MARKER: PASS",
      out: oldMedia.id,
    }),
  }

  const text = await proofText(dualProof, 3_000)
  need(text.length <= 3_000, `proofText exceeded limit: ${text.length}`)
  need(text.includes("Old log:") && text.includes("New log:"), `proofText must label both logs:\n${text}`)
  need(text.includes("OLD_LOG_MARKER") && text.includes("NEW_LOG_MARKER"), `proofText must include both old and new logs:\n${text}`)
  need(text.includes("11112222") && text.includes("deploy/trials/train.ts@9999aaaa") && text.includes("cached:store(quest:q96:P6)"), `proofText must expose base, file manifest, and cache source:\n${text}`)
  need(!text.includes(oldSecret) && !text.includes(newSecret) && !text.includes("OLDLOGSECRET") && !text.includes("NEWLOGSECRET"), `proofText leaked secret:\n${text}`)
  need(text.includes("(hidden)"), `proofText must replace secrets with (hidden):\n${text}`)

  const formatted = await formatProofs([dualProof], 900)
  need(formatted.length <= 900, `formatProofs exceeded maxEach: ${formatted.length}`)
  need(formatted.includes("Old log:") && formatted.includes("New log:"), `formatProofs must label both logs:\n${formatted}`)
  need(formatted.includes("OLD_LOG_MARKER") && formatted.includes("NEW_LOG_MARKER"), `formatProofs must include both old and new logs:\n${formatted}`)
  need(formatted.includes("11112222") && formatted.includes("deploy/trials/train.ts") && formatted.includes("cached:store(quest:q96:P6)"), `formatProofs must include base, manifest, and cache source:\n${formatted}`)
  need(!formatted.includes(oldSecret) && !formatted.includes(newSecret) && !formatted.includes("OLDLOGSECRET") && !formatted.includes("NEWLOGSECRET"), `formatProofs leaked secret:\n${formatted}`)

  const guestQuest: Quest = {
    id: "q-guest",
    n: 96,
    project: "proj-ev",
    title: "Guest visibility check",
    goal: "Keep logs private",
    state: "judging",
    round: 1,
    at: Date.now(),
    proofs: [dualProof],
    asked: [{ of: 1, what: "Train undo", there: true, saw: "checked", proofs: ["P6"] }],
  }
  const guestLine = proofLine(guestQuest, [], true)
  eq(guestLine, "0 of 1 proven.", "guest proofLine must expose only counts")
  need(!guestLine.includes("OLD_LOG_MARKER") && !guestLine.includes("NEW_LOG_MARKER") && !guestLine.includes("trial.ts"), "guest view must not leak private logs or commands")
}

// --- 3. Isolated git + prove(): provenance, non-mutation, legacy invalidation, inconclusive non-reuse, checkout/missing-file evidence ---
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

let cBase = ""
let cHead = ""
let baseTree = ""
let headTree = ""
let checkBlob = ""
const bareRepo = `${root}/origin.git`
const workRepo = `${root}/work`

const project: Project = save("project", {
  id: "proj-ev",
  name: "Evidence Demo",
  url: bareRepo,
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
})

try {
  git(["init", "--bare", "-q", bareRepo])
  git(["init", "-q", workRepo])
  git(["remote", "add", "origin", bareRepo], workRepo)

  writeRel(workRepo, "src/feature.js", "export const label = () => 'old-missing-quests'\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "base impl"], workRepo)
  cBase = git(["rev-parse", "HEAD"], workRepo)
  baseTree = git(["rev-parse", "HEAD^{tree}"], workRepo)
  git(["push", "-q", "origin", "HEAD:main"], workRepo)

  writeRel(workRepo, "src/feature.js", "export const label = () => 'names quest 4 and quest 5'\n")
  writeRel(workRepo, "tests/check.js", [
    "import { appendFileSync } from 'node:fs'",
    "import { label } from '../src/feature.js'",
    "if (process.env.COUNT_FILE) appendFileSync(process.env.COUNT_FILE, `${label()}\\n`)",
    "if (!label().includes('quest 4 and quest 5')) { console.error('FAIL must name the other quests'); process.exit(1) }",
    "console.log('PASS named other quests')",
  ].join("\n") + "\n")
  writeRel(workRepo, "tests/hang-on-old.js", [
    "import { label } from '../src/feature.js'",
    "if (!label().includes('quest 4 and quest 5')) { await Bun.sleep(10_000); process.exit(1) }",
    "console.log('PASS fast on new')",
  ].join("\n") + "\n")
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "fixed impl and tests"], workRepo)
  cHead = git(["rev-parse", "HEAD"], workRepo)
  headTree = git(["rev-parse", "HEAD^{tree}"], workRepo)
  checkBlob = git(["rev-parse", `${cHead}:tests/check.js`], workRepo)
  git(["push", "-q", "origin", "HEAD:feat"], workRepo)

  // 3a. Fresh run records requested & actual commits, tree, copied files + blob IDs, cache key, reused:false
  const countFile = `${root}/prov-runs.log`
  const cmd = `COUNT_FILE=${JSON.stringify(countFile)} ${bunExe} tests/check.js`
  const r1 = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: cmd, before: true, files: ["tests/check.js"] }],
  })
  need("proofs" in r1, `fresh prove failed: ${"wait" in r1 ? r1.wait : ""}`)
  const p1 = r1.proofs[0]!
  eq(p1.state, "ok", `fresh prove state: ${p1.why ?? ""}`)
  need(p1.now && p1.before, "both now and before runs recorded")
  eq(p1.now.commit, cHead, "now actual commit")
  eq(p1.now.requested, cHead, "now requested commit")
  eq(p1.now.tree, headTree, "now tree")
  eq(p1.now.reused, false, "now fresh run reused:false")
  eq(p1.now.cache, "fresh", "now fresh run cache:fresh")
  eq(p1.before.commit, cBase, "before actual commit")
  eq(p1.before.requested, cBase, "before requested commit")
  eq(p1.before.tree, baseTree, "before tree")
  eq(p1.before.from, cHead, "before candidate source commit")
  eq(p1.before.files, [{ path: "tests/check.js", blob: checkBlob }], "before copied path and blob ID")
  eq(p1.before.reused, false, "before fresh run reused:false")
  eq(p1.before.cache, "fresh", "before fresh run cache:fresh")

  // 3b. Store cache reuse clones ProofRun without mutating original cached object
  save("quest", {
    id: "q-prov",
    n: 10,
    project: project.id,
    title: "Provenance quest",
    goal: "Keep cache immutable",
    state: "judging",
    round: 1,
    at: Date.now(),
    proofs: [p1],
  })
  const countBeforeReuse = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length
  const r2 = await prove(project, {
    commit: cHead,
    base: "main",
    wants: [{ run: cmd, before: true, files: ["tests/check.js"] }],
  })
  need("proofs" in r2, "reused prove succeeded")
  const p2 = r2.proofs[0]!
  eq(p2.state, "ok", "reused proof ok")
  eq(p2.before?.reused, true, "reused before marked reused:true")
  eq(p2.before?.cache, "store", "reused before cache:store")
  eq(p2.before?.cacheFrom, "quest:q-prov:P1", "reused before records cacheFrom")
  eq(p2.before?.commit, cBase, "reused before keeps actual commit SHA")
  eq(p2.before?.requested, "main", "reused before records new requested ref")
  // Original stored object MUST remain unmutated!
  eq(p1.before.reused, false, "original cached before.reused must not be mutated")
  eq(p1.before.cache, "fresh", "original cached before.cache must not be mutated")
  eq(p1.before.requested, cBase, "original cached before.requested must not be mutated")
  eq(readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length, countBeforeReuse, "cache hit did not re-execute command")

  // 3c. Legacy cached before run (same key inputs, missing provenance) is invalidated and re-run
  const legacyCmd = `${bunExe} tests/check.js # legacy-invalidation`
  const legacyKey = sha256(JSON.stringify(["before-v2", project.id, baseTree, [["tests/check.js", checkBlob]], legacyCmd, 300]))
  const legacyBefore: ProofRun = {
    key: legacyKey,
    commit: cBase,
    tree: baseTree,
    code: 0,
    ms: 500,
    at: 100,
    server: "local",
    last: "PASS stale legacy cached run",
  }
  save("quest", {
    id: "q-legacy",
    n: 11,
    project: project.id,
    title: "Legacy cache quest",
    goal: "Invalidate legacy before",
    state: "judging",
    round: 1,
    at: Date.now(),
    proofs: [{
      id: "P1",
      what: { run: legacyCmd, before: true, files: ["tests/check.js"] },
      state: "bad",
      before: legacyBefore,
    }],
  })
  const rLegacy = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: legacyCmd, before: true, files: ["tests/check.js"] }],
  })
  need("proofs" in rLegacy, "legacy invalidation prove succeeded")
  eq(rLegacy.proofs[0]!.state, "ok", `legacy cached code:0 must be invalidated and re-run: ${rLegacy.proofs[0]!.why ?? ""}`)
  eq(rLegacy.proofs[0]!.before?.code, 1, "fresh before run failed with assertion exit 1")
  eq(rLegacy.proofs[0]!.before?.reused, false, "legacy run was not reused")
  eq(rLegacy.proofs[0]!.before?.files, [{ path: "tests/check.js", blob: checkBlob }], "fresh before run recorded provenance")

  // 3d. Inconclusive cached before run (late:true, code:null) is NEVER reused even with matching provenance
  const incCmd = `${bunExe} tests/check.js # inconclusive-cache`
  const incKey = sha256(JSON.stringify(["before-v2", project.id, baseTree, [["tests/check.js", checkBlob]], incCmd, 300]))
  const incBefore: ProofRun = {
    key: incKey,
    commit: cBase,
    requested: cBase,
    tree: baseTree,
    from: cHead,
    files: [{ path: "tests/check.js", blob: checkBlob }],
    code: null,
    late: true,
    reused: false,
    cache: "fresh",
    ms: 1000,
    at: 200,
    server: "local",
    last: "",
  }
  save("quest", {
    id: "q-inconclusive",
    n: 12,
    project: project.id,
    title: "Inconclusive cache quest",
    goal: "Never reuse timed-out before",
    state: "judging",
    round: 1,
    at: Date.now(),
    proofs: [{
      id: "P1",
      what: { run: incCmd, before: true, files: ["tests/check.js"] },
      state: "bad",
      before: incBefore,
    }],
  })
  const rInc = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: incCmd, before: true, files: ["tests/check.js"] }],
  })
  need("proofs" in rInc, "inconclusive non-reuse prove succeeded")
  eq(rInc.proofs[0]!.state, "ok", `inconclusive cached timeout must not be reused: ${rInc.proofs[0]!.why ?? ""}`)
  eq(rInc.proofs[0]!.before?.code, 1, "re-ran cleanly on old code")
  eq(rInc.proofs[0]!.before?.reused, false, "did not reuse inconclusive run")

  // trial-kit exits 1 before the outer limit. Its last line is a timing, not the failure.
  const train = "the train: finished quests that wait are joined, tested, looked at and landed together"
  const shared = "the train: finished quests that wait are joined — take it back: a change that two of a train both made stays for the other"
  const timeoutLine = `FAIL ${train}: Timed out waiting for: all are being written`
  const footer = `    0.5s  ${shared}`
  const log = [`PASS ${shared}`, timeoutLine, "", "1/2 passed in 180.5s (2 parallel)", "Failed:",
    `  - ${train}`, "Slowest:", `  180.5s  ${train}`, footer].join("\\n")
  const run = `if [ "$(git rev-parse HEAD)" = "${cHead}" ]; then echo PASS; else printf '%b\\n' '${log}'; exit 1; fi`
  const compare = () => prove(project, { commit: cHead, base: cBase, wants: [{ run, before: true }] })
  const first = await compare()
  need("proofs" in first, "trial timeout returned proofs")
  const timed = first.proofs[0]!
  eq(timed.now?.code, 0, "candidate passed")
  eq(timed.before?.code, 1, "trial timed out internally with exit 1")
  eq(timed.state, "bad", "a trial timeout hidden by the summary proves nothing")
  need(timed.before && timed.before.error?.includes("Timed out waiting for: all are being written"), "report the trial timeout")
  need((await proofText(timed, 3000)).includes(`Slowest:\n  180.5s  ${train}\n${footer}`), "the stored old log retains the slowest summary")
  const oldKey = sha256(JSON.stringify(["before", project.id, baseTree, [], run, 300]))
  need(timed.before.key !== oldKey, "invalidate old keys whose last line hid the timeout")
  save("quest", {
    id: "q-trial-timeout", n: 13, project: project.id, title: "Trial timeout", goal: "Retry",
    state: "judging", round: 1, at: Date.now(), proofs: [timed],
  })
  const second = await compare()
  need("proofs" in second, "second trial timeout returned proofs")
  eq(second.proofs[0]!.before?.cache, "fresh", "neither store nor server may reuse the timed-out trial")
  eq(second.proofs[0]!.state, "bad", "repeated timeout still proves nothing")

  // 3e. Old-side timeout is rejected end-to-end (not accepted as failing-before)
  const prevSec = timing.seconds
  timing.seconds = 1
  try {
    const rTimeout = await prove(project, {
      commit: cHead,
      base: cBase,
      wants: [{ run: `${bunExe} tests/hang-on-old.js`, before: true, files: ["tests/hang-on-old.js"], minutes: 2 }],
    })
    need("proofs" in rTimeout, "old-side timeout returned proofs")
    const pt = rTimeout.proofs[0]!
    eq(pt.state, "bad", "old-side timeout must be rejected")
    eq(pt.now?.code, 0, "new side still passed")
    eq(pt.before?.late, true, "old side marked late")
    eq(pt.before?.code, null, "old side code is null")
    need(/timed out|proves nothing/i.test(pt.why ?? ""), `old-side timeout reason: ${pt.why}`)
  } finally {
    timing.seconds = prevSec
  }

  // 3f. Missing-file error is preserved as unsuccessful before evidence
  const rMissing = await prove(project, {
    commit: cHead,
    base: cBase,
    wants: [{ run: `${bunExe} tests/check.js`, before: true, files: ["tests/does-not-exist.js"] }],
  })
  need("proofs" in rMissing, "missing-file prove returned proofs")
  const pm = rMissing.proofs[0]!
  eq(pm.state, "bad", "missing file is bad")
  need(pm.before, "missing-file error preserved on proof.before")
  eq(pm.before.code, null, "missing-file evidence has null exit code")
  need(pm.before.error?.includes("tests/does-not-exist.js"), `missing-file error recorded: ${pm.before.error}`)
  eq(pm.before.commit, cBase, "missing-file evidence records actual base commit")
  eq(pm.before.requested, cBase, "missing-file evidence records requested base")
  eq(pm.before.tree, baseTree, "missing-file evidence records base tree")
  eq(pm.before.files, [{ path: "tests/does-not-exist.js" }], "missing-file evidence records requested path")
  eq(verdict(pm.what, mkRun({ code: 0 }), pm.before).state, "bad", "verdict rejects preserved missing-file evidence")

  // --- 4. Read-only deploy/proof-audit.ts on synthetic duplicate Quest 96 P6 records ---
  const auditSecret = ["sk", "live", "AUDITSECRET1234567890abcdef"].join("_")
  const trainCmd = 'bun deploy/trial.ts "the train: finished quests that wait are joined"'
  const trainFile1 = "deploy/trials/the-train-finished-quests-that-wait-are-joined.ts"
  const trainFile2 = "deploy/trials/the-train-finished-quests-that-wait-are-joined-shared-change.ts"

  const q96OldMedia = await keep(
    new TextEncoder().encode(`$ ${trainCmd}\nexit 0 · 10.4s · alpha · ${cBase.slice(0, 8)}\n\nAUDIT_OLD_LOG: PASS old scenario token=${auditSecret}\n`),
    { name: "q96-old.txt", by: "ichor", project: project.id, type: "text/plain" },
  )
  const q96NewMedia = await keep(
    new TextEncoder().encode(`$ ${trainCmd}\nexit 0 · 5.2s · alpha · ${cHead.slice(0, 8)}\n\nAUDIT_NEW_LOG: PASS new shared scenario token=${auditSecret}\n`),
    { name: "q96-new.txt", by: "ichor", project: project.id, type: "text/plain" },
  )

  const sharedBeforeKey = "deadbeef".repeat(8)
  const q96Proofs: Proof[] = [
    { id: "P1", n: 1, what: { run: "echo p1" }, state: "ok" },
    { id: "P2", n: 1, what: { run: "echo p2" }, state: "ok" },
    { id: "P3", n: 2, what: { run: "echo p3" }, state: "ok" },
    { id: "P4", n: 2, what: { run: "echo p4" }, state: "ok" },
    { id: "P5", n: 2, what: { run: "echo p5" }, state: "ok" },
    {
      id: "P6",
      n: 3,
      what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] },
      state: "bad",
      why: "It also passes on the code from before, so it proves nothing.",
      now: mkRun({
        key: "cafe0001".repeat(8),
        commit: cHead,
        requested: cHead,
        tree: headTree,
        code: 0,
        ms: 5200,
        reused: false,
        cache: "fresh",
        last: "AUDIT_NEW_LOG: PASS",
        out: q96NewMedia.id,
      }),
      before: mkRun({
        key: sharedBeforeKey,
        commit: cBase,
        tree: baseTree,
        code: 0,
        ms: 10400,
        last: "AUDIT_OLD_LOG: PASS",
        out: q96OldMedia.id,
      }),
    },
  ]

  save("quest", {
    id: "q-96",
    n: 96,
    project: project.id,
    title: "Take it back: a quest joined with others",
    goal: "Train undo",
    base: cBase,
    commit: cHead,
    state: "stuck",
    round: 9,
    at: Date.now(),
    proofs: q96Proofs,
    asked: [{ of: 1, what: "Train undo", there: false, saw: "P6 passed on both", proofs: ["P6"] }],
  })
  const mkQ96Task = (over: Partial<Task> & { n: number }): Task => ({
    id: `q96-t${over.n}`,
    quest: "q-96",
    title: `Task ${over.n}`,
    brief: "brief",
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    ...over,
  })
  save("task", mkQ96Task({ n: 1, prove: [{ run: "echo p1" }, { run: "echo p2" }] }))
  save("task", mkQ96Task({ n: 2, prove: [{ run: "echo p3" }, { run: "echo p4" }, { run: "echo p5" }] }))
  save("task", mkQ96Task({
    n: 3,
    role: "builder",
    base: cBase,
    prove: [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }],
    proofs: [{
      id: "P1",
      n: 3,
      what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] },
      state: "bad",
      before: mkRun({ key: sharedBeforeKey, commit: cBase, tree: baseTree, code: 0, out: q96OldMedia.id }),
    }],
  }))
  save("task", mkQ96Task({
    n: 4,
    role: "repair",
    base: "44440000".repeat(5),
    prove: [{ run: trainCmd, before: true, files: ["src/undo-train.ts", trainFile1] }],
  }))
  save("task", mkQ96Task({
    n: 5,
    role: "repair",
    base: "55550000".repeat(5),
    prove: [{ run: trainCmd, before: true, files: [trainFile1, trainFile2] }],
  }))

  // Snapshot store memory and SQLite rows before running the read-only diagnostic.
  const snapshotMemory = () => JSON.stringify({
    projects: all("project"),
    quests: all("quest"),
    tasks: all("task"),
    media: all("media"),
  })
  const { fakeTs } = await import("../fake-ts.ts")
  const ts = fakeTs()
  const snapshotDb = () => JSON.stringify({
    projects: ts.docs("project"),
    quests: ts.docs("quest"),
    tasks: ts.docs("task"),
    media: ts.docs("media"),
  })
  // Mirror in-memory docs into fake TerraScale for the CLI subprocess check.
  for (const kind of ["project", "quest", "task", "media"] as const) {
    for (const doc of all(kind)) ts.seed(kind, doc)
  }
  const beforeMem = snapshotMemory()
  const beforeDb = snapshotDb()

  const withTsEnv = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = { TS_URL: process.env.TS_URL, TS_KEY: process.env.TS_KEY, TS_DATABASE: process.env.TS_DATABASE }
    Object.assign(process.env, ts.env)
    try { return await fn() } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    }
  }
  const auditMod = await import("../proof-audit.ts")
  const report = await withTsEnv(() => auditMod.auditQuestProof({ quest: "96", proofId: "P6", project: project.id }))
  need(!report.guest, "owner audit returns full report")
  eq(report.quest.n, 96, "audit selected quest 96")
  eq(report.proofId, "P6", "audit selected P6")
  eq(report.effective?.id, "P6", "effective selection is P6")
  eq(report.effective?.n, 3, "effective owner stays T3")
  eq(report.effective?.base, "main", "effective base stays OLD_MAIN")
  eq(report.effective?.resolvedBase, cBase, "effective resolved base is pre-quest base")
  eq(report.effective?.what.files, [trainFile1, trainFile2], "effective files exclude product files and obsolete deploy/trial.ts")
  eq(report.duplicateTasks, [3, 4, 5], "audit lists original task 3 and both repair tasks 4 and 5")
  need(report.duplicateCount === 4, `expected 4 matching declarations (3 prove + 1 task proof), got ${report.duplicateCount}`)
  eq(report.storedQuestProofs.length, 1, "audit found stored P6 on quest")
  eq(report.storedQuestProofs[0]!.before?.legacyBefore, true, "audit flags legacy stored before run lacking provenance")
  need(report.cacheMatches.filter(m => m.key === sharedBeforeKey).length === 2, "audit traces shared before cache key across quest and task")
  need(report.storedQuestProofs[0]!.logs.old?.text.includes("AUDIT_OLD_LOG"), "audit preserves old log")
  need(report.storedQuestProofs[0]!.logs.new?.text.includes("AUDIT_NEW_LOG"), "audit preserves new log")

  const formattedAudit = auditMod.formatAuditReport(report)
  need(formattedAudit.includes("T3 [builder") && formattedAudit.includes("T4 [repair") && formattedAudit.includes("T5 [repair"), `audit text must list all duplicate tasks:\n${formattedAudit}`)
  need(formattedAudit.includes("LEGACY_NO_PROVENANCE") && formattedAudit.includes(sharedBeforeKey), `audit text must show cache provenance:\n${formattedAudit}`)
  need(formattedAudit.includes("Old log") && formattedAudit.includes("AUDIT_OLD_LOG"), `audit text must show Old log:\n${formattedAudit}`)
  need(formattedAudit.includes("New log") && formattedAudit.includes("AUDIT_NEW_LOG"), `audit text must show New log:\n${formattedAudit}`)
  need(!formattedAudit.includes(auditSecret) && !formattedAudit.includes("AUDITSECRET") && formattedAudit.includes("(hidden)"), `audit text must hide secrets:\n${formattedAudit}`)

  // Guest audit mode must never expose private logs, commands, or secrets.
  const guestReport = await withTsEnv(() => auditMod.auditQuestProof({ quest: "96", proofId: "P6", project: project.id, guest: true }))
  need(guestReport.guest === true, "guest report flagged guest")
  const guestOut = auditMod.formatAuditReport(guestReport)
  need(!guestOut.includes("AUDIT_OLD_LOG") && !guestOut.includes("AUDIT_NEW_LOG") && !guestOut.includes("trial.ts") && !guestOut.includes("AUDITSECRET"), `guest audit leaked private info:\n${guestOut}`)

  // Run CLI subprocess directly as the God/owner invokes it.
  const cliEnv = {
    PATH: process.env.PATH!,
    HOME: root,
    ICHOR_HOME: `${root}/ichor`,
    T3CODE_HOME: `${root}/t3`,
    ICHOR_TEST: "1",
    ...ts.env,
  }
  const cliProc = Bun.spawn([bunExe, join(import.meta.dir, "../proof-audit.ts"), "96", "P6", "--project", project.name], {
    env: cliEnv,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [cliExit, cliOut, cliErr] = await Promise.all([cliProc.exited, new Response(cliProc.stdout).text(), new Response(cliProc.stderr).text()])
  eq(cliExit, 0, `proof-audit CLI failed: ${cliErr}`)
  need(cliOut.includes("T3 [builder") && cliOut.includes("T4 [repair") && cliOut.includes("T5 [repair"), `CLI missing duplicate tasks:\n${cliOut}`)
  need(cliOut.includes("AUDIT_OLD_LOG") && cliOut.includes("AUDIT_NEW_LOG"), `CLI missing dual logs:\n${cliOut}`)
  need(!cliOut.includes(auditSecret) && !cliOut.includes("AUDITSECRET"), `CLI leaked secret:\n${cliOut}`)

  const cliJsonProc = Bun.spawn([bunExe, join(import.meta.dir, "../proof-audit.ts"), "96", "P6", "--project", project.name, "--json"], {
    env: cliEnv,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [cliJsonExit, cliJsonOut, cliJsonErr] = await Promise.all([cliJsonProc.exited, new Response(cliJsonProc.stdout).text(), new Response(cliJsonProc.stderr).text()])
  eq(cliJsonExit, 0, `proof-audit --json failed: ${cliJsonErr}`)
  need(!cliJsonOut.includes(auditSecret) && !cliJsonOut.includes("AUDITSECRET"), "CLI --json leaked secret")
  const parsedJson = JSON.parse(cliJsonOut)
  eq(parsedJson.duplicateTasks, [3, 4, 5], "CLI --json duplicateTasks")

  // Stored records must be completely unchanged after all diagnostic calls.
  eq(snapshotMemory(), beforeMem, "read-only audit must not mutate in-memory store records")
  eq(snapshotDb(), beforeDb, "read-only audit must not modify TerraScale store records")
  ts.close()
} finally {
  clearInterval(renewLoad)
}

console.log("All proof-evidence tests passed.")
process.exit(0)
