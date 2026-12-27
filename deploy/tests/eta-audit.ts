import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { audit } from "../eta-audit.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-audit-"))
const cli = join(import.meta.dir, "..", "eta.ts")
const history = join(import.meta.dir, "..", "eta-history.json")
const secret = "private-sentinel"
const unsafe = join(home, secret)

function run(args: string[], legacy = false) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], {
    env: { PATH: process.env.PATH!, HOME: home, ICHOR_URL: "offline:", ...(legacy && { ICHOR_KEY: "" }) },
    stdout: "pipe", stderr: "pipe",
  })
  const out = result.stdout.toString()
  const err = result.stderr.toString()
  assert(!out.includes(secret) && !err.includes(secret), "CLI disclosed private content")
  return { out, err, code: result.exitCode }
}

function success(args: string[], legacy = false) {
  const { out, err, code } = run(args, legacy)
  assert.equal(code, 0, err)
  return out
}

function rejected(...args: string[]) {
  const { out, err, code } = run(args)
  assert(code !== null && code > 0 && err.length > 0)
  assert.equal(out, "")
}

try {
  // A key lookup would try to read a directory as a file.
  mkdirSync(join(home, ".config", "ichor-app", "key"), { recursive: true })
  const json = success(["--audit", "--json"])
  assert.equal(success(["--audit", "--json"]), json)
  const report: Awaited<ReturnType<typeof audit>> = JSON.parse(json)
  assert.deepEqual(Object.keys(report), [
    "source", "cutoff", "gaps", "coverage", "groups", "rows", "rankings", "windows", "repairs",
  ])
  assert(report.rows.length > 0 && report.groups.length > 0)
  assert.equal(new Set(report.rows.map(row => row.id)).size, report.coverage.total)
  assert.equal(report.rows.length, report.coverage.total)
  const human = success(["--audit"])
  assert(!/judge|judging/i.test(human))
  assert(human.includes(`Cutoff: ${report.cutoff}`))
  assert(human.includes(`Coverage: ${report.coverage.total} quests`))
  assert(human.includes(`Unfinished: ${report.coverage.unfinished}`))
  for (const group of report.groups) {
    const start = human.indexOf(`${group.evidence} / ${group.finish}\n`)
    assert(start >= 0)
    const block = human.slice(start).split("\n").slice(1, 9).join("\n")
    for (const [name, bound] of [["Midpoint", group.mid], ["Upper bound", group.high]] as const) {
      const pct = bound.pct == null ? "unavailable" : `${bound.pct}%`
      assert(block.includes(`${name}: ${bound.hits}/${bound.eligible} hits (${pct})`))
      assert(block.includes(`Median signed error (ms): ${bound.medianSignedMs ?? "unavailable"}`))
      assert(block.includes(`Median absolute error (ms): ${bound.medianAbsoluteMs ?? "unavailable"}`))
    }
  }
  for (const item of report.rankings.all.byElapsed) {
    assert(human.includes(`${item.elapsedMs} ms across ${item.quests} quests`))
    for (const n of item.repairs) assert(human.includes(`Q${n}`))
  }

  const explicit = JSON.parse(success(["--json", "--file", history, "--audit"]))
  assert(explicit.rows.length > 0)
  rejected("--audit", "--file")
  rejected("--file", "--audit")
  rejected("--audit", "--file", unsafe)
  rejected("--audit", "--save", unsafe)
  assert(!existsSync(unsafe))
  rejected("--audit", secret)
  rejected("--audit", "--" + secret)
  rejected("--audit", "--json", "--json")
  rejected("--audit", "--audit")
  rejected("--audit", "--file", history, "--file", history)
  const snapshot = JSON.parse(readFileSync(history, "utf8"))
  for (const content of [
    "{" + secret,
    JSON.stringify({ ...snapshot, capturedFrom: "made-up" }),
    JSON.stringify({ ...snapshot, quests: [{ ...snapshot.quests[0], title: secret }, ...snapshot.quests.slice(1)] }),
  ]) {
    writeFileSync(unsafe, content)
    rejected("--audit", "--file", unsafe, "--json")
  }

  const saved = join(home, "saved.json")
  const replay = JSON.parse(success(["--file", history, "--save", saved, "--json"], true))
  assert.equal(replay.totalQuests, snapshot.quests.length)
  assert(replay.beforeWhole && replay.afterWhole && !replay.madeUp)
  assert.equal(JSON.parse(readFileSync(saved, "utf8")).quests.length, snapshot.quests.length)
  console.log(`Offline ETA audit: ${report.coverage.total} quests, repeatable JSON, matching text, safe failures and legacy replay passed.`)
} finally {
  rmSync(home, { recursive: true, force: true })
}
