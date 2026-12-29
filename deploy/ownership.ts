/**
 * Read-only ownership map for Ichor: where feature entry points live, which shared files they depend on,
 * and which changed files overlap across local branches and worktrees.
 *
 * It never checks out, creates, moves or prunes anything. Git runs with optional locks disabled.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, posix, resolve } from "node:path"

const REPO = join(import.meta.dir, "..")
const DEFAULT_LIMIT = 12

export type EntryFamily = {
  name: string
  directory: string
  pattern: string
  include: (file: string) => boolean
  /** Shared registration or table files an editor may also need to touch. */
  shared: readonly string[]
}

/** Real Ichor entry points, matching the places named in docs/design.md. */
export const ENTRY_FAMILIES: readonly EntryFamily[] = [
  { name: "order", directory: "src/orders", pattern: "src/orders/*.ts", include: f => f.endsWith(".ts"), shared: ["src/rights.ts"] },
  { name: "setting-tab", directory: "src/web/settings/tabs", pattern: "src/web/settings/tabs/*.tsx", include: f => f.endsWith(".tsx"), shared: ["src/web/settings/tabs.ts"] },
  { name: "engine-step", directory: "src/engine", pattern: "src/engine/*.ts", include: f => f.endsWith(".ts"), shared: ["src/quests.ts"] },
  { name: "page-part", directory: "src/web/game", pattern: "src/web/game/*.tsx", include: f => f.endsWith(".tsx"), shared: ["src/web/routes.ts"] },
  { name: "test", directory: "deploy/tests", pattern: "deploy/tests/*.ts (not _*)", include: f => f.endsWith(".ts") && !f.startsWith("_"), shared: [] },
  { name: "trial", directory: "deploy/trials", pattern: "deploy/trials/*.ts", include: f => f.endsWith(".ts"), shared: [] },
]

export type FeatureRow = {
  name: string
  directory: string
  pattern: string
  shared: string[]
  missingShared: string[]
  count: number
  entries: string[]
  examples: string[]
}

export type Hotspot = {
  file: string
  families: string[]
  entries: number
  importers: number
}

export type ChangeLine = {
  kind: "worktree" | "branch"
  name: string
  branch?: string
  files: string[]
}

export type Overlap = {
  file: string
  lines: string[]
}

export type Changes = {
  base: string
  baseSha: string
  lines: ChangeLine[]
  overlaps: Overlap[]
  notes: string[]
}

type GitResult = { ok: boolean; out: string; err: string }
const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0" })

function git(root: string, args: string[]): GitResult {
  const r = Bun.spawnSync(["git", "--no-optional-locks", "-C", root, ...args], {
    env: gitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  })
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString().trim() }
}

function filesUnder(root: string, directory: string): string[] {
  const dir = join(root, directory)
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  return (readdirSync(dir, { withFileTypes: true }) as import("node:fs").Dirent[])
    .filter(e => e.isFile())
    .map(e => e.name)
    .sort()
}

function entryFiles(root: string, family: EntryFamily): string[] {
  return filesUnder(root, family.directory)
    .filter(family.include)
    .map(f => `${family.directory}/${f}`)
}

export function featureMap(root = REPO, families = ENTRY_FAMILIES): FeatureRow[] {
  const rows: FeatureRow[] = []
  for (const family of families) {
    const entries = entryFiles(root, family)
    if (!entries.length) continue
    const missingShared = family.shared.filter(f => !existsSync(join(root, f)))
    rows.push({
      name: family.name,
      directory: `${family.directory}/`,
      pattern: family.pattern,
      shared: [...family.shared],
      missingShared,
      count: entries.length,
      entries,
      examples: entries.slice(0, 3),
    })
  }
  return rows
}

function sourceFiles(root: string): string[] {
  const out: string[] = []
  for (const directory of ["src", "deploy"]) {
    const dir = join(root, directory)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
    for (const file of readdirSync(dir, { recursive: true }) as string[]) {
      const path = `${directory}/${file.replaceAll("\\", "/")}`
      if (/\.tsx?$/.test(path)) out.push(path)
    }
  }
  return out.sort()
}

