/** The repository as it is now, and everything that one check can reach in it. A check counts as passed only for exactly this. */
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join, posix } from "node:path"
import { FACTS_VERSION, factsOf, GAP, HERE, isCode, isText, type Facts } from "./affected-facts.ts"

const sha = (text: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

export type Entry = { hash: string; stamp: string }
/** Every file that Git knows or would add, by its path. */
export type Snapshot = { files: Map<string, Entry>; head: string }

function gitOut(root: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString()
}

const stampsOf = (root: string) => join(root, ".cache", "affected", "stamps.json")
/** A snapshot from the last run. A file touched just before it was read could change again within one tick of the clock, so it is read anew. */
export function lastSnapshot(root: string): Snapshot | undefined {
  try {
    const { sum, rows } = JSON.parse(readFileSync(stampsOf(root), "utf8")) as { sum: string; rows: [string, string, string][] }
    return sum === sha(JSON.stringify(rows)) ? { head: "", files: new Map(rows.map(([p, hash, stamp]) => [p, { hash, stamp }])) } : undefined
  } catch { return undefined }
}
export function saveSnapshot(root: string, now: Snapshot, readAt: number) {
  const rows = [...now.files].filter(([, e]) => Math.max(...e.stamp.split(":").slice(2, 4).map(t => Number(BigInt(t) / 1_000_000n))) < readAt - 2_000).map(([p, e]) => [p, e.hash, e.stamp])
  keep(stampsOf(root), JSON.stringify({ sum: sha(JSON.stringify(rows)), rows }))
}
function keep(file: string, text: string) {
  try {
    mkdirSync(posix.dirname(file), { recursive: true })
    writeFileSync(`${file}.${process.pid}`, text)
    renameSync(`${file}.${process.pid}`, file)
  } catch {}
}

/** `before` saves reading what has the same inode, size and times. A changed time counts as a change even with the same text. */
export function snapshot(root: string, before?: Snapshot): Snapshot {
  const files = new Map<string, Entry>()
  for (const path of new Set(gitOut(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0"))) {
    if (!path) continue
    try {
      const at = join(root, path), st = lstatSync(at, { bigint: true }), stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`
      const old = before?.files.get(path)
      if (old?.stamp === stamp) { files.set(path, old); continue }
      if (st.isDirectory()) { files.set(path, { stamp, hash: `folder:${stamp}` }); continue }
      files.set(path, { stamp, hash: st.isSymbolicLink() ? `link:${sha(readlinkSync(at))}` : sha(readFileSync(at)) + (Number(st.mode) & 0o111 ? "x" : "") })
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }
  return { files, head: gitOut(root, "rev-parse", "HEAD").trim() }
}

/** All that every check depends on: the packages, the settings, and how checks are run. */
export const ALWAYS = [".gitignore", "package.json", "bun.lock", "bun.lockb", "tsconfig.json", "bunfig.toml", ".npmrc",
  ".env", ".env.local", ".env.test", ".env.production", ".env.development", "deploy/check.ts", "deploy/tests.ts", "deploy/side.ts",
  "deploy/own-tmp.ts", "deploy/writer.ts", "deploy/browser-startup-probe.ts", "deploy/compiler.ts", "deploy/file-lock.ts", "deploy/types.ts",
  "deploy/affected.ts", "deploy/affected-ledger.ts", "deploy/affected-graph.ts", "deploy/affected-facts.ts"]
const shared = (path: string) => ALWAYS.includes(path) || /^vendor\/.*\.tgz$/.test(path)
/** Reads the last commits of the repository only to name the running version. No check looks at the names of real commits. */
const ONLY_NAMES_VERSION = new Set(["src/about.ts"])

export type Reach = {
  /** Files, and names without a file whose appearing would count: one byte for each name that the graph knows. */
  marks: Uint8Array
  /** Why every file counts, when it does. */
  whole?: string
  /** A dependency cannot be verified, even with a clean repository. */
  uncertain?: string
}

const cacheOf = (root: string) => join(root, ".cache", "affected", "facts.json")
/** Facts of earlier runs, by path and content. A file that is broken or of another version counts as empty. */
function keptFacts(cache: string): Record<string, Facts> {
  try { const old = JSON.parse(readFileSync(cache, "utf8")); if (old.version === FACTS_VERSION && old.sum === sha(JSON.stringify(old.kept))) return old.kept } catch {}
  return {}
}

export class Graph {
  private facts = new Map<string, Facts>()
  private listed: string[]
  private folders = new Map<string, string[]>()
  private links = new Map<string, { follow: Set<string>; data: Set<string> }>()
  /** Reads many new files side by side. The text is checked against the snapshot again, so facts never belong to another text. */
  static async open(root: string, now: Snapshot, cache?: string, roots?: Set<string>): Promise<Graph> {
    // A targeted run follows just its own imports, tools and data, even on a cold checkout.
    if (roots) return new Graph(root, now, cache, undefined, roots)
    const early = new Map<string, Facts>(), kept = keptFacts(cache ?? cacheOf(root))
    const fresh = [...now.files].filter(([p, e]) => (isCode(p) || isText(p)) && !e.hash.startsWith("link:") && !kept[`${p}:${e.hash}`]).map(([p]) => p)
    if (fresh.length > 60) {
      const hands = Math.min(8, Math.max(1, Math.floor(availableParallelism() / 4)))
      await Promise.all(Array.from({ length: hands }, (_, k) => new Promise<void>(done => {
        const w = new Worker(new URL("./affected-facts.ts", import.meta.url).href)
        const end = () => { w.terminate(); done() }
        w.onerror = end
        w.onmessage = ({ data }) => { if (data.done) end(); else if (data.facts) early.set(data.path, data.facts) }
        w.postMessage({ root, paths: fresh.filter((_, i) => i % hands === k) })
      })))
    }
    return new Graph(root, now, cache, early)
  }

  constructor(readonly root: string, readonly now: Snapshot, private cache = cacheOf(root), early = new Map<string, Facts>(), roots?: Set<string>) {
    this.listed = [...now.files.keys()]
    for (const path of this.listed) for (let d = posix.dirname(path); d !== "."; d = posix.dirname(d)) { const all = this.folders.get(d); if (all) all.push(path); else this.folders.set(d, [path]) }
    const kept = keptFacts(cache), next: Record<string, Facts> = {}
    let fresh = 0
    const pending = roots ? new Set(roots) : new Set(this.listed)
    for (const path of pending) {
      const hash = now.files.get(path)?.hash
      if (!hash || hash.startsWith("link:") || (!isCode(path) && !isText(path))) continue
      const key = `${path}:${hash}`
      let facts = kept[key]
      if (!facts) {
        fresh++
        try { facts = early.get(path) ?? factsOf(path, readFileSync(join(root, path), "utf8")) }
        catch (error) { facts = { imports: [], paths: [], reads: [], loose: [], whole: `${path} cannot be read as code: ${(error as Error).message?.slice(0, 80)}` } }
      }
      this.facts.set(path, next[key] = facts)
      if (roots) for (const f of this.link(path).follow) if (!shared(f)) pending.add(f)
    }
    if (fresh) {
      // Never index a changed file under the hash it had before the parser ran.
      const after = snapshot(root, now)
      if (after.head !== now.head || after.files.size !== now.files.size ||
          this.listed.some(path => after.files.get(path)?.stamp !== now.files.get(path)?.stamp))
        throw new Error("Inputs changed while selecting checks. Run again.")
      if (roots) for (const [path, { hash }] of now.files) {
        const key = `${path}:${hash}`
        if (kept[key]) next[key] = kept[key]
      }
      keep(cache, JSON.stringify({ version: FACTS_VERSION, sum: sha(JSON.stringify(next)), kept: next }))
    }
  }

  private asked = new Map<string, string[]>()
  private from = ""
  /** Files that a path with gaps or stars can mean. A folder means everything in it. */
  private match(path: string): string[] {
    const p = path.replace(/\/+$/, "")
    if (this.now.files.has(p)) return [p]
    const all = this.asked.get(p)
    if (all) all.push(this.from); else this.asked.set(p, [this.from])
    const gap = p.search(/[\0*?{[]/)
    if (gap < 0) return this.folders.get(p) ?? []
    const base = p.slice(0, p.lastIndexOf("/", gap) + 1).replace(/\/$/, ""), means = this.meaning(p)
    return (base ? this.folders.get(base) ?? [] : this.listed).filter(means)
  }
  private meaning(p: string): (file: string) => boolean {
    if (!/[\0*?{[]/.test(p)) return f => f === p || f.startsWith(`${p}/`)
    // A gap can hold folders too, and can be followed by more than is written.
    const glob = new RegExp(`^${p.replace(/\{([^{}]*)\}/g, (_, x: string) => `\u0001${x.replaceAll(",", "\u0002")}\u0003`).replace(/[.+^$()|[\]\\{}]/g, "\\$&").replace(/\*\*\/?|\*|\0|\?/g, m => m === "?" ? "." : ".*").replaceAll("\u0001", "(?:").replaceAll("\u0002", "|").replaceAll("\u0003", ")")}(?:/.*)?$`)
    return f => glob.test(f)
  }
  /** Files that are gone are in no list any more. These would have listed or matched them. */
  askers(gone: string): string[] {
    this.number()
    return [...new Set([...this.asked].filter(([p]) => this.meaning(p)(gone)).flatMap(([, by]) => by))]
  }

  private link(path: string) {
    const before = this.links.get(path)
    if (before) return before
    this.from = path
    const facts = this.facts.get(path), follow = new Set<string>(), data = new Set<string>(), dir = posix.dirname(path)
    // A whole folder or a pattern is a list of texts. What is loaded from a list has a GAP for its name, and that is followed.
    const listing = (p: string) => !p.includes(GAP) && !this.now.files.has(p.replace(/\/+$/, ""))
    const add = (to: Set<string>, p: string) => { const found = this.match(p); for (const f of found) to.add(f); if (!found.length && !/[\0*?{[]/.test(p) && p.length < 300) data.add(p) }
    const inside = (p: string) => p !== ".." && !p.startsWith("../") && p !== "." && p !== ""
    if (facts) {
      for (const spec of facts.imports) {
        if (!/^\.{0,2}\//.test(spec)) continue
        const at = posix.join(dir, spec.replace(/[?#].*$/, ""))
        if (!inside(at)) continue
        const found = ["", ".ts", ".tsx", ".js", ".jsx", ".json", ".mjs", "/index.ts", "/index.tsx", "/index.js"].map(e => at + e)
        // Another file with the same name can win later, so all names count.
        for (const f of /\.[a-z]+$/.test(at) ? found.slice(0, 1) : found) if (this.now.files.has(f)) follow.add(f); else data.add(f)
      }
      const below = (p: string) => p.slice(HERE.length + 1)
      for (const p of facts.paths) if (p.startsWith(`${HERE}/`) && below(p) !== GAP) add(listing(below(p)) ? data : follow, below(p))
      for (const p of facts.reads) if (p.startsWith(`${HERE}/`) && below(p) !== GAP) add(data, below(p))
      for (const raw of facts.loose) {
        const p = raw.replace(/^[\0]*\/+/, "")
        if (!p || p.startsWith(GAP)) continue
        // The app can run in any folder and speaks of the files of projects, so it finds its own only through `import.meta`.
        // Only a path on a constant of another file has a GAP in front and counts. Any other is only words.
        if (path.startsWith("src/") && isCode(path) && !raw.startsWith(GAP)) continue
        for (const at of new Set([posix.normalize(p), posix.join(dir, p)])) {
          // A pattern without a folder in front would mean everything; whoever lists with it names the folder.
          if (!inside(at) || /^[*\0]/.test(at)) continue
          const found = this.match(at)
          for (const f of found) (listing(at) ? data : follow).add(f)
          if (!found.length && !/[\0*?{[]/.test(at)) data.add(at)
        }
      }
    }
    const out = { follow, data }
    this.links.set(path, out)
    return out
  }

  // All names in order, so that the same inputs always give the same number, and all links between them.
  private names: string[] = []
  private ids = new Map<string, number>()
  private follow: Int32Array[] = []
  private data: Int32Array[] = []
  private known: (Facts | undefined)[] = []
  private common: number[] = []
  private symlinks: number[] = []
  private number() {
    if (this.names.length) return
    const all = new Set([...this.listed, ...ALWAYS]), links = [...this.facts.keys()].map(f => [f, this.link(f)] as const)
    for (const [, l] of links) { for (const f of l.follow) all.add(f); for (const f of l.data) all.add(f) }
    this.names = [...all].sort()
    this.names.forEach((n, i) => {
      this.ids.set(n, i)
      if (shared(n)) this.common.push(i)
      if (this.now.files.get(n)?.hash.startsWith("link:")) this.symlinks.push(i)
    })
    this.known = this.names.map(n => ONLY_NAMES_VERSION.has(n) ? undefined : this.facts.get(n))
    for (const [f, l] of links) { const id = this.ids.get(f)!; this.follow[id] = Int32Array.from(l.follow, x => this.ids.get(x)!); this.data[id] = Int32Array.from(l.data, x => this.ids.get(x)!) }
  }

  /** The names in a reach. */
  filesOf(reach: Reach): string[] { return this.names.filter((_, i) => reach.marks[i]) }
  has(reach: Reach, file: string): boolean { return !!reach.marks[this.ids.get(file) ?? -1] }
  /** Exactly these files, and what every check depends on. */
  exactly(wanted: (file: string) => boolean, whole?: string): Reach {
    this.number()
    const marks = Uint8Array.from(this.names, n => shared(n) || (this.now.files.has(n) && wanted(n)) ? 1 : 0)
    return { marks, whole, uncertain: whole ?? this.linkReason(marks) }
  }

  private linkReason(marks: Uint8Array) {
    const link = this.symlinks.find(id => marks[id])
    if (link !== undefined) return `symbolic link: ${this.names[link]}`
  }

  /** Everything that a check starting with `entry` can load, run or read. */
  reach(entry: string): Reach {
    this.number()
    const start = this.ids.get(entry)
    if (!this.facts.has(entry) && (isCode(entry) || isText(entry))) return this.exactly(() => false, `${entry} was not indexed`)
    if (start === undefined || !this.now.files.has(entry)) return this.exactly(() => false, `${entry} is not a file that Git would add`)
    const marks = new Uint8Array(this.names.length), walked = new Uint8Array(this.names.length), queue = [start]
    let whole: string | undefined, uncertain: string | undefined, gives: string | undefined, lists: string | undefined
    // How checks are run is an input as text. What it can run in general belongs to no single check.
    for (const id of this.common) { marks[id] = 1; if (id !== start) walked[id] = 1 }
    walked[start] = 1
    while (queue.length) {
      const id = queue.pop()!, facts = this.known[id]
      marks[id] = 1
      if (facts) {
        whole ??= facts.whole
        uncertain ??= facts.uncertain ?? (facts.whole?.includes("cannot be read") ? facts.whole : undefined)
        const path = this.names[id]!
        if (path.startsWith("deploy/")) { if (facts.givesRoot) gives ??= path; lists ??= facts.listsGiven }
      }
      const data = this.data[id], follow = this.follow[id]
      if (data) for (let i = 0; i < data.length; i++) marks[data[i]!] = 1
      if (follow) for (let i = 0; i < follow.length; i++) { const f = follow[i]!; if (!walked[f]) { walked[f] = 1; queue.push(f) } }
    }
    if (gives && lists) whole ??= `${gives} hands the repository on and ${lists} lists what it is given`
    return { marks, whole, uncertain: uncertain ?? this.linkReason(marks) }
  }

  private ignored?: Map<string, string>
  /** Whether anything in this reach was touched since the first snapshot, also when its text is the same again. */
  touched(reach: Reach, after: Snapshot): boolean {
    if (after.head !== this.now.head && reach.whole) return true
    const other = (n: string) => after.files.get(n)?.stamp !== this.now.files.get(n)?.stamp
    if (reach.whole && (after.files.size !== this.now.files.size || this.listed.some(other))) return true
    const names = this.filesOf(reach)
    if (names.some(other)) return true
    for (const n of names) { const was = this.ignored?.get(n); if (was && this.absent(n, new Map()) !== was) return true }
    return false
  }

  private sums = new WeakMap<Snapshot, Partial<Record<keyof Entry, { each: Uint8Array; whole: string }>>>()
  /** The exact inputs of a check as one number. `field` decides what counts: the text, or also when it was touched. */
  digest(reach: Reach, outside: string, field: keyof Entry = "hash", now = this.now): string {
    this.number()
    const kept = this.sums.get(now) ?? {}
    this.sums.set(now, kept)
    let sums = kept[field]
    if (!sums) {
      const each = new Uint8Array(this.names.length * 16), there = new Map<string, boolean>()
      if (now === this.now) this.ignored = new Map()
      this.names.forEach((n, i) => {
        let mark = now.files.get(n)?.[field]
        if (mark === undefined) { mark = this.absent(n, there); if (now === this.now && (shared(n) || !["none", "outside"].includes(mark))) this.ignored!.set(n, mark) }
        each.set(new Bun.CryptoHasher("md5").update(`${n}\0${mark}`).digest(), i * 16)
      })
      sums = kept[field] = { each, whole: sha([...now.files].map(([n, e]) => `${n}\0${e[field]}`).sort().join("\n") + now.head) }
    }
    const h = new Bun.CryptoHasher("sha256").update(`${FACTS_VERSION}\n${outside}\n${reach.whole ? sums.whole : ""}\n`)
    const from = new BigUint64Array(sums.each.buffer), picked = new BigUint64Array(from.length)
    let n = 0
    for (let i = 0; i < reach.marks.length; i++) if (reach.marks[i]) { picked[n++] = from[i * 2]!; picked[n++] = from[i * 2 + 1]! }
    return h.update(picked.subarray(0, n)).digest("hex")
  }

  /** Files that Git ignores can still be read. */
  private absent(path: string, there: Map<string, boolean>): string {
    // Most names have no folder either, and one look at a folder answers for all in it.
    const folder = (d: string): boolean => {
      if (d === ".") return true
      let is = there.get(d)
      if (is === undefined) there.set(d, is = folder(posix.dirname(d)) && !!lstatSync(join(this.root, d), { throwIfNoEntry: false }))
      return is
    }
    if (/^(?:node_modules|\.cache|\.dist|\.git)(?:\/|$)/.test(path)) return "outside"
    try {
      if (!folder(posix.dirname(path))) return "none"
      const at = join(this.root, path), st = lstatSync(at)
      return st.isDirectory() ? `folder:${readdirSync(at).sort().join("/")}` : `ignored:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    } catch { return "none" }
  }
}
