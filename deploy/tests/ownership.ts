/** Proves the ownership map against real Ichor paths and against read-only temporary branches and worktrees. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  activeChanges,
  dependencyHotspots,
  ENTRY_FAMILIES,
  featureMap,
  importGraph,
  type Changes,
  type Hotspot,
} from "../ownership.ts"

const repo = join(import.meta.dir, "../..")
const tool = join(repo, "deploy/ownership.ts")
const gitEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ownership-test",
  GIT_AUTHOR_EMAIL: "ownership-test@example.invalid",
  GIT_COMMITTER_NAME: "ownership-test",
  GIT_COMMITTER_EMAIL: "ownership-test@example.invalid",
}

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv, stdout: "pipe", stderr: "pipe" })
  assert.equal(r.exitCode, 0, `git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function put(root: string, path: string, text: string) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
}

function runTool(args: string[], cwd = repo) {
  const r = Bun.spawnSync([process.execPath, tool, ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() }
}

function snapshot(root: string) {
  const out = new Map<string, string>()
  const walk = (relative: string) => {
    const full = join(root, relative)
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name
      const abs = join(root, path)
      if (entry.isDirectory()) {
        out.set(path + "/", "dir")
        walk(path)
      } else if (entry.isSymbolicLink()) out.set(path, `link:${readlinkSync(abs)}`)
      else if (entry.isFile()) {
        const stat = statSync(abs)
        const digest = createHash("sha256").update(readFileSync(abs)).digest("hex")
        out.set(path, `${stat.size}:${stat.mtimeMs}:${digest}`)
      }
    }
  }
  walk("")
  return out
}

// --- Actual Ichor entry points and hotspots ---

const actualFeatures = featureMap(repo)
assert.deepEqual(actualFeatures.map(f => f.name), ENTRY_FAMILIES.map(f => f.name))
for (const row of actualFeatures) {
  assert.ok(row.count > 0, `${row.name} has no entry files`)
  assert.deepEqual(row.missingShared, [], `${row.name} names a missing shared file`)
  assert.ok(row.examples.every(file => existsSync(join(repo, file))), `${row.name} examples must exist`)
}
assert.ok(actualFeatures.find(f => f.name === "order")!.shared.includes("src/rights.ts"))
assert.ok(actualFeatures.find(f => f.name === "setting-tab")!.shared.includes("src/web/settings/tabs.ts"))
assert.ok(actualFeatures.find(f => f.name === "engine-step")!.shared.includes("src/quests.ts"))
assert.ok(actualFeatures.find(f => f.name === "page-part")!.shared.includes("src/web/routes.ts"))

const actualHotspots = dependencyHotspots(repo)
assert.ok(actualHotspots.length > 0, "Ichor must have dependency hotspots")
assert.ok(actualHotspots.every(h => h.file.startsWith("src/")), "hotspots are files that editors own in src/")
const storeHotspot = actualHotspots.find(h => h.file === "src/store.ts")
assert.ok(storeHotspot, "src/store.ts is a known shared hotspot")
assert.ok(storeHotspot.families.length >= 3, "many entry families depend on src/store.ts")
assert.ok(actualFeatures.every(row => row.entries.length > 0))

const actualCli = runTool(["features", "--json", "--limit", "5"])
assert.equal(actualCli.code, 0, actualCli.err)
const actualJson = JSON.parse(actualCli.out) as { features: { name: string; count: number }[] }
assert.ok(actualJson.features.some(f => f.name === "order" && f.count > 0))

const actualHotspotCli = runTool(["hotspots", "--json", "--limit", "5"])
assert.equal(actualHotspotCli.code, 0, actualHotspotCli.err)
const hotspotJson = JSON.parse(actualHotspotCli.out) as { hotspots: Hotspot[]; hotspotTotal: number }
assert.equal(hotspotJson.hotspots.length, Math.min(5, hotspotJson.hotspotTotal))
assert.ok(hotspotJson.hotspots.some(h => h.file === "src/store.ts"))

assert.match(readFileSync(join(repo, "docs/design.md"), "utf8"), /deploy\/ownership\.ts/)

// --- Temporary repositories: several branches, worktrees and edge cases ---

const tmp = mkdtempSync(join(tmpdir(), "ichor-ownership-"))
try {
  const fixture = join(tmp, "repo")
  mkdirSync(fixture)
  git(fixture, "init", "-qb", "main")

  put(fixture, "src/store.ts", "export type Store = number\nexport const store = 1\n")
  put(fixture, "src/rights.ts", "export const rights = true\n")
  put(fixture, "src/quests.ts", "export const quests = true\n")
  put(fixture, "src/web/routes.ts", "export const routes = []\n")
  put(fixture, "src/web/settings/tabs.ts", "export const tabs = []\n")
  put(fixture, "src/orders/a.ts", 'import { store } from "../store.ts"\nexport const a = store\n')
  put(fixture, "src/orders/b.ts", 'import { store } from "../store.ts"\nexport const b = store\n')
  put(fixture, "src/orders/type-only.ts", 'import type { Store } from "../store.ts"\nexport const typed: Store = 1\n')
  put(fixture, "src/engine/one.ts", 'import { store } from "../store.ts"\nexport const engine = store\n')
  put(fixture, "src/web/settings/tabs/one.tsx", "export const tab = 1\n")
  put(fixture, "src/web/game/page.tsx", 'import { routes } from "../routes.ts"\nexport const page = routes.length\n')
  put(fixture, "deploy/tests/example.ts", 'import { store } from "../../src/store.ts"\nexport const check = store\n')
  put(fixture, "deploy/tests/_helper.ts", "export const helper = 1\n")
  put(fixture, "deploy/trials/example.ts", "export const trial = 1\n")
  git(fixture, "add", "-A")
  git(fixture, "commit", "-qm", "base")
  const baseSha = git(fixture, "rev-parse", "HEAD")

  git(fixture, "checkout", "-qb", "feature/left")
  put(fixture, "src/store.ts", "export type Store = number\nexport const store = 2\n// left\n")
  put(fixture, "src/orders/left.ts", "export const left = true\n")
  git(fixture, "add", "-A")
  git(fixture, "commit", "-qm", "left")
  git(fixture, "checkout", "-q", "main")

  git(fixture, "checkout", "-qb", "feature/right")
  put(fixture, "src/engine/right.ts", "export const right = true\n")
  git(fixture, "add", "-A")
  git(fixture, "commit", "-qm", "right")
  git(fixture, "checkout", "-q", "main")

  git(fixture, "branch", "feature/clean", "main")

  // A usable worktree with uncommitted, staged and untracked files, including a space in a name.
  const wt = join(tmp, "wt")
  git(fixture, "worktree", "add", "-q", "-b", "feature/wt", wt, "main")
  put(wt, "src/store.ts", "export type Store = number\nexport const store = 3\n// worktree\n")
  put(wt, "src/with space.ts", "export const spaced = true\n")
  put(wt, "src/orders/staged.ts", "export const staged = true\n")
  git(wt, "add", "src/orders/staged.ts")

  // A detached worktree changing a file already changed elsewhere.
  const detached = join(tmp, "detached")
  git(fixture, "worktree", "add", "-q", "--detach", detached, "main")
  const detachedSha = git(detached, "rev-parse", "HEAD")
  put(detached, "src/store.ts", "export type Store = number\nexport const store = 4\n// detached\n")

  // A prunable worktree whose directory is gone: skip the worktree, keep its committed branch.
  const gone = join(tmp, "gone")
  git(fixture, "worktree", "add", "-q", "-b", "feature/missing", gone, "main")
  put(gone, "src/store.ts", "export type Store = number\nexport const store = 5\n// missing\n")
  put(gone, "src/engine/missing.ts", "export const missing = true\n")
  git(gone, "add", "-A")
  git(gone, "commit", "-qm", "missing")
  rmSync(gone, { recursive: true, force: true })

  // Feature map and hotspots also work on a small fixture without touching the real checkout.
  const fixtureFeatures = featureMap(fixture)
  assert.deepEqual(fixtureFeatures.map(f => f.name), ENTRY_FAMILIES.map(f => f.name))
  const fixtureHotspots = dependencyHotspots(fixture)
  const store = fixtureHotspots.find(h => h.file === "src/store.ts")
  assert.ok(store, "the fixture store is a hotspot")
  assert.deepEqual(store.families, ["engine-step", "order", "test"])
  assert.equal(store.entries, 4, "type-only imports must not count as dependencies")
  const graph = importGraph(fixture)
  assert.ok(!graph.get("src/orders/type-only.ts")!.includes("src/store.ts"))
  assert.ok(fixtureHotspots.some(h => h.file === "src/web/routes.ts" && h.families.includes("page-part")))

  const before = snapshot(tmp)
  const changed = activeChanges(fixture, "main")
  const human = runTool(["changes", "--root", fixture, "--base", "main", "--limit", "20"])
  const json = runTool(["changes", "--root", fixture, "--base", "main", "--limit", "20", "--json"])
  const report = runTool(["report", "--root", fixture, "--base", "main", "--limit", "20"])
  const after = snapshot(tmp)
  assert.deepEqual(after, before, "the tool must be read-only for every branch and worktree")

  assert.equal(human.code, 0, human.err)
  assert.equal(json.code, 0, json.err)
  assert.equal(report.code, 0, report.err)
  assert.match(human.out, /Active changes against main/)
  assert.match(human.out, /Overlap hotspots/)
  assert.match(human.out, /branch:feature\/left/)
  assert.match(human.out, /worktree:feature\/wt/)
  assert.match(human.out, /skipped missing worktree \(feature\/missing\)/)
  assert.match(report.out, /Features: actual entry points/)
  assert.match(report.out, /Dependency hotspots/)

  const parsed = JSON.parse(json.out) as {
    base: string
    baseSha: string
    changes: {
      lines: { kind: string; name: string; branch?: string; files: string[] }[]
      overlaps: { file: string; lines: string[] }[]
      notes: string[]
      withChanges: number
      overlappingFiles: number
    }
  }
  assert.equal(parsed.base, "main")
  assert.equal(parsed.baseSha, baseSha)
  assert.deepEqual(parsed.changes, {
    lines: changed.lines,
    overlaps: changed.overlaps,
    notes: changed.notes,
    withChanges: changed.lines.length,
    overlappingFiles: changed.overlaps.length,
  })
  const names = parsed.changes.lines.map(l => l.name)
  assert.deepEqual(names, [
    "branch:feature/left",
    "branch:feature/missing",
    "branch:feature/right",
    `worktree:detached@${detachedSha.slice(0, 7)}`,
    "worktree:feature/wt",
  ])
  assert.ok(!names.includes("branch:feature/clean"), "a branch with no changes is omitted")
  assert.ok(!names.includes("branch:feature/wt"), "a checked-out branch is represented by its worktree")
  assert.ok(names.every(name => !name.includes(tmp)), "labels contain no machine-specific paths")

  const left = parsed.changes.lines.find(l => l.name === "branch:feature/left")!
  assert.deepEqual(left.files, ["src/orders/left.ts", "src/store.ts"])
  const missing = parsed.changes.lines.find(l => l.name === "branch:feature/missing")!
  assert.deepEqual(missing.files, ["src/engine/missing.ts", "src/store.ts"])
  const wtLine = parsed.changes.lines.find(l => l.name === "worktree:feature/wt")!
  assert.deepEqual(wtLine.files, ["src/orders/staged.ts", "src/store.ts", "src/with space.ts"])

  assert.deepEqual(parsed.changes.overlaps, [{
    file: "src/store.ts",
    lines: [
      "branch:feature/left",
      "branch:feature/missing",
      `worktree:detached@${detachedSha.slice(0, 7)}`,
      "worktree:feature/wt",
    ],
  }])
  assert.deepEqual(parsed.changes.notes, ["skipped missing worktree (feature/missing)"])

  // A requested base that does not exist is a clear error, not an empty map.
  const badBase = runTool(["changes", "--root", fixture, "--base", "does-not-exist"])
  assert.notEqual(badBase.code, 0)
  assert.match(badBase.err, /Unknown base ref: does-not-exist/)

  const nonGit = join(tmp, "not-git")
  mkdirSync(nonGit)
  const notRepo = runTool(["changes", "--root", nonGit])
  assert.notEqual(notRepo.code, 0)
  assert.match(notRepo.err, /Not a git worktree/)

  const badArg = runTool(["changes", "--nope"])
  assert.notEqual(badArg.code, 0)
  assert.match(badArg.err, /Unknown argument: --nope/)

  const help = runTool(["--help"])
  assert.equal(help.code, 0, help.err)
  assert.match(help.out, /Read-only ownership map/)

  // A fixture without Ichor's directories still answers the changed-file question safely.
  const empty = join(tmp, "empty-repo")
  mkdirSync(empty)
  git(empty, "init", "-qb", "main")
  put(empty, "README.md", "hello\n")
  git(empty, "add", "-A")
  git(empty, "commit", "-qm", "empty")
  const emptyChanges: Changes = activeChanges(empty, "main")
  assert.deepEqual(emptyChanges.lines, [])
  assert.deepEqual(emptyChanges.overlaps, [])
  console.log("OK ownership map: real Ichor entries and hotspots, multiple branches/worktrees, spaces, prunable worktree, read-only")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