function importSpecs(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/^(?:import|export) (?!type )(?:[^"\n]*? from )?"([^"]+)"/gm)) out.push(m[1]!)
  for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!)
  return out
}

export function importGraph(root = REPO): Map<string, string[]> {
  const files = sourceFiles(root)
  const known = new Set(files)
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8")
    const targets = new Set<string>()
    for (const spec of importSpecs(text)) {
      if (!spec.startsWith(".")) continue
      const base = posix.normalize(posix.join(posix.dirname(file), spec))
      const target = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(p => known.has(p))
      if (target) targets.add(target)
    }
    graph.set(file, [...targets].sort())
  }
  return graph
}

/** Files in src/ directly imported by entry files, ranked by how many entry families depend on them. */
export function dependencyHotspots(root = REPO, families = ENTRY_FAMILIES): Hotspot[] {
  const rows = featureMap(root, families)
  if (!rows.length) return []
  const graph = importGraph(root)
  const importers = new Map<string, number>()
  for (const targets of graph.values())
    for (const target of targets)
      if (target.startsWith("src/")) importers.set(target, (importers.get(target) ?? 0) + 1)

  const byFamily = new Map<string, { families: Set<string>; entries: number }>()
  const familyByDirectory = new Map(rows.map(r => [r.directory, r.name]))
  for (const row of rows) {
    for (const entry of row.entries) {
      for (const target of graph.get(entry) ?? []) {
        if (!target.startsWith("src/")) continue
        if (target.startsWith(row.directory)) continue
        const hit = byFamily.get(target) ?? { families: new Set<string>(), entries: 0 }
        hit.families.add(familyByDirectory.get(row.directory)!)
        hit.entries++
        byFamily.set(target, hit)
      }
    }
  }
  return [...byFamily]
    .map(([file, hit]) => ({
      file,
      families: [...hit.families].sort(),
      entries: hit.entries,
      importers: importers.get(file) ?? 0,
    }))
    .sort((a, b) =>
      b.families.length - a.families.length ||
      b.entries - a.entries ||
      b.importers - a.importers ||
      a.file.localeCompare(b.file))
}

type WorktreeEntry = { path?: string; branch?: string; detached?: boolean; bare?: boolean; prunable?: string }

function parseWorktrees(text: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = []
  let cur: WorktreeEntry = {}
  const flush = () => {
    if (cur.path) out.push(cur)
    cur = {}
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) { flush(); continue }
    const space = line.indexOf(" ")
    const key = space < 0 ? line : line.slice(0, space)
    const value = space < 0 ? "" : line.slice(space + 1)
    if (key === "worktree") cur.path = value
    else if (key === "branch") cur.branch = value.replace(/^refs\/heads\//, "")
    else if (key === "detached") cur.detached = true
    else if (key === "bare") cur.bare = true
    else if (key === "prunable") cur.prunable = value || "prunable"
  }
  flush()
  return out
}

function zList(text: string): string[] {
  return text.split("\0").map(s => s.trim()).filter(Boolean)
}

function changedInWorktree(path: string, baseSha: string, head: string, notes: string[], label: string): string[] {
  const mergeBase = git(path, ["merge-base", baseSha, head])
  if (!mergeBase.ok) {
    notes.push(`skipped ${label}: no common ancestor with base`)
    return []
  }
  const diff = git(path, ["diff", "--name-only", "-z", mergeBase.out.trim(), "--"])
  if (!diff.ok) return []
  const untracked = git(path, ["ls-files", "--others", "--exclude-standard", "-z"])
  return [...new Set([...zList(diff.out), ...zList(untracked.out)])].sort()
}

