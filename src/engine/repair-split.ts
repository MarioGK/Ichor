/** Splits disjoint Angel findings into parallel repair tasks without splitting conflicts,
 * unknown-scope findings, command outputs or media paths, and without reusing one thread twice. */
import { cleanPath, touches } from "../leaders.ts"
import { bestOwner, type Owner } from "../together.ts"
import { ROUNDS, type Kept, type KeptTask, tasksOf } from "./kept.ts"
import { shareOut, type Fix } from "./together.ts"

type PathRef = { repo: string; path: string; bare: boolean }
type KnownFile = { repo: string; path: string; lower: string; base: string }

const COMMAND_OR_EVIDENCE = /^(?:\$ |Page: |Picture: )/
const URL_PATTERN = /\b(?:https?|wss?|file):\/\/\S+|\bmailto:\S+/gi
const HOST_PATH_PATTERN = /(?<![\w@./\\-])\/(?:home|tmp|Users|var|etc|usr|opt)\/\S+/g
const REL_PARENT_PATTERN = /(?<![\w@./\\-])\.\.\//
const PATH_TOKEN_PATTERN = /(?<![\w@./\\-])((?:\.\/)?[A-Za-z0-9_@-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]{1,8})(?=$|[^\w./-])/g
const DIR_TOKEN_PATTERN = /(?<![\w@./\\-])((?:\.\/)?[A-Za-z0-9_@-]+(?:\/[A-Za-z0-9_@.-]+)*\/)(?=$|[\s:;,)\]`'"!?])/g

const MEDIA_EXTS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "bmp", "ico",
  "mp3", "mp4", "wav", "webm", "mov", "m4a", "ogg",
  "pdf", "zip", "tar", "gz",
])

const SOURCE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "css", "scss", "sass", "less", "html", "htm", "md", "mdx", "txt",
  "json", "jsonc", "yaml", "yml", "toml", "xml", "svg",
  "py", "rs", "go", "java", "kt", "kts", "rb", "php", "sh", "bash", "zsh",
  "vue", "svelte", "swift", "dart", "cs", "csproj", "slnx",
  "c", "cc", "cpp", "h", "hpp", "sql", "ex", "exs",
  "prisma", "graphql", "gql", "proto", "blood", "zig", "nix", "tf", "hcl",
  "conf", "ini", "cfg", "lock", "patch", "diff",
])

const KNOWN_DIRS = new Set([
  "src", "app", "lib", "pkg", "cmd", "web", "api", "docs", "deploy",
  "tests", "test", "scripts", "config", "packages", "apps", "services",
  "modules", "components", "pages", "server", "client", "internal", "assets", "styles",
])

const blanks = (s: string) => " ".repeat(s.length)

function maskSpan(text: string, start: number, len: number): string {
  return text.slice(0, start) + " ".repeat(len) + text.slice(start + len)
}

function repoTag(text: string, knownRepos: Set<string>): string {
  const tag = /^\[([a-z0-9][a-z0-9._-]{0,63})\]/i.exec(text.trim())?.[1]?.toLowerCase()
  return tag && knownRepos.has(tag) ? tag : ""
}

function parseKnown(parts: Map<number, string[]>, done: KeptTask[], knownRepos: Set<string>, changed: readonly string[]): KnownFile[] {
  const seen = new Set<string>()
  const out: KnownFile[] = []
  const push = (repo: string, raw: string) => {
    const path = cleanPath(raw)
    if (!path || path === ".") return
    const key = `${repo}\0${path.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    const lower = path.toLowerCase()
    const base = lower.slice(lower.lastIndexOf("/") + 1)
    out.push({ repo, path, lower, base })
  }
  for (const t of done) {
    const repo = (t.repo ?? "").toLowerCase()
    for (const f of parts.get(t.n) ?? []) push(repo, f)
  }
  for (const entry of changed) {
    const m = /^([a-z0-9][a-z0-9._-]{0,63}):(.+)$/i.exec(entry)
    if (m && knownRepos.has(m[1]!.toLowerCase())) push(m[1]!.toLowerCase(), m[2]!)
    else push("", entry)
  }
  return out.sort((a, b) => b.lower.length - a.lower.length)
}

