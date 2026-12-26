/** Moves of code (deploy/moves): a pure move, the same each time, and an open branch in the old shape still joins line by line. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { settleHead } from "../moves/heads.ts"
import { apply, doneFile, typescript, type Move } from "../moves/move.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const eq = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
const throws = (f: () => unknown, has: string, what: string) => { try { f() } catch (e) { return need(String(e).includes(has), `${what}: ${e}`) } throw new Error(`${what}: it went through`) }
const root = join(import.meta.dir, "../.."), ts = await typescript()

// --- A pure move ---

const move: Move = { from: "src/a.ts", stay: ["run"], to: { "src/parts/words.ts": { what: "Words.", names: ["say", "Word"] }, "src/parts/sums.ts": { what: "Sums.", names: ["add", "count"] } } }
const OLD = `/** The door. */
import { join as glue } from "node:path"
import { lower, upper, type Tone } from "./tone.ts"
import * as t3 from "./t3.ts"

/** A word. */
export type Word = { text: string; tone: Tone }
/** Says it. */
export const say = (w: Word) => \`\${upper(w.text)} \${add(1, 2)}\`

let count = 0
function add(a: number, b: number) {
  count++
  return a + b
}

export function run() {
  return say({ text: glue("a", lower("B")), tone: "calm" }) + t3.name
}
`
const at = (files: Record<string, string>) => (p: string) => files[p]
const got = apply(ts, move, at({ "src/a.ts": OLD }))
eq([...got.keys()], ["src/a.ts", "src/parts/words.ts", "src/parts/sums.ts"], "the files")
eq(got.get("src/parts/sums.ts"), `/** Sums. */


export let count = 0
export function add(a: number, b: number) {
  count++
  return a + b
}
`, "a let goes along with the one that changes it")
eq(got.get("src/parts/words.ts"), `/** Words. */
import { upper, type Tone } from "../tone.ts"
import { add } from "./sums.ts"

/** A word. */
export type Word = { text: string; tone: Tone }
/** Says it. */
export const say = (w: Word) => \`\${upper(w.text)} \${add(1, 2)}\`
`, "only the imports and export are new")
eq(got.get("src/a.ts"), `/** The door. */
import { join as glue } from "node:path"
import { lower } from "./tone.ts"
import * as t3 from "./t3.ts"
import { say } from "./parts/words.ts"

export { type Word, say } from "./parts/words.ts"

export function run() {
  return say({ text: glue("a", lower("B")), tone: "calm" }) + t3.name
}
`, "the door still gives everything")
eq([...apply(ts, move, at({ "src/a.ts": OLD }))], [...got], "the same each time")
eq(apply(ts, move, at({})).size, 0, "a version without the file is left alone")
need(apply(ts, move, at({ "src/a.ts": OLD.replace("let count", "const fresh = 1\nlet count") })).get("src/parts/words.ts")!.includes("export const fresh = 1"), "a piece that nobody names goes where the one above it goes")
throws(() => apply(ts, move, at({ "src/a.ts": OLD.replace("export function run() {", "export function run() {\n  count = 5") })), "only one file can do that", "a let that two files change")
throws(() => apply(ts, move, at({ "src/a.ts": OLD.replace("let count = 0", "let count = 0\nconst first = say({ text: \"\", tone: \"calm\" })") })), "while it loads", "a circle while loading")

// --- Import lines ---