/** Compare local branches and existing worktrees with base, without changing either. */
export function activeChanges(root = REPO, base = "main"): Changes {
  const inside = git(root, ["rev-parse", "--is-inside-work-tree"])
  if (!inside.ok || inside.out.trim() !== "true") throw new Error(`Not a git worktree: ${root}`)
  const resolved = git(root, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])
  if (!resolved.ok) throw new Error(`Unknown base ref: ${base}`)
  const baseSha = resolved.out.trim()
  const notes: string[] = []
  const lines: ChangeLine[] = []
  const names = new Set<string>()
  const unique = (name: string) => {
    let candidate = name
    for (let n = 2; names.has(candidate); n++) candidate = `${name}#${n}`
    names.add(candidate)
    return candidate
  }
  const checkedOut = new Set<string>()
  const worktrees = git(root, ["worktree", "list", "--porcelain"])

  for (const entry of parseWorktrees(worktrees.out)) {
    if (entry.bare) continue
    const branchLabel = entry.branch ?? (entry.detached ? "detached" : "worktree")
    if (!entry.path || entry.prunable || !existsSync(entry.path)) {
      notes.push(`skipped missing worktree (${branchLabel})`)
      continue
    }
    const valid = git(entry.path, ["rev-parse", "--is-inside-work-tree"])
    if (!valid.ok || valid.out.trim() !== "true") {
      notes.push(`skipped unreadable worktree (${branchLabel})`)
      continue
    }
    const head = git(entry.path, ["rev-parse", "HEAD"])
    if (!head.ok) {
      notes.push(`skipped worktree without a commit (${branchLabel})`)
      continue
    }
    const headSha = head.out.trim()
    if (entry.branch) checkedOut.add(entry.branch)
    const label = entry.branch ?? `detached@${headSha.slice(0, 7)}`
    const files = changedInWorktree(entry.path, baseSha, headSha, notes, `worktree:${label}`)
    if (files.length) lines.push({ kind: "worktree", name: unique(`worktree:${label}`), ...(entry.branch ? { branch: entry.branch } : {}), files })
  }

  const branches = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
  if (branches.ok) {
    for (const ref of branches.out.split("\n").map(s => s.trim()).filter(Boolean).sort()) {
      if (checkedOut.has(ref)) continue
      const diff = git(root, ["diff", "--name-only", "-z", `${baseSha}...${ref}`])
      if (!diff.ok) {
        notes.push(`skipped branch:${ref}: no common ancestor with base`)
        continue
      }
      const files = zList(diff.out)
      if (files.length) lines.push({ kind: "branch", name: unique(`branch:${ref}`), branch: ref, files })
    }
  }

  lines.sort((a, b) => a.name.localeCompare(b.name))
  const byFile = new Map<string, string[]>()
  for (const line of lines)
    for (const file of line.files) {
      const found = byFile.get(file) ?? []
      found.push(line.name)
      byFile.set(file, found)
    }
  const overlaps: Overlap[] = [...byFile]
    .filter(([, changedBy]) => changedBy.length > 1)
    .map(([file, changedBy]) => ({ file, lines: changedBy.sort() }))
    .sort((a, b) => b.lines.length - a.lines.length || a.file.localeCompare(b.file))

  return { base, baseSha, lines, overlaps, notes }
}

type Command = "report" | "features" | "hotspots" | "changes"
type Options = { command: Command; root: string; base: string; limit: number; json: boolean; help: boolean }

const HELP = `Read-only ownership map for Ichor.

Usage:
  bun deploy/ownership.ts [report|features|hotspots|changes] [options]

Options:
  --root PATH   repository or worktree to inspect (default: this checkout)
  --base REF    base for changed files (default: main)
  --limit N     maximum rows per section (default: ${DEFAULT_LIMIT})
  --json        print machine-readable JSON
  -h, --help    show this help

Git commands are read-only: worktree list, for-each-ref, merge-base, rev-parse, diff and ls-files.`

function parseArgs(argv: string[]): Options {
  const out: Options = { command: "report", root: REPO, base: "main", limit: DEFAULT_LIMIT, json: false, help: false }
  let commandSet = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const value = (name: string) => {
      const v = argv[++i]
      if (!v) throw new Error(`${name} needs a value`)
      return v
    }
    if (arg === "--json") out.json = true
    else if (arg === "--help" || arg === "-h") out.help = true
    else if (arg === "--root") out.root = resolve(value("--root"))
    else if (arg.startsWith("--root=")) out.root = resolve(arg.slice(7))
    else if (arg === "--base") out.base = value("--base")
    else if (arg.startsWith("--base=")) out.base = arg.slice(7)
    else if (arg === "--limit") out.limit = Number(value("--limit"))
    else if (arg.startsWith("--limit=")) out.limit = Number(arg.slice(8))
    else if (!arg.startsWith("-") && !commandSet) {
      if (!["report", "features", "hotspots", "changes"].includes(arg)) throw new Error(`Unknown command: ${arg}`)
      out.command = arg as Command
      commandSet = true
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!Number.isInteger(out.limit) || out.limit < 1) throw new Error("--limit must be a positive integer")
  if (!out.base) throw new Error("--base must not be empty")
  return out
}

