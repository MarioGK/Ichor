/**
 * Remembers which checks passed on exactly which inputs. A check may rest only when all that it can reach is the same, byte for byte,
 * as when it passed. Every doubt means that it runs. This is for quick answers while one works: it never replaces a release proof.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Graph, lastSnapshot, saveSnapshot, snapshot, type Reach } from "./affected-graph.ts"
import type { PartResult, RunPart } from "./side.ts"

/** The clock, the network and installed programs are inputs that nobody can read off a file, so a pass does not last. */
export const LASTS = 24 * 3_600_000

type Pass = { name: string; ok: boolean; digest: string; at: number; ms: number }
export type Choice = { part: RunPart; reach: Reach; digest: string; ms?: number; run: boolean; why: string }

const look = (path: string) => { try { const s = lstatSync(path); return `${s.size}:${s.mtimeMs}` } catch { return "none" } }
/** What lies outside of the repository and still decides: Bun, the tools, the browsers and the installed packages. */
export function outside(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const tools = ["node", "git", "google-chrome", "chromium", "sqlite3", "opencode", "codex", "mise", "unshare"].map(name => {
    const at = Bun.which(name, { PATH: env.PATH ?? "" })
    try { return at ? `${name}=${realpathSync(at)}:${look(realpathSync(at))}` : `${name}=none` } catch { return `${name}=broken` }
  })
  const list = (dir: string) => { try { return readdirSync(dir).sort().join(",") } catch { return "none" } }
  const browsers = env.PLAYWRIGHT_BROWSERS_PATH ?? join(env.HOME ?? homedir(), ".cache", "ms-playwright")
  let packages: string[] = []
  try { const p = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); packages = Object.keys({ ...p.dependencies, ...p.devDependencies }) } catch {}
  return [Bun.version, Bun.revision, process.platform, process.arch, env.PATH, `TZ=${env.TZ}`, ...Object.keys(env).filter(k => k.startsWith("ICHOR_") && k !== "ICHOR_OWN_TMP").sort().map(k => `${k}=${env[k]}`),
    ...tools, list(browsers), look(join(root, "node_modules")), ...packages.map(p => `${p}=${look(join(root, "node_modules", p, "package.json"))}`)].join("\n")
}

const fileOf = (root: string, name: string) => join(root, ".cache", "affected", "passes", `${name.replace(/[^\w.-]+/g, "_")}.json`)
function recall(root: string, name: string): Pass | undefined {
  try {
    const p = JSON.parse(readFileSync(fileOf(root, name), "utf8")) as Pass
    return p.name === name && typeof p.ok === "boolean" && typeof p.digest === "string" && Number.isFinite(p.at) ? p : undefined
  } catch { return undefined }
}
/** One file for each check and a rename, so that two runs side by side cannot spoil each other's. */
function remember(root: string, pass: Pass) {
  const file = fileOf(root, pass.name), temp = `${file}.${process.pid}`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(temp, JSON.stringify(pass))
  renameSync(temp, file)
}

/** What differs from a commit, also what is new and not added yet. */
function changedSince(root: string, ref: string): Set<string> {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) throw new Error(`Cannot compare with ${ref}: ${r.stderr.toString().trim()}`)
    return r.stdout.toString().split("\0").filter(Boolean)
  }
  const commit = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)[0]!.trim()
  return new Set([...git("diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", commit, "--"), ...git("ls-files", "-z", "--others", "--exclude-standard")])
}

export class Ledger {
  private constructor(readonly root: string, readonly graph: Graph, private out: string) {}
  static async open(root: string): Promise<Ledger> {
    const at = Date.now(), now = snapshot(root, lastSnapshot(root))
    saveSnapshot(root, now, at)
    return new Ledger(root, await Graph.open(root, now), outside(root))
  }

  /** Types depend on all code; any other check on what its file can reach. What starts no file of the repository depends on everything. */
  private reachOf(part: RunPart): Reach {
    if (part.name.startsWith("tsc")) return this.graph.exactly(f => /^(?:src|deploy|vendor)\//.test(f) || /^[^/]+\.(?:json|ts)$/.test(f))
    const file = part.cmd.map(c => relative(this.root, c)).find(c => this.graph.now.files.has(c))
    return file ? this.graph.reach(file) : this.graph.exactly(() => false, "it starts no file of the repository")
  }

  /** Decides for every check. `base` is a commit that the caller trusts to be good; a check that failed here is never excused by it. */
  choose(parts: readonly RunPart[], opts: { base?: string; all?: boolean; now?: number } = {}): Choice[] {
    const changed = opts.base ? changedSince(this.root, opts.base) : undefined, now = opts.now ?? Date.now()
    const gone = [...changed ?? []].filter(f => !this.graph.now.files.has(f)).map(f => [f, this.graph.askers(f)] as const)
    return parts.map(part => {
      const reach = this.reachOf(part), digest = this.graph.digest(reach, this.out), last = recall(this.root, part.name)
      const say = (run: boolean, why: string): Choice => ({ part, reach, digest, ms: last?.ms, run, why })
      if (opts.all) return say(true, "all were asked for")
      if (last && !last.ok) return say(true, "failed last time")
      if (last?.digest === digest && now >= last.at && now - last.at < LASTS) return say(false, "passed on the same inputs")
      if (changed) {
        const hit = reach.whole ? [...changed][0] : [...changed].find(f => this.graph.has(reach, f)) ?? gone.find(([, by]) => by.some(f => this.graph.has(reach, f)))?.[0]
        if (!hit) return say(false, `same inputs as ${opts.base}`)
        return say(true, reach.whole ? `every file counts: ${reach.whole}` : `${hit} differs from ${opts.base}`)
      }
      return say(true, !last ? "never passed here" : last.digest === digest ? "its pass is too old" : reach.whole ? `something changed, and every file counts: ${reach.whole}` : "its inputs changed")
    })
  }

  /** Keeps a result, when nothing that the check can reach was touched since this ledger was opened. Returns whether that was so. */
  keep(choice: Choice, result: PartResult): boolean {
    const after = snapshot(this.root, this.graph.now)
    const steady = !this.graph.touched(choice.reach, after) && outside(this.root) === this.out && (!choice.part.name.startsWith("tsc") || [...after.files.keys()].every(f => this.graph.now.files.has(f)))
    // A failure counts in any case. A pass on moving ground says nothing.
    if (!result.ok || steady) remember(this.root, { name: result.name, ok: result.ok, digest: choice.digest, at: Date.now(), ms: result.ms })
    return steady
  }
}

/** For `bun run check`: call it before the checks, and the answer with the first results. Afterwards an affected run knows them. */
export async function watchPasses(root: string, parts: readonly RunPart[]): Promise<(results: readonly PartResult[]) => void> {
  const ledger = await Ledger.open(root), choices = new Map(ledger.choose(parts, { all: true }).map(c => [c.part.name, c]))
  return results => { for (const r of results) { const c = choices.get(r.name); if (c) ledger.keep(c, r) } }
}