const mark = (o: string, b: string, t: string, rest: string) => `/** x */\n<<<<<<< a\n${o}\n||||||| b\n${b}\n=======\n${t}\n>>>>>>> c\n\n${rest}\n`
const B = `import { a, gone } from "./x.ts"`, O = `import { a, b, gone } from "./x.ts"`, T = `import { a, type C } from "./x.ts"\nimport { d } from "./y.ts"`
eq(settleHead(mark(O, B, T, "a(b, d as C)"), B, O, T), `/** x */\nimport { a, b, type C } from "./x.ts"\nimport { d } from "./y.ts"\n\na(b, d as C)\n`, "both sides' names stay, and what one side took out goes")
eq(settleHead(mark(O, B, T, "a(b, d as C, gone())"), B, O, T).split("\n")[1], `import { a, b, type C, gone } from "./x.ts"`, "a name that the joined text still uses is not lost")
const lost = `import { b } from "./x.ts"\n\ngo(...a(b))\n`
eq(settleHead(lost, `import { a } from "./x.ts"\n`, `import { a, b } from "./x.ts"\n`, `import { b } from "./x.ts"\n`), `import { b, a } from "./x.ts"\n\ngo(...a(b))\n`, "an import that was lost without a clash comes back")
eq(settleHead(`import { a, b } from "./x.ts"\n\nt.a(b)\n`, "", `import { a, b } from "./x.ts"\n`, `import { b } from "./x.ts"\n`), `import { b } from "./x.ts"\n\nt.a(b)\n`, "a field of the same name is no use of it")
const code = `/** x */\nimport { a } from "./x.ts"\n\n<<<<<<< a\na(1)\n=======\na(2)\n>>>>>>> c\n`
eq(settleHead(code, "", "", ""), code, "a clash in the code stays for the one who joins")

// --- Joining an open branch ---

need(!readFileSync(join(root, "deploy/moves/join.ts"), "utf8").includes("--merge-base="), "Git before 2.40, as on rented machines, does not know merge-tree --merge-base")

