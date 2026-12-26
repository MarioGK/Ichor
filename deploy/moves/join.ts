/**
 * `git merge`, also when one side was split into smaller files and the other one not yet: bun join.ts COMMIT [-m "message"]
 * The side without the split, and what both sides came from, are brought into the new shape first. Then Git joins line by line as always.
 * It ends like `git merge`: 0 joined and committed, 1 clashes stand in the files (git merge --abort takes it back), 2 nothing was done.
 * With --look A B it changes nothing and says what would clash.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { settleHead } from "./heads.ts"
import { apply, doneFile, typescript, type Move } from "./move.ts"

type Said = { code: number; out: string; err: string }
export const git = (args: string[], x: { input?: string; env?: Record<string, string>; ok?: number[] } = {}): Said => {
  const r = Bun.spawnSync(["git", ...args], { stdin: x.input === undefined ? "ignore" : Buffer.from(x.input), stdout: "pipe", stderr: "pipe", env: { ...process.env, ...x.env } })
  const said = { code: r.exitCode ?? 2, out: r.stdout.toString(), err: r.stderr.toString() }
  if (!(x.ok ?? [0]).includes(said.code)) throw new Error(`git ${args[0]}: ${said.err.trim().slice(0, 400) || `exit ${said.code}`}`)
  return said
}
const line = (args: string[], x?: Parameters<typeof git>[1]) => git(args, x).out.trim()
/** Many files at once: "commit:path" → text, and nothing for those that are not there. */
function texts(names: string[]): Map<string, string> {
  const r = Bun.spawnSync(["git", "cat-file", "--batch"], { stdin: Buffer.from(names.map(n => `${n}\n`).join("")), stdout: "pipe", stderr: "ignore" }).stdout, got = new Map<string, string>()
  let at = 0
  for (const n of names) {
    const end = r.indexOf(10, at), head = r.subarray(at, end).toString(), size = / blob (\d+)$/.exec(head)?.[1]
    at = end + 1
    if (size !== undefined) { got.set(n, r.subarray(at, at + Number(size)).toString()); at += Number(size) + 1 }
  }
  return got
}
/** Puts new texts into a tree. */
function withFiles(tree: string, files: Map<string, string>, mode: (path: string) => string = () => "100644"): string {
  if (!files.size) return tree
  const dir = mkdtempSync(join(tmpdir(), "ichor-shape-")), env = { GIT_INDEX_FILE: join(dir, "index") }, list = [...files]
  try {
    list.forEach(([, text], i) => writeFileSync(join(dir, String(i)), text))
    const ids = line(["hash-object", "-w", "--no-filters", "--stdin-paths"], { input: list.map((_, i) => `${join(dir, String(i))}\n`).join("") }).split("\n")
    git(["read-tree", tree], { env })
    git(["update-index", "--add", "--index-info"], { input: list.map(([path], i) => `${mode(path)} ${ids[i]}\t${path}\n`).join(""), env })
    return line(["write-tree"], { env })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
/** Nobody sees these commits, and the same input must give the same one. */
const WHO = { GIT_AUTHOR_NAME: "Ichor", GIT_AUTHOR_EMAIL: "ichor@localhost", GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_NAME: "Ichor", GIT_COMMITTER_EMAIL: "ichor@localhost", GIT_COMMITTER_DATE: "1700000000 +0000" }
const treeOf = (ref: string) => line(["rev-parse", `${ref}^{tree}`])
function commitOf(tree: string, message: string, parents: string[] = [], at?: number): string {
  const time = at ?? (parents.length
    ? Math.max(1700000000, ...git(["show", "-s", "--format=%ct", ...parents]).out.trim().split("\n").map(Number).filter(Number.isFinite)) + 1
    : 1700000000)
  const date = `${time} +0000`
  return line(["commit-tree", tree, ...parents.flatMap(p => ["-p", p]), "-m", message], {
    env: { ...WHO, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  })
}
const emptyCommit = () => commitOf(line(["mktree"], { input: "" }), "Empty", [], 1700000000)

/** Three-way merge without `--merge-base`: deterministic unreferenced commits share the chosen base as parent. */
function merge3(base: string, ours: string, theirs: string): Said {
  const from = commitOf(treeOf(base), "Merge base", [], 1700000000)
  const left = commitOf(treeOf(ours), "Ours", [from], 1700000001)
  const right = commitOf(treeOf(theirs), "Theirs", [from], 1700000001)
  return git(["merge-tree", "--write-tree", "--no-messages", left, right], { ok: [0, 1] })
}

const doneIn = (commit: string) => git(["ls-tree", "--name-only", commit, "deploy/moves/"]).out.split("\n").map(f => /^deploy\/moves\/([\w-]+)\.done$/.exec(f)?.[1]).filter(n => n !== undefined).sort()

let keep: string | undefined
function keepAt(): string | undefined {
  const root = join(process.env.HOME ?? "", "ichor", "bin")
  if (keep || !process.env.HOME || !existsSync(root)) return keep
  const sum = new Bun.CryptoHasher("sha256")
  for (const f of readdirSync(import.meta.dir).filter(f => f.endsWith(".ts")).sort()) sum.update(`${f}\0`).update(readFileSync(join(import.meta.dir, f)))
  mkdirSync(keep = join(root, "shaped", sum.digest("hex").slice(0, 16)), { recursive: true })
  return keep
}

/** The same version in the new shape, as a commit that only this join sees. */
export async function reshape(commit: string, moves: { name: string; move: Move }[]): Promise<string> {
  // What it gave before is kept for all who join on this server: the same version is asked for again and again. Other scripts, another folder.
  const kept = keepAt(), at = kept && join(kept, `${commit}-${moves.map(m => m.name).join("+")}`)
  if (at && existsSync(at)) { const was = readFileSync(at, "utf8").trim(); if (was && !git(["cat-file", "-e", was], { ok: [0, 1, 128] }).code) return was }
  const ts = await typescript(), now = new Map<string, string>()
  for (const { name, move } of moves) {
    for (const [path, text] of apply(ts, move, p => now.get(p) ?? texts([`${commit}:${p}`]).get(`${commit}:${p}`), false)) now.set(path, text)
    now.set(doneFile(name), "")
  }
  const made = line(["commit-tree", withFiles(commit, now), "-m", "The same in the new shape"], { env: WHO })
  if (at) { writeFileSync(`${at}.${process.pid}`, made); renameSync(`${at}.${process.pid}`, at) }
  return made
}

/** What both came from. Two that joined each other more than once have several; Git makes one of them, and so do we, in the new shape already. */
async function origin(a: string, b: string, shaped: (commit: string) => Promise<string>, memo = new Map<string, string | undefined>()): Promise<string | undefined> {
  const key = `${a} ${b}`
  if (memo.has(key)) return memo.get(key)
  const bases = [...new Set(git(["merge-base", "--all", a, b], { ok: [0, 1] }).out.trim().split("\n").filter(Boolean))]
  if (!bases.length) { memo.set(key, undefined); return undefined }
  let one = await shaped(bases[0]!), seen = bases[0]!
  for (const c of bases.slice(1)) {
    const next = await shaped(c)
    const below = await origin(seen, c, shaped, memo) ?? emptyCommit()
    const tree = merge3(below, one, next).out.trim().split("\n")[0]!
    one = commitOf(tree, "What both came from", [seen, c])
    seen = one
  }
  memo.set(key, one)
  return one
}

export type Result = { clean: boolean; tree: string; /** "mode object stage\tpath" of what clashes. */ stages: string[]; files: string[] }
export async function look(ours: string, theirs: string, load: (name: string) => Promise<Move>): Promise<Result> {
  const mine = doneIn(ours), its = doneIn(theirs), names = [...new Set([...mine, ...its])].sort()
  let sides = [ours, theirs], from: string | undefined, split: string[] = []
  if (names.some(n => !mine.includes(n) || !its.includes(n))) {
    const known = new Map<string, string>()
    const shaped = async (c: string) => {
      const has = doneIn(c), open = names.filter(n => !has.includes(n))
      if (!known.has(c)) known.set(c, open.length ? await reshape(c, await Promise.all(open.map(async name => ({ name, move: await load(name) })))) : c)
      return known.get(c)!
    }
    from = await origin(ours, theirs, shaped)
    if (!from) throw new Error("These two have nothing in common.")
    sides = [await shaped(ours), await shaped(theirs)]
    // Where main puts things now, and where the old side's things went.
    for (const [c, now] of known) if (c !== now) split.push(...git(["diff", "--name-only", c, now]).out.split("\n").filter(Boolean))
  }
  const r = from
    ? merge3(from, sides[0]!, sides[1]!)
    : git(["merge-tree", "--write-tree", "--no-messages", sides[0]!, sides[1]!], { ok: [0, 1] })
  const [tree, ...rest] = r.out.trim().split("\n"), stages = rest.filter(Boolean)
  if (from) return settle(tree!, stages, [from, ...sides] as [string, string, string], split)
  return { clean: r.code === 0, tree: tree!, stages, files: [...new Set(stages.map(pathOf))] }
}
const pathOf = (stage: string) => stage.slice(stage.indexOf("\t") + 1)

/** Puts the import lines right in what was split and where they clash, and leaves every real clash for the one who joins. */
function settle(tree: string, stages: string[], versions: [string, string, string], split: string[]): Result {
  const paths = [...new Set([...split, ...stages.map(pathOf)])].filter(p => /\.tsx?$/.test(p)), at = [tree, ...versions]
  const all = texts(paths.flatMap(p => at.map(v => `${v}:${p}`))), changed = new Map<string, string>(), right = new Set<string>()
  for (const path of paths) {
    const [joined, base, ours, theirs] = at.map(v => all.get(`${v}:${path}`))
    if (joined === undefined || ours === undefined || theirs === undefined || joined === ours || joined === theirs) continue
    const now = settleHead(joined, base ?? "", ours, theirs)
    if (now === joined) continue
    changed.set(path, now)
    if (!/^<{7} /m.test(now)) right.add(path)
  }
  if (changed.size) {
    const modes = new Map(git(["ls-tree", "-r", tree, "--", ...changed.keys()]).out.split("\n").map(l => [pathOf(l), l.split(" ")[0]!]))
    tree = withFiles(tree, changed, p => modes.get(p) ?? "100644")
  }
  const left = stages.filter(s => !right.has(pathOf(s)))
  return { clean: !left.length, tree, stages: left, files: [...new Set(left.map(pathOf))] }
}

/** The moves lie beside this file: the caller takes the whole folder from main. */
export const beside = async (name: string): Promise<Move> => (await import(join(import.meta.dir, `${name}.ts`))).move

if (import.meta.main) {
  const args = process.argv.slice(2)
  try {
    if (args[0] === "--undo-range") {
      const [main, from, tip] = args.slice(1).map(ref => line(["rev-parse", `${ref}^{commit}`])) as [string, string, string]
      // Only carry a change across later splits. Never erase a split made by the quest itself.
      const had = doneIn(from), after = doneIn(tip)
      if (had.join() !== after.join()) throw new Error("The quest itself changed the file layout.")
      const moves = await Promise.all(doneIn(main).filter(name => !had.includes(name)).map(async name => ({ name, move: await beside(name) })))
      console.log(await reshape(from, moves), await reshape(tip, moves))
      process.exit(0)
    }
    if (args[0] === "--look") {
      const r = await look(line(["rev-parse", `${args[1]}^{commit}`]), line(["rev-parse", `${args[2]}^{commit}`]), beside)
      console.log([r.tree, ...r.files.map(f => `CONFLICT in ${f}`)].join("\n"))
      process.exit(r.clean ? 0 : 1)
    }
    const m = args.indexOf("-m"), what = args.find((a, i) => !a.startsWith("-") && i !== m + 1 || i === 0)!
    const theirs = line(["rev-parse", `${what}^{commit}`]), ours = line(["rev-parse", "HEAD"]), message = m >= 0 ? args[m + 1]! : `Merge ${what}`
    if (git(["merge-base", "--is-ancestor", theirs, ours], { ok: [0, 1] }).code === 0) { console.log("Already up to date."); process.exit(0) }
    // Nothing of its own: it only moves forward, as with git merge.
    if (git(["merge-base", "--is-ancestor", ours, theirs], { ok: [0, 1] }).code === 0) { git(["merge", "-q", "--ff-only", theirs]); console.log(`Forward to ${what}.`); process.exit(0) }
    if (git(["status", "--porcelain", "--untracked-files=no"]).out.trim()) throw new Error("Commit your own changes first.")
    const r = await look(ours, theirs, beside)
    git(["read-tree", "-m", "-u", "HEAD", r.tree])
    if (r.clean) {
      const made = line(["commit-tree", r.tree, "-p", ours, "-p", theirs, "-m", message])
      git(["update-ref", "-m", `merge ${what}`, "HEAD", made, ours])
      console.log(`Joined ${what}.`)
      process.exit(0)
    }
    // Leave it as `git merge` would: both sides in the files, the clash in the index, and the next commit is the join.
    git(["update-index", "--index-info"], { input: r.files.map(f => `0 ${"0".repeat(ours.length)}\t${f}\n`).join("") + r.stages.map(s => `${s}\n`).join("") })
    writeFileSync(line(["rev-parse", "--git-path", "MERGE_HEAD"]), `${theirs}\n`)
    writeFileSync(line(["rev-parse", "--git-path", "MERGE_MSG"]), `${message}\n`)
    writeFileSync(line(["rev-parse", "--git-path", "MERGE_MODE"]), "")
    console.log(r.files.map(f => `CONFLICT in ${f}`).join("\n"))
    process.exit(1)
  } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2) }
}