function extractScope(text: string, tagRepo: string, known: readonly KnownFile[], topDirs: Set<string>): PathRef[] {
  if (COMMAND_OR_EVIDENCE.test(text.trimStart())) return []
  let masked = text
    .replace(URL_PATTERN, blanks)
    .replace(HOST_PATH_PATTERN, m => blanks(m))
  if (REL_PARENT_PATTERN.test(masked)) return []

  const refs: PathRef[] = []
  const seen = new Set<string>()
  const add = (ref: PathRef) => {
    const key = `${ref.repo}\0${ref.path.toLowerCase()}\0${ref.bare ? "1" : "0"}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push(ref)
  }

  const scoped = tagRepo ? known.filter(k => k.repo === tagRepo) : known
  let lower = masked.toLowerCase()

  // 1. Exact known full paths first so nested basenames do not match inside them.
  for (const k of scoped) {
    let from = 0
    for (;;) {
      const i = lower.indexOf(k.lower, from)
      if (i < 0) break
      const prev = i > 0 ? lower[i - 1]! : ""
      const next = i + k.lower.length < lower.length ? lower[i + k.lower.length]! : ""
      if ((!prev || !/[\w./-]/.test(prev)) && (!next || !/[\w./-]/.test(next))) {
        add({ repo: k.repo || tagRepo, path: k.path, bare: false })
        masked = maskSpan(masked, i, k.lower.length)
        lower = maskSpan(lower, i, k.lower.length)
      }
      from = i + k.lower.length
    }
  }

  // 2. Known bare basenames (all matches kept when ambiguous).
  const byBase = new Map<string, KnownFile[]>()
  for (const k of scoped) {
    if (!k.base || (!k.base.includes(".") && k.base.length < 6)) continue
    const list = byBase.get(k.base)
    if (list) list.push(k)
    else byBase.set(k.base, [k])
  }
  for (const [base, matches] of byBase) {
    let from = 0
    for (;;) {
      const i = lower.indexOf(base, from)
      if (i < 0) break
      const prev = i > 0 ? lower[i - 1]! : ""
      const next = i + base.length < lower.length ? lower[i + base.length]! : ""
      if ((!prev || !/[\w./-]/.test(prev)) && (!next || !/[\w.-]/.test(next))) {
        for (const k of matches) add({ repo: k.repo || tagRepo, path: k.path, bare: false })
        masked = maskSpan(masked, i, base.length)
        lower = maskSpan(lower, i, base.length)
      }
      from = i + base.length
    }
  }

  // 3. Explicit path-like tokens with known source/config/doc extensions.
  for (const m of masked.matchAll(PATH_TOKEN_PATTERN)) {
    const raw = m[1]!
    const path = cleanPath(raw)
    if (!path || path === "." || path.includes("..")) continue
    const dot = path.lastIndexOf(".")
    if (dot < 0) continue
    const ext = path.slice(dot + 1).toLowerCase()
    if (MEDIA_EXTS.has(ext) || !SOURCE_EXTS.has(ext)) continue
    add({ repo: tagRepo, path, bare: !path.includes("/") })
  }

  // 4. Explicit directory scopes ending in "/".
  for (const m of masked.matchAll(DIR_TOKEN_PATTERN)) {
    const dir = cleanPath(m[1]!)
    if (!dir || dir === "." || dir.includes("..")) continue
    const top = dir.split("/")[0]?.toLowerCase() ?? ""
    if (!topDirs.has(top) && !KNOWN_DIRS.has(top)) continue
    add({ repo: tagRepo, path: dir, bare: false })
  }

  return refs
}

function refsConflict(a: PathRef, b: PathRef): boolean {
  if (a.repo && b.repo && a.repo !== b.repo) return false
  if (a.bare || b.bare) {
    const aBase = a.path.slice(a.path.lastIndexOf("/") + 1).toLowerCase()
    const bBase = b.path.slice(b.path.lastIndexOf("/") + 1).toLowerCase()
    if (aBase === bBase) return true
  }
  return touches(a.path.toLowerCase(), b.path.toLowerCase())
}

/** Splits disjoint file-scoped Angel findings into parallel repair entries.
 * Falls back to `shareOut` whenever any finding has unknown scope so conflicts are never split. */
export function splitAngelFixes(
  q: Kept,
  problems: readonly string[],
  parts: Map<number, string[]>,
  changed: readonly string[] = [],
): Fix[] {
  if (!problems.length) return []
  const fallback = () => shareOut(q, problems.map(text => ({ text })), parts)
  const done = (tasksOf(q) as KeptTask[]).filter(t => t.state === "done" && t.role !== "scout" && t.run && !t.merge)
  const newest = new Map<string, KeptTask>(), filesByThread = new Map<string, Set<string>>()
  const knownRepos = new Set<string>()
  for (const t of done) {
    if (t.repo) knownRepos.add(t.repo.toLowerCase())
    newest.set(t.run!.thread, t)
    const set = filesByThread.get(t.run!.thread) ?? new Set<string>()
    for (const f of parts.get(t.n) ?? []) set.add(f)
    filesByThread.set(t.run!.thread, set)
  }

  const known = parseKnown(parts, done, knownRepos, changed)
  const topDirs = new Set(known.map(k => k.lower.split("/")[0]!).filter(Boolean))
  const entries = problems.map(text => {
    const tag = repoTag(text, knownRepos)
    const refs = extractScope(text, tag, known, topDirs)
    return { text, tag, refs }
  })

  // Any unknown-scope finding could touch the same files as another finding.
  if (entries.some(e => e.refs.length === 0)) return fallback()

  // Group overlapping or transitively overlapping findings into connected components.
  const parent = entries.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]! }
    return i
  }
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      if (entries[i]!.refs.some(a => entries[j]!.refs.some(b => refsConflict(a, b)))) union(i, j)
    }
  }

  const groups = new Map<number, typeof entries>()
  for (let i = 0; i < entries.length; i++) {
    const root = find(i)
    const list = groups.get(root)
    if (list) list.push(entries[i]!)
    else groups.set(root, [entries[i]!])
  }

  const allOwners = [...newest.values()].map(t => ({
    n: t.n,
    repo: t.repo,
    files: [...filesByThread.get(t.run!.thread)!],
  }))
  const again = q.round < ROUNDS || (q.testRounds ?? 0) % 3 !== 2

  const components = [...groups.values()].map((items, index) => {
    const compProblems = items.map(e => e.text)
    const compFiles = [...new Set(items.flatMap(e => e.refs.map(r => r.path)))].slice(0, 40)
    const repos = [...new Set(items.flatMap(e => [e.tag, ...e.refs.map(r => r.repo)]).filter(Boolean))]
    const repoKey = repos.length === 1 ? repos[0] : undefined
    const scoped: Owner[] = repoKey ? allOwners.filter(o => (o.repo ?? "").toLowerCase() === repoKey) : allOwners
    const matched = scoped.length ? bestOwner(compFiles.join("\n"), scoped) : undefined
    const owner = matched ? done.find(t => t.n === matched.n) : undefined
    const repo = owner?.repo ?? (repoKey ? done.find(t => (t.repo ?? "").toLowerCase() === repoKey)?.repo ?? repoKey : undefined)
    return { index, problems: compProblems, files: compFiles, repo, owner }
  })

  // Reuse each author thread at most once, preferring the largest component for that thread.
  const assigned = new Set<number>()
  if (again) {
    const byThread = new Map<string, typeof components>()
    for (const c of components) {
      const thread = c.owner?.run?.thread
      if (!thread) continue
      const list = byThread.get(thread)
      if (list) list.push(c)
      else byThread.set(thread, [c])
    }
    for (const list of byThread.values()) {
      const winner = [...list].sort((a, b) => b.problems.length - a.problems.length || a.index - b.index)[0]!
      assigned.add(winner.index)
    }
  }

  return components.map(c => ({
    problems: c.problems,
    files: c.files,
    ...(c.repo && { repo: c.repo }),
    ...(again && assigned.has(c.index) && c.owner && { owner: c.owner }),
  }))
}