const dir = mkdtempSync("/tmp/ichor-moves-"), home = mkdtempSync("/tmp/ichor-moves-home-")
// Reject `git merge-tree --merge-base` even on newer Git, matching older deployed Git.
const realGit = Bun.which("git")
need(realGit, "git not found")
const gitBin = join(home, "bin")
mkdirSync(gitBin, { recursive: true })
const gitWrap = join(gitBin, "git")
writeFileSync(gitWrap, `#!/bin/sh
mt=0
for arg in "$@"; do
  [ "$arg" = "merge-tree" ] && mt=1
  if [ "$mt" = 1 ]; then
    case "$arg" in
      --merge-base|--merge-base=*)
        echo "error: unknown option 'merge-base'" >&2
        exit 129
        ;;
    esac
  fi
done
exec '${realGit.replaceAll("'", "'\\''")}' "$@"
`)
chmodSync(gitWrap, 0o755)
const env = { PATH: `${gitBin}:${process.env.PATH!}`, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const sh = (cmd: string[], ok = [0]) => { const r = Bun.spawnSync(cmd, { cwd: dir, env, stdout: "pipe", stderr: "pipe" }); need(ok.includes(r.exitCode ?? -1), `${cmd.slice(0, 4).join(" ")}: exit ${r.exitCode} ${r.stderr}${r.stdout}`); return { code: r.exitCode, out: r.stdout.toString().trim() } }
const git = (...a: string[]) => sh(["git", ...a]).out
const put = (p: string, s: string) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), s) }
const text = (p: string) => readFileSync(join(dir, p), "utf8")
const commit = (m: string) => { git("add", "-A"); git("commit", "-qm", m); return git("rev-parse", "HEAD") }
// The tool lies outside of the repository, as it does when Ichor takes it from main.
const tool = mkdtempSync(join(root, "node_modules/.moves-"))
for (const f of ["move.ts", "heads.ts", "join.ts"]) writeFileSync(join(tool, f), readFileSync(join(root, "deploy/moves", f)).toString().replace('join(import.meta.dir, "../..")', JSON.stringify(root)))
writeFileSync(join(tool, "parts.ts"), `export const move = ${JSON.stringify(move)}\n`)
const joinIt = (what: string, ok: number) => sh([process.execPath, join(tool, "join.ts"), what, "-m", `Merge ${what}`], [ok])
try {
  git("init", "-qb", "main"); put("src/a.ts", OLD); put("other.txt", "one\n"); commit("start")
  need(sh(["git", "merge-tree", "--write-tree", "--merge-base=HEAD", "HEAD", "HEAD"], [129]).code === 129, "the git wrapper rejects --merge-base")
  git("checkout", "-qb", "quest")
  put("src/a.ts", OLD.replace("return a + b", "return b + a").replace("/** Says it. */", "/** Loud. */\nexport const loud = (w: Word) => lower(w.text)\n/** Says it. */")); const quest = commit("quest")
  git("checkout", "-qb", "clash", "main"); put("src/a.ts", OLD.replace("count = 0", "count = 5")); const clash = commit("clash")
  git("checkout", "-q", "main"); put("other.txt", "two\n"); commit("main goes on")
  for (const [p, s] of apply(ts, move, p => existsSync(join(dir, p)) ? text(p) : undefined)) put(p, s)
  put(doneFile("parts"), ""); commit("split")
  put("src/parts/sums.ts", text("src/parts/sums.ts").replace("count = 0", "count = 10")); put("src/parts/words.ts", text("src/parts/words.ts").replace("upper(w.text)", "upper(w.text.trim())")); const main = commit("after the split")

  need(sh(["git", "merge-tree", "--write-tree", "main", "quest"], [0, 1]).code === 1, "plain Git cannot join them, so this test tests something")
  git("checkout", "-q", "quest")
  joinIt("main", 0)
  eq(git("rev-list", "--parents", "-n1", "HEAD").split(" ").slice(1), [quest, main], "it is a real join of both")
  need(text("src/parts/sums.ts").includes("count = 10") && text("src/parts/sums.ts").includes("return b + a"), "both changes are in the new file")
  need(text("src/parts/words.ts").includes("export const loud") && text("src/parts/words.ts").includes("w.text.trim()") && text("src/parts/words.ts").includes("import { lower, upper, type Tone }"), `what the quest added is in the new file, with its import: ${text("src/parts/words.ts")}`)
  need(!text("src/a.ts").includes("loud = ") && text("other.txt") === "two\n" && !git("status", "--porcelain"), `nothing is left over: ${git("status", "--porcelain")} ${text("src/a.ts")}`)
  joinIt("main", 0)

  git("checkout", "-q", "clash")
  joinIt("main", 1)
  eq(git("diff", "--name-only", "--diff-filter=U"), "src/parts/sums.ts", "only the real clash is left")
  need(text("src/parts/sums.ts").includes("<<<<<<< ") && text("src/parts/words.ts").includes("trim()"), "it stands in the file, and the rest is joined")
  git("merge", "--abort")
  need(git("rev-parse", "HEAD") === clash && !git("status", "--porcelain") && !existsSync(join(dir, "src/parts")), `git merge --abort takes it back: ${git("status", "--porcelain")}`)
  joinIt("main", 1)
  put("src/parts/sums.ts", text("src/parts/sums.ts").replace(/<{7}[^]*?>{7}.*\n/, "export let count = 15\n")); git("add", "-A"); git("commit", "-qm", "joined")
  eq(git("rev-list", "--parents", "-n1", "HEAD").split(" ").slice(1), [clash, main], "the next commit is the join")
  // And once both have the new shape, plain Git goes on.
  git("checkout", "-q", "main"); put("other.txt", "three\n"); commit("later"); git("checkout", "-q", "clash"); git("merge", "-q", "--no-edit", "main")
  // A branch and main that took each other in before the split have two beginnings, and those clash with each other.
  const old = git("rev-list", "--max-parents=0", "HEAD")
  git("checkout", "-qb", "left", old); put("src/a.ts", OLD.replace("count = 0", "count = 7")); const l = commit("l")
  git("checkout", "-qb", "right", old); put("src/a.ts", OLD.replace("count = 0", "count = 8")); const r = commit("r")
  const both = (a: string, b: string, s: string) => { git("checkout", "-q", "-B", "x", a); sh(["git", "merge", "-q", "--no-commit", "-s", "ours", b]); put("src/a.ts", s); return commit("x") }
  const lr = both(l, r, OLD.replace("count = 0", "count = 9")), rl = both(r, l, OLD.replace("count = 0", "count = 9").replace("return a + b", "return b + a"))
  git("checkout", "-q", "-B", "split", lr); for (const [p, s] of apply(ts, move, p => existsSync(join(dir, p)) ? text(p) : undefined)) put(p, s); put(doneFile("parts"), ""); commit("split")
  git("checkout", "-q", "-B", "open", rl); eq(git("merge-base", "--all", "open", "split").split("\n").length, 2, "two beginnings"); joinIt("split", 0)
  need(text("src/parts/sums.ts").includes("count = 9") && text("src/parts/sums.ts").includes("return b + a"), "they join too")
  // Recursive multiple bases: two merge bases whose own common ancestors are two conflicting commits.
  const deepA = both(lr, rl, OLD.replace("count = 0", "count = 9").replace("return a + b", "return b + a"))
  const deepB = both(rl, lr, OLD.replace("count = 0", "count = 9").replace("return a + b", "return b + a").replace("upper(w.text)", "upper(w.text.trim())"))
  git("checkout", "-q", "-B", "split-deep", deepA)
  for (const [p, s] of apply(ts, move, p => existsSync(join(dir, p)) ? text(p) : undefined)) put(p, s)
  put(doneFile("parts"), ""); const splitDeep = commit("split-deep")
  git("checkout", "-q", "-B", "open-deep", deepB)
  eq(git("merge-base", "--all", "open-deep", "split-deep").split("\n").length, 2, "two recursive beginnings")
  eq(git("merge-base", "--all", lr, rl).split("\n").length, 2, "and those two have two beginnings of their own")
  joinIt("split-deep", 0)
  eq(git("rev-list", "--parents", "-n1", "HEAD").split(" ").slice(1), [deepB, splitDeep], "recursive multi-base join keeps original parents")
  need(text("src/parts/sums.ts").includes("count = 9") && text("src/parts/sums.ts").includes("return b + a") && text("src/parts/words.ts").includes("trim()"), "recursive multi-base join keeps all changes")
  // More than two common ancestors, where two bases share newer ancestry that the third lacks.
  git("checkout", "-q", "-B", "mb-x", old); put("src/a.ts", OLD.replace("return a + b", "return a + b + 1")); const mbX = commit("mb-x")
  git("checkout", "-q", "-B", "mb-c1", mbX); put("src/a.ts", OLD.replace("return a + b", "return a + b + 2").replace("count = 0", "count = 11")); const mb1 = commit("mb-c1")
  git("checkout", "-q", "-B", "mb-c2", old); put("src/a.ts", OLD.replace("upper(w.text)", "upper(w.text.trim())")); const mb2 = commit("mb-c2")
  git("checkout", "-q", "-B", "mb-c3", mbX); put("src/a.ts", OLD.replace("return a + b", "return a + b + 1").replace('lower("B")', 'lower("C")')); const mb3 = commit("mb-c3")
  const merged3 = OLD.replace("return a + b", "return a + b + 2").replace("count = 0", "count = 11").replace("upper(w.text)", "upper(w.text.trim())").replace('lower("B")', 'lower("C")')
  const m12 = both(mb1, mb2, merged3.replace('lower("C")', 'lower("B")'))
  const m23 = both(mb2, mb3, OLD.replace("return a + b", "return a + b + 1").replace("upper(w.text)", "upper(w.text.trim())").replace('lower("B")', 'lower("C")'))
  const sideA = both(m12, mb3, merged3), sideB = both(m23, mb1, merged3.replace("return a + b + 2", "return b + a + 2"))
  git("checkout", "-q", "-B", "split3", sideA)
  for (const [p, s] of apply(ts, move, p => existsSync(join(dir, p)) ? text(p) : undefined)) put(p, s)
  put(doneFile("parts"), ""); const split3 = commit("split3")
  git("checkout", "-q", "-B", "open3", sideB)
  eq(git("merge-base", "--all", "open3", "split3").split("\n").length, 3, "three beginnings")
  joinIt("split3", 0)
  eq(git("rev-list", "--parents", "-n1", "HEAD").split(" ").slice(1), [sideB, split3], "three-base join keeps original parents")
  need(text("src/parts/sums.ts").includes("count = 11") && text("src/parts/sums.ts").includes("return b + a + 2") && text("src/parts/words.ts").includes("trim()") && text("src/a.ts").includes('lower("C")'), "three-base join keeps every side cleanly")
  put("own.txt", "x"); git("add", "own.txt"); joinIt("quest", 2); git("rm", "-qf", "own.txt")
  put("staged.txt", "keep-staged\n"); git("add", "staged.txt"); put("other.txt", "local-edit\n")
  const lookHead = git("rev-parse", "HEAD"), lookIndex = git("ls-files", "-s"), lookStatus = git("status", "--porcelain")
  const seen = sh([process.execPath, join(tool, "join.ts"), "--look", "main", clash], [1]).out.split("\n")
  eq(seen.slice(1), ["CONFLICT in src/parts/sums.ts"], "looking changes nothing and names the clash")
  const seenClean = sh([process.execPath, join(tool, "join.ts"), "--look", "main", quest], [0]).out.split("\n")
  eq(seenClean.length, 1, "clean look prints only the tree")
  eq(git("rev-parse", "HEAD"), lookHead, "--look leaves HEAD unchanged")
  eq(git("ls-files", "-s"), lookIndex, "--look leaves the index unchanged")
  eq(git("status", "--porcelain"), lookStatus, "--look leaves worktree status unchanged")
  eq(text("other.txt"), "local-edit\n", "--look leaves worktree edits unchanged")
  eq(text("staged.txt"), "keep-staged\n", "--look leaves staged files unchanged")
  need(!existsSync(join(dir, ".git/MERGE_HEAD")), "--look creates no MERGE_HEAD")
  git("rm", "-qf", "staged.txt"); git("checkout", "-q", "--", "other.txt")
} finally { Bun.spawnSync(["rm", "-rf", dir, home, tool]) }

