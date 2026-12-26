/**
 * End-to-end and unit checks for src/proving.ts and src/proven.ts:
 * - isolated process with throwaway HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY
 * - exit 0, wrong exit code, expected exit 3, before/after fail-then-pass, passes-on-both, missing/invalid files
 * - hanging command with setsid child cleaned up completely (via exported timing)
 * - long output cut in the middle (both ~15 KB and >250 KB server-capped), ANSI stripped
 * - secrets at start, middle, right at cut boundary, PEM key across tail boundary, and in command itself
 * - HTML-starting output stored safely with keep()
 * - concurrent dedup (same command at once runs once) and same-tree reuse across commits
 * - side-by-side concurrency timing, picture/page wants -> state none, server failures / rented exclusion -> wait
 * - every state of verdict(), proofText(), provenRows(), provenCount(), and proofLine() (owner + guest)
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Proof, ProofRun, Quest, Server, Task } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// Re-exec in an isolated child process with throwaway HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY.
const root = process.env.ICHOR_PROVING_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proving-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROVING_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proving-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Proving\n\temail = proving@localhost\n[init]\n\tdefaultBranch = main\n")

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

// Import Ichor modules only inside the isolated child so store.ts and media.ts use ICHOR_HOME.
const { checksAll, collectQuestProofs, endProof, failedLines, prove, proofText, timing, verdict } = await import("../../src/proving.ts")
const { proofLine, provenCount, provenRows } = await import("../../src/proven.ts")
const { read } = await import("../../src/media.ts")
const { all, get, remove, save, show } = await import("../../src/store.ts")

// --- Set up a bare git repository and a local store server ---

const bareRepo = `${root}/origin.git`
const workRepo = `${root}/work`
git(["init", "--bare", "-q", bareRepo])
git(["init", "-q", workRepo])
git(["remote", "add", "origin", bareRepo], workRepo)

// Base commit (c1): buggy add() returns a - b
writeRel(workRepo, "math.js", "export const add = (a, b) => a - b;\n")
writeRel(workRepo, "always.js", "console.log('always ok');\n")
git(["add", "."], workRepo)
git(["commit", "-q", "-m", "base commit"], workRepo)
const c1 = git(["rev-parse", "HEAD"], workRepo)
git(["push", "-q", "origin", "HEAD:main"], workRepo)

// Fix commit (c2): fixes add() and adds a new test file tests/add.test.js
writeRel(workRepo, "math.js", "export const add = (a, b) => a + b;\n")
writeRel(workRepo, "tests/add.test.js", [
  "import { add } from '../math.js';",
  "if (add(2, 3) !== 5) { console.error('expected 5, got', add(2, 3)); process.exit(1); }",
  "console.log('add test passed');",
].join("\n") + "\n")
git(["add", "."], workRepo)
git(["commit", "-q", "-m", "fix add and add test"], workRepo)
const c2 = git(["rev-parse", "HEAD"], workRepo)
git(["push", "-q", "origin", "HEAD:feat"], workRepo)

// Same-tree commit (c3): empty commit with identical tree to c2
git(["commit", "--allow-empty", "-q", "-m", "same tree as c2"], workRepo)
const c3 = git(["rev-parse", "HEAD"], workRepo)
git(["push", "-q", "origin", "HEAD:feat-same-tree"], workRepo)
need(c2 !== c3, "c2 and c3 must be distinct commits")
eq(git(["rev-parse", `${c2}^{tree}`], workRepo), git(["rev-parse", `${c3}^{tree}`], workRepo), "c2 and c3 share the same tree")

const freshLoad = () => ({
  at: Date.now(),
  online: true,
  cores: 8,
  load1: 0.2,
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
// Keep the local server's load fresh even when the test takes over STALE_MS (60s) on a busy server.
const renewLoad = setInterval(() => {
  const cur = get("server", localServer.id)
  if (cur) show("server", { ...cur, load: freshLoad() })
}, 1_000)
renewLoad.unref()

const project: Project = save("project", {
  id: "proj-proof",
  name: "Proving Demo",
  url: bareRepo,
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
})

const bunExe = process.execPath

// --- 1. Exit 0, media output format, picture/page wants -> none, worktree cleaned ---
{
  const res = await prove(project, {
    commit: c2,
    wants: [
      { run: "printf '\\033[32mhello green\\033[0m\\nsecond line\\n\\n'" },
      { picture: "Homepage after change" },
      { page: "https://example.invalid/" },
    ],
  })
  need("proofs" in res, `Expected proofs, got wait: ${"wait" in res ? res.wait : ""}`)
  eq(res.proofs.length, 3, "3 wants produce 3 proofs")
  const [p1, p2, p3] = res.proofs
  eq(p1!.id, "P1", "first id P1")
  eq(p1!.state, "ok", "exit 0 proof is ok")
  need(p1!.now, "p1 has now run")
  eq(p1!.now.code, 0, "p1 exit code 0")
  eq(p1!.now.commit, c2, "p1 commit matches")
  eq(p1!.now.server, localServer.id, "p1 server matches")
  eq(p1!.now.last, "second line", "last non-empty line matches")
  need(p1!.now.out, "p1 stored output media id")
  const media = await read(p1!.now.out!)
  need(media, "media document is readable")
  eq(media.doc.by, "ichor", "media by ichor")
  eq(media.doc.project, project.id, "media project set")
  eq(media.doc.project, project.id, "a picture belongs to its God")
  const storedText = new TextDecoder().decode(media.bytes)
  const storedLines = storedText.split("\n")
  need(storedLines[0]!.startsWith("$ "), `Line 1 starts with $ command: ${storedLines[0]}`)
  need(storedLines[1]!.includes("exit 0") && storedLines[1]!.includes("local") && storedLines[1]!.includes(c2.slice(0, 8)), `Line 2 metadata: ${storedLines[1]}`)
  need(storedText.includes("hello green") && !storedText.includes("\x1b"), "ANSI stripped cleanly")

  eq(p2!.id, "P2", "picture id P2")
  eq(p2!.state, "none", "picture want returns state none")
  eq(p3!.id, "P3", "page id P3")
  eq(p3!.state, "none", "page want returns state none")

  // Verify no wt-* directory left behind
  const proofsDir = `${root}/ichor/proofs`
  const leftovers = existsSync(proofsDir) ? readdirSync(proofsDir).filter(f => f.startsWith("wt-")) : []
  eq(leftovers.length, 0, `No leftover worktrees after ok run, found: ${leftovers.join(", ")}`)
}

// --- 2. Wrong exit code + proofText() + worktree cleanup on error ---
{
  const res = await prove(project, {
    commit: c2,
    wants: [{ run: "echo before-fail; echo something broke >&2; exit 2" }],
  })
  need("proofs" in res, "wrong exit code returns proofs, not wait")
  const p = res.proofs[0]!
  eq(p.state, "bad", "exit 2 when expecting 0 is bad")
  eq(p.now?.code, 2, "recorded exit code 2")
  need(p.why?.includes("2") && p.why?.includes("0"), `why names both exit codes: ${p.why}`)
  eq(p.now?.last, "something broke", "stderr captured into output and last line")

  const text = await proofText(p, 500)
  need(text.includes("exit 2") && text.includes("something broke") && text.includes("before-fail"), `proofText content:\n${text}`)
  need(text.length <= 500, "proofText respects most limit")
}

// --- 3. Expected exit 3 (passes on 3, fails on 0) ---
{
  const res = await prove(project, {
    commit: c2,
    wants: [
      { run: "echo expected three; exit 3", exit: 3 },
      { run: "echo got zero; exit 0", exit: 3 },
    ],
  })
  need("proofs" in res, "exit 3 test returns proofs")
  eq(res.proofs[0]!.state, "ok", "exit 3 with exit:3 passes")
  eq(res.proofs[0]!.now?.code, 3, "code is 3")
  eq(res.proofs[1]!.state, "bad", "exit 0 with exit:3 fails")
  need(res.proofs[1]!.why?.includes("0") && res.proofs[1]!.why?.includes("3"), `exit:3 failure names both codes: ${res.proofs[1]!.why}`)
}

// --- 4. Before & after: fails on old code and passes on new code ---
{
  const res = await prove(project, {
    commit: c2,
    base: c1,
    wants: [{ run: `${bunExe} tests/add.test.js`, before: true, files: ["tests/add.test.js"] }],
  })
  need("proofs" in res, "before/after pass returns proofs")
  const p = res.proofs[0]!
  eq(p.state, "ok", "fails on base and passes on new commit => ok")
  eq(p.now?.code, 0, "now exited 0")
  eq(p.before?.code, 1, "before exited 1")
  eq(p.now?.last, "add test passed", "now last line")
  need(p.before?.last.includes("expected 5"), `before last line shows old bug: ${p.before?.last}`)
}

// --- 5. Before & after: passes on BOTH => bad ---
{
  const res = await prove(project, {
    commit: c2,
    base: c1,
    wants: [{ run: `${bunExe} always.js`, before: true }],
  })
  need("proofs" in res, "passes-on-both returns proofs")
  const p = res.proofs[0]!
  eq(p.state, "bad", "passes on both => bad")
  eq(p.now?.code, 0, "now exited 0")
  eq(p.before?.code, 0, "before exited 0")
  need(p.why?.toLowerCase().includes("before") && p.why?.toLowerCase().includes("proves nothing"), `why explains passes on before: ${p.why}`)
}

// --- 6. Missing test file and invalid file paths in `files` ---
{
  const res = await prove(project, {
    commit: c2,
    base: c1,
    wants: [
      { run: "echo hi", before: true, files: ["tests/nope.test.js"] },
      { run: "echo hi", before: true, files: ["../escape.js"] },
      { run: "echo hi", before: true, files: ["/etc/passwd"] },
      { run: "echo hi", before: true, files: ["--option"] },
    ],
  })
  need("proofs" in res, "missing/invalid files return proofs")
  eq(res.proofs[0]!.state, "bad", "missing file is bad")
  need(res.proofs[0]!.why?.includes("tests/nope.test.js"), `missing file reason names file: ${res.proofs[0]!.why}`)
  eq(res.proofs[1]!.state, "bad", ".. path rejected")
  need(res.proofs[1]!.why?.includes("../escape.js"), `.. reason names file: ${res.proofs[1]!.why}`)
  eq(res.proofs[2]!.state, "bad", "absolute path rejected")
  eq(res.proofs[3]!.state, "bad", "option-like path rejected")
}

// --- 7. Hanging command with a setsid child (killed completely, no process left) ---
{
  const pidFile = `${root}/setsid.pid`
  const prevSec = timing.seconds
  timing.seconds = 1
  try {
    const res = await prove(project, {
      commit: c2,
      wants: [{
        run: `setsid bash -c 'echo $$ > "${pidFile}"; sleep 60' </dev/null >/dev/null 2>&1 & sleep 60`,
        minutes: 2,
      }],
    })
    need("proofs" in res, "hang test returns proofs")
    const p = res.proofs[0]!
    eq(p.state, "bad", "timed-out proof is bad")
    eq(p.now?.code, null, "timed-out code is null")
    eq(p.now?.late, true, "timed-out late is true")
    need(p.why?.includes("2 minutes"), `timeout reason says minutes: ${p.why}`)

    // Verify the setsid child actually started AND is now dead.
    need(existsSync(pidFile), "setsid child wrote its pid file")
    const leakedPid = Number(readFileSync(pidFile, "utf8").trim())
    need(Number.isInteger(leakedPid) && leakedPid > 1, `valid setsid pid: ${leakedPid}`)
    let alive = false
    try { process.kill(leakedPid, 0); alive = true } catch {}
    need(!alive, `setsid child pid ${leakedPid} is still alive after proof ended!`)

    const left = readdirSync("/proc").filter(d => /^\d+$/.test(d) && d !== String(process.pid)).filter(d => {
      try { return readFileSync(`/proc/${d}/cmdline`, "utf8").includes(pidFile) } catch { return false }
    })
    eq(left.join(" "), "", "no process of the command remains")
  } finally {
    timing.seconds = prevSec
  }
}

// --- 8. Long output cut in the middle (both ~16 KB and >250 KB) ---
{
  const res = await prove(project, {
    commit: c2,
    wants: [{
      run: `${bunExe} -e 'for (let i = 1; i <= 250; i++) console.log("LINE " + String(i).padStart(3, "0") + " " + "text ".repeat(12));'`,
    }],
  })
  need("proofs" in res, "long output returns proofs")
  const p = res.proofs[0]!
  eq(p.state, "ok", "long output passes")
  need(p.now?.out, "long output kept in media")
  const media = await read(p.now!.out!)
  need(media, "long output media readable")
  const full = new TextDecoder().decode(media.bytes)
  const body = full.slice(full.indexOf("\n\n") + 2)
  need(body.length <= 8_000, `cut body <= 8000 chars, got ${body.length}`)
  need(body.includes("LINE 001 "), "head preserved")
  need(body.includes("LINE 250 "), "tail preserved")
  need(/characters left out/.test(body), `middle cut marker present: ${body.slice(3800, 4200)}`)
  need(!body.includes("LINE 125 "), "middle lines omitted")
  need(p.now!.last.startsWith("LINE 250 "), `last line preserved: ${p.now!.last}`)
  need(p.now!.last.length <= 200, "last line <= 200 chars")
}

// --- 9. Secrets at start, middle, right where it is cut, PEM key across >200 KB tail boundary, and in command ---
{
  const kStart = ["sk", "live", "STARTSECRET1234567890abcdef"].join("_")
  const kCut = ["sk", "live", "CUTBOUNDARY9876543210fedcba"].join("_")
  const kMid = ["ghp", "MIDDLESECRET1234567890abcdef12"].join("_")
  const kCmd = ["sk", "live", "CMDSECRET1234567890abcdefgh"].join("_")
  const pemBegin = ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" ")
  const pemEnd = ["-----END RSA", "PRIVATE KEY-----"].join(" ")
  const pemChunk = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9TESTKEYLINE"

  // Part A: ~12 KB output with keys at start, right across char 3976 (the 8 KB cut boundary), and in middle; plus key in cmd.
  const secretScript = `${root}/emit-secrets.js`
  writeFileSync(secretScript, `
console.log("start key: ${kStart}");
for (let i = 0; i < 50; i++) console.log("pad_head_" + String(i).padStart(2, "0") + "_" + "a".repeat(65));
console.log("at cut boundary: ${kCut}");
for (let i = 0; i < 30; i++) console.log("pad_mid_" + String(i).padStart(2, "0") + "_" + "b".repeat(65));
console.log("middle key: ${kMid}");
for (let i = 0; i < 80; i++) console.log("pad_tail_" + String(i).padStart(2, "0") + "_" + "c".repeat(65));
console.log("done clean line");
`)
  const res = await prove(project, {
    commit: c2,
    wants: [{ run: `FAKE_KEY=${kCmd} ${bunExe} "${secretScript}"` }],
  })
  need("proofs" in res, "secret output returns proofs")
  const p = res.proofs[0]!
  eq(p.state, "ok", "secret command ok")
  need(!p.what.run!.includes(kCmd) && p.what.run!.includes("(hidden)"), `command itself hidden before storing: ${p.what.run}`)
  const media = await read(p.now!.out!)
  need(media, "secret output media readable")
  const stored = new TextDecoder().decode(media.bytes)
  for (const s of [kStart, kCut, kMid, kCmd, "STARTSECRET", "CUTBOUNDARY", "MIDDLESECRET", "CMDSECRET"]) {
    need(!stored.includes(s), `Secret leaked in stored output: ${s}`)
    need(!p.now!.last.includes(s), `Secret leaked in last line: ${s}`)
  }
  need(stored.includes("(hidden)"), "hidden placeholder present")

  // Part B: >250 KB output with PEM private key straddling the last-100 KB server boundary (END before BEGIN in tail).
  const pemScript = `${root}/emit-pem.js`
  writeFileSync(pemScript, `
for (let i = 0; i < 1600; i++) console.log("HEAD " + String(i).padStart(4, "0") + " " + "head ".repeat(14));
console.log("${pemBegin}");
for (let i = 0; i < 1200; i++) console.log("${pemChunk}" + String(i).padStart(4, "0"));
console.log("${pemEnd}");
for (let i = 0; i < 1400; i++) console.log("TAIL " + String(i).padStart(4, "0") + " " + "tail ".repeat(14));
console.log("final tail marker");
`)
  const resPem = await prove(project, {
    commit: c2,
    wants: [{ run: `${bunExe} "${pemScript}"` }],
  })
  need("proofs" in resPem, "pem output returns proofs")
  const pemProof = resPem.proofs[0]!
  eq(pemProof.state, "ok", "pem command ok")
  const pemMedia = await read(pemProof.now!.out!)
  need(pemMedia, "pem output media readable")
  const pemStored = new TextDecoder().decode(pemMedia.bytes)
  const pemBody = pemStored.slice(pemStored.indexOf("\n\n") + 2)
  need(pemBody.length <= 8_000, `pem cut body <= 8000, got ${pemBody.length}`)
  need(!pemStored.includes(pemChunk), "PEM body lines across 100 KB tail boundary must be dropped")
  need(!pemStored.includes("END RSA PRIVATE KEY"), "dangling END line must be dropped")
  need(pemStored.includes("final tail marker"), "safe tail lines after END preserved")
}

// --- 10. Output that begins with an HTML tag is still stored safely via keep() ---
{
  const res = await prove(project, {
    commit: c2,
    wants: [{ run: `printf '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>\\n'` }],
  })
  need("proofs" in res, "html output returns proofs")
  const p = res.proofs[0]!
  eq(p.state, "ok", "html output ok")
  need(p.now?.out, "html output stored cleanly because line 1 starts with $")
  const media = await read(p.now!.out!)
  need(media, "html output media readable")
  eq(media.doc.type, "text/plain", "stored as text/plain")
  const text = new TextDecoder().decode(media.bytes)
  need(text.startsWith("$ ") && text.includes("<!DOCTYPE html>"), "stored with $ header and html body")
}

// --- 11. Two equal commands at once run ONCE (in-flight dedup) ---
{
  const countFile = `${root}/concurrent-count.txt`
  const cmd = `sleep 0.3; echo run >> "${countFile}"; echo done-once`
  const [r1, r2] = await Promise.all([
    prove(project, { commit: c2, wants: [{ run: cmd }] }),
    prove(project, { commit: c2, wants: [{ run: cmd }] }),
  ])
  need("proofs" in r1 && "proofs" in r2, "both concurrent proves succeeded")
  eq(r1.proofs[0]!.state, "ok", "r1 ok")
  eq(r2.proofs[0]!.state, "ok", "r2 ok")
  eq(r1.proofs[0]!.now!.key, r2.proofs[0]!.now!.key, "same key")
  eq(r1.proofs[0]!.now!.ms, r2.proofs[0]!.now!.ms, "the second is the answer of the first")
  const lines = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean)
  eq(lines.length, 1, `equal concurrent commands ran once, got ${lines.length}`)
}

// --- 12. Same tree under another commit is NOT run again (store cache hit) ---
{
  const countFile = `${root}/tree-cache-count.txt`
  const cmd = `echo run >> "${countFile}"; echo cached-ok`
  const r1 = await prove(project, { commit: c2, wants: [{ run: cmd }] })
  need("proofs" in r1, "c2 prove succeeded")
  const linesAfter1 = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean)
  eq(linesAfter1.length, 1, "first run executed once")

  // Persist the proof on a task of this project, then run the same command on c3 (different commit, identical tree).
  const qCache: Quest = save("quest", {
    id: "q-cache",
    n: 1,
    project: project.id,
    title: "Cache quest",
    goal: "Test cache",
    state: "working",
    round: 1,
    at: Date.now(),
  })
  save("task", {
    id: "q-cache-1",
    quest: qCache.id,
    n: 1,
    title: "Task 1",
    brief: "b",
    after: [],
    state: "done",
    tries: 1,
    proofs: r1.proofs,
  })

  const r2 = await prove(project, { commit: c3, wants: [{ run: cmd }] })
  need("proofs" in r2, "c3 prove succeeded")
  eq(r2.proofs[0]!.state, "ok", "c3 proof ok")
  eq(r2.proofs[0]!.now!.key, r1.proofs[0]!.now!.key, "c3 produced same cache key as c2")
  eq(r2.proofs[0]!.now!.at, r1.proofs[0]!.now!.at, "c3 reused stored ProofRun")
  const linesAfter2 = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean)
  eq(linesAfter2.length, 1, `same tree under another commit must not run again, got ${linesAfter2.length}`)
}

// --- 13. Two commands side by side take about as long as one + stale checkout cleanup ---
{
  const staleDir = `${root}/ichor/proofs/wt-stale0`
  mkdirSync(staleDir, { recursive: true })
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000)
  utimesSync(staleDir, threeHoursAgo, threeHoursAgo)

  const tOne0 = performance.now()
  const rOne = await prove(project, {
    commit: c2,
    wants: [{ run: "sleep 1.0; echo par-one" }],
  })
  const elapsedOne = performance.now() - tOne0
  need("proofs" in rOne, "single sleep command succeeded")
  need(!existsSync(staleDir), "leftover checkout older than 2 hours was removed on next run")

  const tTwo0 = performance.now()
  const res = await prove(project, {
    commit: c2,
    wants: [
      { run: "s=$(date +%s%3N); sleep 1.0; e=$(date +%s%3N); echo \"$s $e\"" },
      { run: "s=$(date +%s%3N); sleep 1.0; e=$(date +%s%3N); echo \"$s $e\" # b" },
    ],
  })
  const elapsedTwo = performance.now() - tTwo0
  need("proofs" in res, "parallel commands succeeded")
  eq(res.proofs[0]!.state, "ok", "par-a ok")
  eq(res.proofs[1]!.state, "ok", "par-b ok")
  const [sA, eA] = res.proofs[0]!.now!.last.split(" ").map(Number)
  const [sB, eB] = res.proofs[1]!.now!.last.split(" ").map(Number)
  need(sA! < eB! && sB! < eA!, `two commands did not overlap in time: A=[${sA},${eA}] B=[${sB},${eB}]`)
  // Both overlapped, as shown above. The whole time also counts what else this server does just now, so one slow try says nothing.
  let best = elapsedTwo
  for (let i = 0; i < 3 && best >= elapsedOne + 900; i++) {
    const t = performance.now()
    await prove(project, { commit: c2, wants: [{ run: `sleep 1.0; echo again-a-${i}` }, { run: `sleep 1.0; echo again-b-${i}` }] })
    best = Math.min(best, performance.now() - t)
  }
  need(best < elapsedOne + 900, `two 1.0s commands side by side took ${best}ms vs ${elapsedOne}ms for one (expected parallel, not serial)`)

  // Two checks of the same code at the same time, as two builders do: neither may end the other.
  const twin = join(import.meta.dir, "../../src/proving.ts")
  need(readFileSync(twin, "utf8").includes('mark="$KEY-'), "each run must mark its own processes, not all of the same key")
  const same = { commit: c2, wants: [{ run: "sleep 0.6; echo twin-done" }] }
  const twins = await Promise.all([prove({ ...project, id: "p-twin-1" }, same), prove({ ...project, id: "p-twin-2" }, same)])
  for (const x of twins) {
    need("proofs" in x, "twin check ran")
    eq(x.proofs[0]!.state, "ok", `twin check of the same code: ${x.proofs[0]!.why ?? ""}`)
  }

  // At most 3 commands run at once per server; a 4th queues until a slot frees.
  const activeDir = `${root}/slots`
  mkdirSync(activeDir, { recursive: true })
  const slotCmd = (id: number) => `f="${activeDir}/${id}"; touch "$f"; ls -1 "${activeDir}" | wc -l; sleep 0.35; rm -f "$f"`
  const rSlots = await prove(project, {
    commit: c2,
    wants: [1, 2, 3, 4].map(n => ({ run: slotCmd(n) })),
  })
  need("proofs" in rSlots, "4 queued commands succeeded")
  const peak = Math.max(...rSlots.proofs.map(p => Number(p.now?.last ?? 0)))
  need(peak >= 2 && peak <= 3, `server concurrency peak must be between 2 and 3, got ${peak}`)
}

// --- 13b. A fresh copy gets its packages first, and a command that changes HOME still finds its programs ---
{
  writeRel(workRepo, "dep/package.json", JSON.stringify({ name: "proof-dep", version: "1.0.0", main: "index.js" }))
  writeRel(workRepo, "dep/index.js", "module.exports = 'from-package';\n")
  writeRel(workRepo, "package.json", JSON.stringify({ name: "proof-app", private: true, dependencies: { "proof-dep": "file:./dep" } }))
  writeRel(workRepo, ".gitignore", "node_modules\n")
  writeRel(workRepo, "uses-dep.js", "console.log(require('proof-dep'));\n")
  // As on our servers: small starters that find the real program only in their own home.
  mkdirSync(`${root}/shims`, { recursive: true })
  writeFileSync(`${root}/shims/mise`, `#!/bin/sh\n[ "$1" = bin-paths ] && [ "$HOME" = "${root}" ] && echo "${dirname(process.execPath)}"\nexit 0\n`, { mode: 0o755 })
  writeFileSync(`${root}/shims/bun`, `#!/bin/sh\n[ "$HOME" = "${root}" ] && exec "${process.execPath}" "$@"\necho "mise ERROR bun is not a mise bin" >&2\nexit 1\n`, { mode: 0o755 })
  writeFileSync(`${root}/.bash_profile`, `export PATH="${root}/shims:$PATH"\n`)
  const lock = Bun.spawnSync([process.execPath, "install"], { cwd: workRepo, stdout: "pipe", stderr: "pipe" })
  eq(lock.exitCode, 0, `bun install in the test repository: ${new TextDecoder().decode(lock.stderr)}`)
  git(["add", "."], workRepo)
  git(["commit", "-q", "-m", "use a package"], workRepo)
  const withDep = git(["rev-parse", "HEAD"], workRepo)
  git(["push", "-q", "origin", "HEAD:with-package"], workRepo)
  const r = await prove(project, { commit: withDep, wants: [{ run: "test -d node_modules/proof-dep && bun uses-dep.js" }, { run: "HOME=$(mktemp -d) bun uses-dep.js" }] })
  need("proofs" in r, "proofs with a package ran")
  for (const x of r.proofs) {
    eq(x.state, "ok", `${x.what.run}: ${x.why ?? ""} ${x.now?.last ?? ""}`)
    eq(x.now!.last, "from-package", "the package was really there")
  }
}

// --- 13c. What failed is told first, also when hundreds of lines about what passed come after it (quest 14 on 25 December) ---
{
  const r = await prove(project, { commit: c2, wants: [{ run: "for i in $(seq 1 40); do echo \"PASS before $i\"; done; echo 'error: Room invite did not arrive.' >&2; echo 'FAIL deploy/tests/quota.ts (exit 1, 5.4s)'; for i in $(seq 1 300); do echo \"PASS after $i with 0 failed\"; done; echo 'Failed: deploy/tests/quota.ts'; for i in $(seq 1 60); do echo \"All good things $i\"; done; exit 1" }] })
  need("proofs" in r, `long failing output ran${"wait" in r ? `: ${r.wait}` : ""}`)
  const told = await proofText(r.proofs[0]!, 900)
  need(told.length <= 900, `told text within its limit, got ${told.length}`)
  const at = told.indexOf("What failed:")
  const failedPart = told.slice(at)
  need(at > 0 && failedPart.includes("error: Room invite did not arrive.") && failedPart.includes("FAIL deploy/tests/quota.ts (exit 1, 5.4s)"), `the failing lines must be told: ${told}`)
  need(!told.slice(at, told.indexOf("\n...\n")).includes("PASS"), "what passed is no failure")
  eq(failedLines("PASS a\n0 failed\nTests: 0 errors, 12 passed\nAll error handling checks passed.\n✓ shows an error", 500), "", "no failure is invented")
  eq(failedLines("src/a.ts(3,5): error TS2304: Cannot find name 'x'.\n  ✗ adds two numbers\nnot ok 3 - parses\nerror: boom\nerror: boom", 500), "src/a.ts(3,5): error TS2304: Cannot find name 'x'.\n✗ adds two numbers\nnot ok 3 - parses\nerror: boom", "other tools are read too")
}

// --- 14. Server failures, rented exclusion, and no-room waits ---
{
  // Replace local server with an unreachable SSH server -> must return wait, never bad.
  remove("server", localServer.id)
  const brokenServer = save("server", {
    id: "broken",
    ssh: "nonexistent-ichor-proof-host.invalid",
    on: true,
    load: freshLoad(),
  })
  const rBroken = await prove(project, {
    commit: c2,
    wants: [{ run: "echo should-wait" }],
  })
  need("wait" in rBroken, "failing server must return wait, never bad")
  need(rBroken.wait.length > 0, "wait message non-empty")
  remove("server", brokenServer.id)

  // Only a rented server is awake -> prove must NOT use rented servers; returns place() wait message.
  const rented = save("server", {
    id: "rented-1",
    ssh: null,
    on: true,
    load: freshLoad(),
    rented: { instance: "inst-1", state: "awake", made: Date.now() },
  })
  const rRented = await prove(project, {
    commit: c2,
    wants: [{ run: "echo no-rented" }],
  })
  need("wait" in rRented, "rented server must not be used for proofs")
  eq(rRented.wait, "This project allows no server that is on.", "matches place() wait wording")
  eq(rRented.cause, "room", "matches place() cause")
  remove("server", rented.id)

  // Offline own server -> "No server answers."
  const offline = save("server", {
    id: "offline-1",
    ssh: null,
    on: true,
    load: { ...freshLoad(), online: false },
  })
  const rOffline = await prove(project, {
    commit: c2,
    wants: [{ run: "echo offline" }],
  })
  need("wait" in rOffline, "offline server returns wait")
  eq(rOffline.wait, "No server answers.", "offline wait matches place()")
  eq(rOffline.cause, "room", "offline cause is room")
  remove("server", offline.id)

  // Restore local server for cleanliness.
  save("server", { ...localServer, load: freshLoad() })
}

// --- 15. Pure unit tests for verdict() ---
{
  const mkRun = (over: Partial<ProofRun> = {}): ProofRun => ({
    key: "k",
    commit: c2,
    tree: "t",
    code: 0,
    ms: 1000,
    at: Date.now(),
    server: "local",
    last: "ok",
    ...over,
  })
  eq(verdict({ run: "x" }, mkRun({ code: 0 })).state, "ok", "verdict ok")
  eq(verdict({ run: "x" }, mkRun({ code: 1 })).state, "bad", "verdict wrong exit")
  eq(verdict({ run: "x", exit: 3 }, mkRun({ code: 3 })).state, "ok", "verdict exit 3 ok")
  eq(verdict({ run: "x", minutes: 7 }, mkRun({ code: null, late: true })).why, "Stopped after 7 minutes (time limit).", "verdict timeout mentions minutes")
  eq(verdict({ run: "x", before: true }, mkRun({ code: 0 }), mkRun({ code: 1 })).state, "ok", "verdict fail-before pass-now ok")
  const hangBefore = verdict({ run: "x", before: true }, mkRun({ code: 0 }), mkRun({ code: null, late: true }))
  eq(hangBefore.state, "bad", "verdict hang-before is inconclusive and rejected")
  need(/timed out|proves nothing/i.test(hangBefore.why ?? ""), `verdict hang-before reason: ${hangBefore.why}`)
  eq(verdict({ run: "x", before: true }, mkRun({ code: 0 }), mkRun({ code: null })).state, "bad", "verdict null-exit before is rejected")
  eq(verdict({ run: "x", before: true }, mkRun({ code: 0 }), mkRun({ code: null, error: 'File "t.ts" could not be checked out.' })).state, "bad", "verdict checkout-error before is rejected")
  const both = verdict({ run: "x", before: true }, mkRun({ code: 0 }), mkRun({ code: 0 }))
  eq(both.state, "bad", "verdict pass-both is bad")
  need(both.why?.includes("passes on the code from before"), `verdict pass-both reason: ${both.why}`)
}

// --- 16. Every state of provenRows(), provenCount(), and proofLine() ---
{
  const mkRun = (over: Partial<ProofRun> = {}): ProofRun => ({
    key: "k",
    commit: c2,
    tree: "t",
    code: 0,
    ms: 41_000,
    at: Date.now(),
    server: "local",
    last: "passed",
    ...over,
  })
  const baseQuest: Quest = {
    id: "q-proven",
    n: 32,
    project: project.id,
    title: "Proofs",
    goal: "Prove work",
    state: "delivered",
    round: 1,
    at: Date.now(),
  }

  // 16a. With q.asked: proven (run + before, page), picture, and every "not" case
  const pRunBefore: Proof = {
    id: "P1",
    what: { run: "bun run check", before: true },
    state: "ok",
    now: mkRun({ ms: 41_000 }),
    before: mkRun({ code: 1, ms: 2_000 }),
  }
  const pPageOk: Proof = {
    id: "P2",
    what: { page: "https://beta.ichor.dev/" },
    state: "ok",
    status: 200,
  }
  const pPicHeld: Proof = {
    id: "P3",
    what: { picture: "Mobile screenshot" },
    state: "none",
    shot: "media-shot-1",
  }
  const pBad: Proof = {
    id: "P4",
    what: { run: "bun test" },
    state: "bad",
    now: mkRun({ code: 1 }),
    why: "Exited with 1, expected 0.",
  }
  const pPicMissing: Proof = {
    id: "P5",
    what: { picture: "Missing screenshot" },
    state: "none",
  }
  const pPageUnopened: Proof = {
    id: "P6",
    what: { page: "https://beta.ichor.dev/x" },
    state: "ok",
  }
  const pRuns: Proof = {
    id: "P7",
    what: { run: "bun run slow" },
    state: "runs",
  }

  const qAsked: Quest = {
    ...baseQuest,
    proofs: [pRunBefore, pPageOk, pPicHeld, pBad, pPicMissing, pPageUnopened, pRuns],
    asked: [
      { of: 1, what: "Command passes and fails before", there: true, saw: "ran check", proofs: ["P1"] },
      { of: 2, what: "Live page answers", there: true, saw: "opened beta", proofs: ["P2"] },
      { of: 3, what: "Visual layout", there: true, saw: "took shot", proofs: ["P3"] },
      { of: 4, what: "Missing wish", there: false, saw: "not built", proofs: ["P1"] },
      { of: 5, what: "Claim without proofs", there: true, saw: "trust me" },
      { of: 6, what: "Unknown proof id", there: true, saw: "claimed P99", proofs: ["P99"] },
      { of: 7, what: "Failed proof", there: true, saw: "ran test", proofs: ["P4"] },
      { of: 8, what: "Picture not saved", there: true, saw: "described shot", proofs: ["P5"] },
      { of: 9, what: "Page never opened", there: true, saw: "looked fine", proofs: ["P6"] },
      { of: 10, what: "Still running proof", there: true, saw: "waiting", proofs: ["P7"] },
    ],
  }

  const rows = provenRows(qAsked, [])
  eq(rows.length, 10, "10 asked entries produce 10 rows")
  eq(rows[0]!.state, "proven", "asked 1 proven (run ok)")
  eq(rows[1]!.state, "proven", "asked 2 proven (page ok + status)")
  eq(rows[2]!.state, "picture", "asked 3 picture (shot held by Ichor)")
  eq(rows[3]!.state, "not", "asked 4 not (there: false even with ok proof)")
  eq(rows[3]!.said, "not built", "asked 4 keeps judge said")
  need(!!rows[3]!.why, "asked 4 has plain why")
  eq(rows[4]!.state, "not", "asked 5 not (no proofs named)")
  eq(rows[4]!.said, "trust me", "asked 5 keeps judge said")
  eq(rows[5]!.state, "not", "asked 6 not (unknown proof id)")
  eq(rows[6]!.state, "not", "asked 7 not (bad proof)")
  eq(rows[6]!.why, "Exited with 1, expected 0.", "asked 7 surfaces bad proof why")
  eq(rows[7]!.state, "not", "asked 8 not (picture without shot)")
  eq(rows[8]!.state, "not", "asked 9 not (page ok without status)")
  eq(rows[9]!.state, "not", "asked 10 not (running proof is not proven)")

  const cnt = provenCount(rows)
  eq(cnt.proven, 2, "only 2 rows are proven")
  eq(cnt.all, 10, "10 total rows")

  // proofLine exact format & example check
  const qExample: Quest = {
    ...baseQuest,
    proofs: [pRunBefore, pPageOk, pPicHeld],
    asked: [
      { of: 1, what: "w1", there: true, saw: "s1", proofs: ["P1"] },
      { of: 2, what: "w2", there: true, saw: "s2", proofs: ["P2"] },
      { of: 3, what: "w3", there: true, saw: "s3", proofs: ["P1"] },
      { of: 4, what: "w4", there: true, saw: "s4", proofs: ["P3"] },
    ],
  }
  const ownerLine = proofLine(qExample, [])
  eq(ownerLine, "Proof: `bun run check` passed in 41 s and failed on the old code. 3 of 4 proven.", "exact example proofLine")
  need(ownerLine.length <= 200 && !ownerLine.includes("\n"), "ownerLine <= 200 and single line")

  const guestLine = proofLine(qExample, [], true)
  eq(guestLine, "3 of 4 proven.", "guest proofLine shows only numbers")
  need(!guestLine.includes("bun") && !guestLine.includes("check"), "guest never sees commands or output")

  // 16b. Without q.asked: scout excluded, waits, runs, proven, picture, not (bad), not (no prove)
  const mkTask = (over: Partial<Task> & { n: number }): Task => ({
    id: `t-${over.n}`,
    quest: baseQuest.id,
    title: `Task ${over.n}`,
    brief: "b",
    role: "builder",
    after: [],
    state: "waiting",
    tries: 0,
    ...over,
  })
  const taskList: Task[] = [
    mkTask({ n: 1, role: "scout", title: "Scout task" }),
    mkTask({ n: 2, title: "Legacy task without prove", state: "done" }),
    mkTask({ n: 3, title: "Waiting task with prove", state: "waiting", prove: [{ run: "echo 3" }] }),
    mkTask({ n: 4, title: "Running proof task", state: "running", prove: [{ run: "echo 4" }], proofs: [{ id: "P1", n: 4, what: { run: "echo 4" }, state: "runs" }] }),
    mkTask({ n: 5, title: "Proven task", state: "done", prove: [{ run: "echo 5" }], proofs: [{ id: "P1", n: 5, what: { run: "echo 5" }, state: "ok", now: mkRun({ ms: 2000 }) }] }),
    mkTask({ n: 6, title: "Failed proof task", state: "done", prove: [{ run: "echo 6" }], proofs: [{ id: "P1", n: 6, what: { run: "echo 6" }, state: "bad", now: mkRun({ code: 1 }), why: "Exited with 1, expected 0." }] }),
    mkTask({ n: 7, title: "Picture only task", state: "done", prove: [{ picture: "shot" }], proofs: [{ id: "P1", n: 7, what: { picture: "shot" }, state: "none", shot: "m1" }] }),
  ]

  const taskRows = provenRows(baseQuest, taskList)
  eq(taskRows.length, 6, "scout task excluded, 6 non-scout tasks remain")
  eq(taskRows[0]!.state, "not", "task without prove is not")
  need(taskRows[0]!.why?.toLowerCase().includes("plan named no proof"), `legacy task reason: ${taskRows[0]!.why}`)
  eq(taskRows[1]!.state, "waits", "waiting task with prove -> waits")
  eq(taskRows[2]!.state, "runs", "running proof -> runs")
  eq(taskRows[3]!.state, "proven", "ok run proof -> proven")
  eq(taskRows[4]!.state, "not", "bad proof -> not")
  eq(taskRows[4]!.why, "Exited with 1, expected 0.", "bad task carries reason")
  eq(taskRows[5]!.state, "picture", "picture-only task -> picture")

  const taskCnt = provenCount(taskRows)
  eq(taskCnt.proven, 1, "1 proven task")
  eq(taskCnt.all, 6, "6 non-scout tasks")

  // 16c. Nothing proven: owner gets "Not proven: <reason>", guest gets only numbers
  const qNone = { ...baseQuest }
  const legacyOnly = [mkTask({ n: 1, title: "Old task", state: "done" })]
  const lineNoneOwner = proofLine(qNone, legacyOnly)
  need(lineNoneOwner.startsWith("Not proven: ") && lineNoneOwner.toLowerCase().includes("plan named no proof"), `not proven line: ${lineNoneOwner}`)
  eq(proofLine(qNone, legacyOnly, true), "0 of 1 proven.", "guest not proven shows only numbers")

  // Picture-only quest
  const picOnly = [mkTask({ n: 1, title: "Words task", state: "done", prove: [{ picture: "ui" }], proofs: [{ id: "P1", n: 1, what: { picture: "ui" }, state: "none", shot: "m1" }] })]
  const linePicOwner = proofLine(qNone, picOnly)
  need(linePicOwner.startsWith("Not proven: ") && linePicOwner.includes("picture"), `picture-only line: ${linePicOwner}`)
  eq(proofLine(qNone, picOnly, true), "0 of 1 proven.", "guest picture-only shows only numbers")

  // Very long command stays <= 200 chars and single line
  const longCmd = `bun test ${"very/long/path/".repeat(25)}test.ts`
  const longTask = [mkTask({
    n: 1,
    state: "done",
    prove: [{ run: longCmd }],
    proofs: [{ id: "P1", n: 1, what: { run: longCmd }, state: "ok", now: mkRun({ ms: 3000 }) }],
  })]
  const longLine = proofLine(qNone, longTask)
  need(longLine.length <= 200 && !longLine.includes("\n") && longLine.endsWith("1 of 1 proven."), `long proofLine clipped cleanly (${longLine.length}): ${longLine}`)
}

// --- 16b. What takes too long holds up nothing, but is not called proven either ---
{
  const res = await prove(project, { commit: c2, most: 1, wants: [{ run: "sleep 20" }, { run: "echo quick" }, { run: "exit 4" }] })
  need("proofs" in res, "the job came back")
  eq(res.proofs.map(p => p.state).join(), "none,ok,bad", "too long is no fault, a real failure is")
  need(/Not proven/.test(res.proofs[0]!.why ?? ""), `it says so: ${res.proofs[0]!.why}`)
  // After a restart of Ichor nobody waits for the same end once more, but who gives it longer gets a real answer.
  const slow = { run: "sleep 3; echo through" }, server = all("server").find(s => s.on)!
  await prove(project, { commit: c2, on: server, most: 1, wants: [slow] })
  const t = Date.now(), cut = await prove(project, { commit: c2, on: server, most: 1, wants: [slow] }), longer = await prove(project, { commit: c2, on: server, most: 30, wants: [slow] })
  need("proofs" in cut && cut.proofs[0]!.state === "none" && "proofs" in longer && longer.proofs[0]!.state === "ok", `${JSON.stringify([cut, longer]).slice(0, 400)} ${Date.now() - t}`)
}

// --- 16c. A long check is ended when its place is needed, and one left over from before a restart makes room ---
{
  const server = all("server").find(s => s.on)!
  const long = prove(project, { commit: c1, on: server, stay: true, wants: [{ run: "sleep 61" }] }), t = Date.now()
  let ended = false
  void long.then(() => { ended = true })
  while (!ended && Date.now() - t < 20_000) { await Bun.sleep(500); await endProof(server, project, c1) }
  const res = await long
  need("wait" in res && Date.now() - t < 30_000, `ended at once: ${JSON.stringify(res).slice(0, 900)} after ${Date.now() - t} ms`)
  const left = prove(project, { commit: c1, on: server, stay: true, wants: [{ run: "sleep 62" }] }), from = Date.now()
  await Bun.sleep(1_500)
  const next = await prove(project, { commit: c2, on: server, wants: [{ run: "echo next" }] })
  need("proofs" in next && next.proofs[0]!.state === "ok" && Date.now() - from < 40_000, `the next job has the place: ${JSON.stringify(next).slice(0, 200)}`)
  await left
}

// --- 16e. The start test before going live waits for no place, however many tests run there ---
{
  const server = all("server").find(s => s.on)!, many = Array.from({ length: 6 }, (_, i) => ({ run: `sleep 9; echo ${i}` }))
  const tests = prove(project, { commit: c2, on: server, wants: many })
  await Bun.sleep(1_500)
  const t = Date.now(), start = await prove(project, { commit: c2, light: true, wants: [{ run: "echo starts" }] })
  need("proofs" in start && start.proofs[0]!.state === "ok" && Date.now() - t < 7_000, `it waited ${Date.now() - t} ms behind the tests`)
  await tests
}

// --- 16d. What fails in the same way on the main branch is no fault of this quest ---
{
  const res = await prove(project, { commit: c2, main: c1, wants: [
    { run: "echo 'FAIL the page is slow after 1234 ms'; exit 1" },
    { run: `if [ "$(git rev-parse HEAD)" = "${c2}" ]; then echo 'FAIL the new thing'; else echo 'FAIL the old thing'; fi; exit 1` },
    { run: `[ "$(git rev-parse HEAD)" != "${c2}" ] || { echo 'FAIL only here'; exit 1; }` },
  ] })
  need("proofs" in res, "the job came back")
  eq(res.proofs.map(p => p.state).join(), "none,bad,bad", "only the same failure counts as the one of main")
  // What shows something new fails on main by nature: it is a fault here all the same.
  const own = await prove(project, { commit: c2, main: c1, news: [0], wants: [{ run: "echo 'FAIL the new button is gone'; exit 1" }] })
  need("proofs" in own && own.proofs[0]!.state === "bad", `a missing feature is a fault: ${JSON.stringify(own).slice(0, 300)}`)
  need(/no fault of this quest/.test(res.proofs[0]!.why ?? ""), `it says so: ${res.proofs[0]!.why}`)
}

// --- 17. Failing proof runs once more alone on the server before failing ---
{
  // 17a. A proof that fails only while another proof runs on the same server passes on its alone retry.
  const aloneDir = `${root}/retry-alone`
  mkdirSync(aloneDir, { recursive: true })
  const logFile = `${root}/retry-alone-counts.txt`
  const seenFile = `${root}/retry-alone-seen`
  const busyCmd = [
    `f="${aloneDir}/busy"; touch "$f"`,
    `for i in $(seq 1 200); do [ -f "${seenFile}" ] && break; sleep 0.05; done`,
    `sleep 0.35; rm -f "$f"; echo busy-done`,
  ].join("; ")
  const flakyCmd = [
    `f="${aloneDir}/flaky-$$"; touch "$f"`,
    `if [ ! -f "${seenFile}" ]; then for i in $(seq 1 200); do [ -f "${aloneDir}/busy" ] && break; sleep 0.05; done; fi`,
    `n=$(ls -1 "${aloneDir}" | wc -l | tr -d '[:space:]')`,
    `echo "$n" >> "${logFile}"`,
    `touch "${seenFile}"; rm -f "$f"`,
    `[ "$n" -eq 1 ] && echo passed-alone || { echo "too busy: $n"; exit 1; }`,
  ].join("; ")

  const both = await prove(project, { commit: c2, wants: [{ run: busyCmd }, { run: flakyCmd }] })
  need("proofs" in both, `the job returned no proofs: ${"wait" in both ? both.wait : ""}`)
  const rBusy = { proofs: [both.proofs[0]!] }, rFlaky = { proofs: [both.proofs[1]!] }
  eq(rBusy.proofs[0]!.state, "ok", "busy proof passed")
  eq(rFlaky.proofs[0]!.state, "ok", `flaky proof must pass when retried alone: ${rFlaky.proofs[0]!.why ?? ""}`)
  eq(rFlaky.proofs[0]!.now?.code, 0, "retried flaky proof exited 0")
  eq(rFlaky.proofs[0]!.now?.last, "passed-alone", "retried proof output comes from the alone run")
  const counts = readFileSync(logFile, "utf8").trim().split("\n").map(Number)
  eq(counts.length, 2, `flaky proof must run twice (concurrent fail + alone pass), ran ${counts.length}: ${JSON.stringify(counts)}`)
  need(counts[0]! >= 2, `first run must have overlapped with busy proof, saw count ${counts[0]}`)
  eq(counts[1], 1, `retry must run completely alone on the server, saw count ${counts[1]}`)

  // 17b. A genuine failure runs once more alone and still fails (exactly 2 runs total, never loops).
  const realFailLog = `${root}/real-fail-count.txt`
  const rRealFail = await prove(project, {
    commit: c2,
    wants: [{ run: `echo attempt >> "${realFailLog}"; echo real-bug >&2; exit 2` }],
  })
  need("proofs" in rRealFail, "real failure returns proofs")
  eq(rRealFail.proofs[0]!.state, "bad", "real failure stays bad")
  eq(rRealFail.proofs[0]!.now?.code, 2, "real failure preserves exit code 2")
  const failRuns = readFileSync(realFailLog, "utf8").trim().split("\n").filter(Boolean)
  eq(failRuns.length, 2, `real failure must run exactly twice (first + once alone), ran ${failRuns.length}`)

  // 17c. A before:true proof whose `now` fails only when running alongside `before` passes when `now` retries alone.
  const pairDir = `${root}/retry-before-pair`
  mkdirSync(pairDir, { recursive: true })
  const pairCmd = [
    `f="${pairDir}/p-$$"; touch "$f"; sleep 0.2`,
    `n=$(ls -1 "${pairDir}" | wc -l | tr -d '[:space:]')`,
    `sleep 0.2; rm -f "$f"`,
    `${bunExe} tests/add.test.js || exit 1`,
    `[ "$n" -eq 1 ] || { echo "contended with before: $n"; exit 1; }`,
  ].join("; ")
  const rPair = await prove(project, {
    commit: c2,
    base: c1,
    wants: [{ run: pairCmd, before: true, files: ["tests/add.test.js"] }],
  })
  need("proofs" in rPair, "before+now pair returns proofs")
  eq(rPair.proofs[0]!.state, "ok", `before+now proof must pass after now retries alone: ${rPair.proofs[0]!.why ?? ""}`)
  eq(rPair.proofs[0]!.now?.code, 0, "now exited 0 alone")
  eq(rPair.proofs[0]!.before?.code, 1, "before exited 1 on old code")

  // 17d. A before:true proof that passes on BOTH old and new code is NOT retried.
  const bothLog = `${root}/pass-both-count.txt`
  const rBoth = await prove(project, {
    commit: c2,
    base: c1,
    wants: [{ run: `echo hit >> "${bothLog}"; ${bunExe} always.js`, before: true }],
  })
  need("proofs" in rBoth, "pass-both returns proofs")
  eq(rBoth.proofs[0]!.state, "bad", "pass-both is bad")
  const bothHits = readFileSync(bothLog, "utf8").trim().split("\n").filter(Boolean)
  eq(bothHits.length, 2, `pass-both must run only once for now + once for before (no retry), got ${bothHits.length}`)
}

// A test leaves a program behind that has not even the mark any more, such as an Ichor of its own. It is ended with the run.
{
  const secs = 40_000 + Math.floor(Math.random() * 9_000), there = () => Bun.spawnSync(["pgrep", "-f", `^sleep ${secs}$`]).stdout.toString().trim()
  const r = await prove(project, { commit: c2, wants: [{ run: `(env -i PATH="$PATH" setsid sleep ${secs} >/dev/null 2>&1 </dev/null &); sleep 0.3; pgrep -f "^sleep ${secs}$" >/dev/null && echo started` }] })
  need("proofs" in r && r.proofs[0]!.state === "ok" && r.proofs[0]!.now!.last === "started", `the program did not start: ${JSON.stringify(r)}`)
  eq(there(), "", "a program that a test left behind still runs")
}

// The whole check runs once for the quest.
{
  for (const run of ["bun run check", "bun install --frozen-lockfile && bun run check", "npm test", "make check", "cargo test", "go test ./..."]) need(checksAll(run), `${run} checks everything`)
  for (const run of ["bun deploy/tests/line.ts", "bun run check --help | grep x", "bun run trial \"live lane\"", "npm test -- one.test.ts", "bun test src/a.test.ts"]) need(!checksAll(run), `${run} checks one thing`)
  const later = { id: "P2", n: 1, what: { run: "bun run check" }, state: "none" as const, why: "" }
  const plan = collectQuestProofs([{ n: 1, state: "done", proofs: [later] } as unknown as Task, { n: 2, state: "done", proofs: [later] } as unknown as Task])
  eq(plan.runWants.map(w => w.run).join(), "bun run check", "the quest runs it exactly once")
}

clearInterval(renewLoad)
console.log("All proving tests passed.")