function printFeatures(rows: FeatureRow[]) {
  console.log("Features: actual entry points for new parts")
  if (!rows.length) { console.log("  (none)"); return }
  for (const row of rows) {
    const shared = row.shared.length ? `  shared ${row.shared.join(", ")}` : ""
    console.log(`  ${row.name.padEnd(12)} ${String(row.count).padStart(4)}  ${row.pattern}${shared}`)
    if (row.missingShared.length) console.log(`    missing shared: ${row.missingShared.join(", ")}`)
  }
}

function printHotspots(rows: Hotspot[], total: number, limit: number) {
  console.log("Dependency hotspots: direct imports into src/ from entry points")
  if (!rows.length) { console.log("  (none)"); return }
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  for (const row of rows) {
    const families = row.families.length > 4
      ? `${row.families.slice(0, 4).join(", ")} +${row.families.length - 4}`
      : row.families.join(", ")
    console.log(`  ${row.file.padEnd(26)} ${count(row.families.length, "family", "families")}, ${count(row.entries, "entry", "entries")}, ${count(row.importers, "importer")}  [${families}]`)
  }
  if (total > limit) console.log(`  ... ${total - limit} more (use --limit N)`)
}

function printChanges(changes: Changes, limit: number) {
  console.log(`Active changes against ${changes.base} (${changes.baseSha.slice(0, 9)})`)
  if (!changes.lines.length) console.log("  (none)")
  for (const line of changes.lines.slice(0, limit)) {
    console.log(`  ${line.name}  ${line.files.join(", ")}`)
  }
  if (changes.lines.length > limit) console.log(`  ... ${changes.lines.length - limit} more work lines (use --limit N)`)
  console.log("Overlap hotspots: files changed by 2+ lines")
  if (!changes.overlaps.length) console.log("  (none)")
  for (const overlap of changes.overlaps.slice(0, limit)) {
    console.log(`  ${overlap.file.padEnd(26)} ${overlap.lines.join(", ")}`)
  }
  if (changes.overlaps.length > limit) console.log(`  ... ${changes.overlaps.length - limit} more overlaps (use --limit N)`)
  if (changes.notes.length) {
    console.log("Notes")
    for (const note of changes.notes) console.log(`  ${note}`)
  }
}

function main() {
  let opts: Options
  try { opts = parseArgs(process.argv.slice(2)) } catch (error) {
    console.error(`ownership: ${(error as Error).message}`)
    console.error("Try: bun deploy/ownership.ts --help")
    process.exit(2)
  }
  if (opts.help) { console.log(HELP); return }

  try {
    const features = opts.command === "report" || opts.command === "features" ? featureMap(opts.root) : undefined
    const allHotspots = opts.command === "report" || opts.command === "hotspots" ? dependencyHotspots(opts.root) : undefined
    const changes = opts.command === "report" || opts.command === "changes" ? activeChanges(opts.root, opts.base) : undefined

    if (opts.json) {
      const data: Record<string, unknown> = {}
      if (features) data.features = features.map(({ entries: _entries, ...row }) => row)
      if (allHotspots) {
        data.hotspots = allHotspots.slice(0, opts.limit)
        data.hotspotTotal = allHotspots.length
      }
      if (changes) {
        data.base = changes.base
        data.baseSha = changes.baseSha
        data.changes = {
          lines: changes.lines.slice(0, opts.limit),
          overlaps: changes.overlaps.slice(0, opts.limit),
          notes: changes.notes,
          withChanges: changes.lines.length,
          overlappingFiles: changes.overlaps.length,
        }
      }
      console.log(JSON.stringify(data, null, 2))
      return
    }

    if (opts.command === "report") console.log("Ichor ownership map (read-only)\n")
    if (features) printFeatures(features)
    if (features && allHotspots) console.log("")
    if (allHotspots) printHotspots(allHotspots.slice(0, opts.limit), allHotspots.length, opts.limit)
    if (allHotspots && changes) console.log("")
    if (changes) printChanges(changes, opts.limit)
  } catch (error) {
    console.error(`ownership: ${(error as Error).message}`)
    process.exit(2)
  }
}

if (import.meta.main) main()