// --- The moves that wait for their turn still fit today's code ---

for (const f of readdirSync(join(root, "deploy/moves")).filter(f => f.endsWith(".ts") && !["move.ts", "heads.ts", "join.ts", "run.ts", "prove.ts"].includes(f))) {
  const name = f.slice(0, -3), { move } = await import(`../moves/${f}`) as { move: Move }
  if (existsSync(join(root, doneFile(name)))) continue
  const old = readFileSync(join(root, move.from), "utf8"), out = apply(ts, move, () => old)
  // Every line of the old file is in the new ones as often as before; only `export`, imports and how far it stands to the right may differ,
  // and what a move adds to call the pieces together again. What is gone without a new home is a mistake.
  const lines = (s: string) => s.split("\n").map(l => l.trim().replace(/^export /, "").replaceAll("world.", "").replaceAll("deployDir", "import.meta.dir")).filter(l => l && !/^(import |(type )?\{ ).*from "[^"]+"$/.test(l))
  const count = new Map<string, number>()
  for (const l of lines(old)) count.set(l, (count.get(l) ?? 0) + 1)
  for (const l of [...out].filter(([p]) => !(p in (move.extra ?? {}))).flatMap(([, s]) => lines(s))) count.set(l, (count.get(l) ?? 0) - 1)
  const lost = [...count].filter(([l, n]) => n > 0 && !/import\("/.test(l) && !/^(const orders: Record<OrderName.*|\})$/.test(l))
  need(!lost.length, `${name} is no pure move, this is gone: ${JSON.stringify(lost.slice(0, 3))}`)
  const more = [...count].filter(([l, n]) => n < 0 && !/import\("/.test(l) && !/^(\/\*\* .* \*\/|const orders(_\w+)? = .*|\} satisfies Orders|\}|(get|set) \w+\(.*\},|const world = \{|const import\.meta\.dir = import\.meta\.dir)$/.test(l))
  need(!more.length, `${name} is no pure move, this is new: ${JSON.stringify(more.slice(0, 3))}`)
  const large = [...out].filter(([, s]) => s.split("\n").length > 600).map(([p]) => p)
  need(!large.length, `${name} leaves files that are still too large: ${large.join(", ")}`)
}
console.log("Moves are pure, the same each time, and open branches join.")
