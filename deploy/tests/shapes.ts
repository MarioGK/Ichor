/** The hook for split files (src/shapes.ts), through Ichor's real Git step: nothing at all while it is off, and old quests join when it is on. */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const root = join(import.meta.dir, "../..")
// A login shell takes the home of the process, so it needs one of its own from the start.
if (!process.env.SHAPES_ROOT) {
  const dir = mkdtempSync("/tmp/ichor-shapes-"), home = join(dir, "home")
  mkdirSync(join(home, "ichor/bin/typescript"), { recursive: true })
  symlinkSync(join(root, "node_modules"), join(home, "ichor/bin/typescript/node_modules"))
  writeFileSync(join(home, ".bash_profile"), `[ -e "$HOME/no-bun" ] && bun() { echo "bun is not here" >&2; return 1; }\nexport PATH="${dirname(process.execPath)}:$PATH"\n`)
  const env = { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1", SHAPES_ROOT: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
  const p = Bun.spawnSync([process.execPath, import.meta.path], { env, stdout: "inherit", stderr: "inherit" })
  rmSync(dir, { recursive: true, force: true })
  process.exit(p.exitCode ?? 1)
}

const { git } = await import("../../src/git.ts"), { shapes, tellShape } = await import("../../src/shapes.ts"), store = await import("../../src/store.ts")
const { JOIN_ALL, readJoin } = await import("../../src/together.ts")
const { apply, typescript, doneFile } = await import("../moves/move.ts")
type Project = import("../../src/types.ts").Project

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const eq = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}:\nexpected ${JSON.stringify(b)}\ngot      ${JSON.stringify(a)}`)
const dir = process.env.SHAPES_ROOT, w = join(dir, "work"), url = join(dir, "own.git"), home = process.env.HOME!
const sh = (...a: string[]) => { const r = Bun.spawnSync(["git", ...a], { cwd: w, stdout: "pipe", stderr: "pipe" }); need(!r.exitCode, `git ${a.join(" ")}: ${r.stderr}`); return r.stdout.toString().trim() }
const put = (p: string, s: string) => { mkdirSync(dirname(join(w, p)), { recursive: true }); writeFileSync(join(w, p), s) }
const commit = (branch: string, m: string) => { sh("add", "-A"); sh("commit", "-qm", m); sh("push", "-qf", "origin", `HEAD:${branch}`); return sh("rev-parse", "HEAD") }

const OLD = `import { a, b } from "./x.ts"\n\nexport function plan() {\n  return a(1)\n}\n\nexport function land() {\n  return b(2)\n}\n\nexport function run() {\n  return [plan(), land()]\n}\n`
const move = { from: "src/quests.ts", stay: ["run"], to: { "src/engine/plan.ts": { what: "Plans.", names: ["plan"] }, "src/engine/land.ts": { what: "Lands.", names: ["land"] } } }
mkdirSync(w); sh("init", "-qb", "main"); Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", url]); sh("remote", "add", "origin", url)
put("src/quests.ts", OLD); put("note.txt", "1\n")
for (const f of ["move.ts", "heads.ts", "join.ts"]) cpSync(join(root, "deploy/moves", f), (mkdirSync(join(w, "deploy/moves"), { recursive: true }), join(w, "deploy/moves", f)))
put("deploy/moves/engine.ts", `export const move = ${JSON.stringify(move)}\n`)
commit("main", "start")
sh("branch", "ichor-old")
const branch = (name: string, change: () => void) => { sh("checkout", "-q", "-B", name, "main"); change(); const c = commit(`ichor/${name}`, name); sh("checkout", "-q", "main"); return c }
const q1 = branch("q1", () => put("src/quests.ts", OLD.replace("a(1)", "a(b(1))")))
const q2 = branch("q2", () => put("src/quests.ts", OLD.replace("b(2)", "b(20)")))
branch("q4", () => put("src/quests.ts", OLD.replace("b(2)", "b(4)")))
const q3 = branch("q3", () => put("note.txt", "3\n"))

const at = store.save("server", { id: "here", ssh: null, on: true, slots: 2 } as any)
store.show("server", { ...at, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } } as any)
const make = (id: string) => store.save("project", { id, name: id, url, branch: "main", rule: "any", servers: [], push: "alone", models: {} } as any) as Project

// --- Off: byte for byte what Git says without the hook ---

const STEPS: [string, string, Record<string, string>?][] = [
  ["a join", `git checkout -q -B x "origin/ichor/q1"; git merge --no-edit -m "Merge" "origin/ichor/q3" 2>&1; echo "$?"; git log -1 --format='%s %T %P' | cut -c1-80; git ls-files -s`],
  ["a clash", `git checkout -q -B x "origin/ichor/q4"; echo "@own"; git merge -q --no-edit "origin/ichor/q2" 2>&1 || echo "no $?"; git diff --name-only --diff-filter=U; git merge --abort; git status --porcelain`],
  ["a look", `git merge-tree --write-tree "origin/ichor/q4" "origin/ichor/q2" || echo "$?"; set +o | sort | md5sum; echo "$-"; git status --porcelain | head -3; git log -1 --format=%s "origin/$MAIN" | cat`],
  ["a train", JOIN_ALL, { LIST: `1 ${q1}\n3 ${q3}`, LEAD: "1" }],
  ["an error", `git no-such-thing`],
]
const steps = async (p: Project) => { const out = []; for (const [what, script, env] of STEPS) { const r = await git(p, script, { GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000", ...env }); out.push([what, r.ok, r.ready, r.out, r.err.replace(/line \d+/g, "line")]) } return out }
process.env.ICHOR_REPO = "https://github.com/somebody/else"
const foreign = make("foreign"); eq(shapes(foreign), "", "another repository never gets the hook")
const without = await steps(foreign)
process.env.ICHOR_REPO = url
const own = make("own"); need(shapes(own).length > 100, "Ichor's own repository has it")
const off = await steps(own)
for (const [i, s] of without.entries()) eq(off[i], s, `Off, ${s[0]} is what it was`)
need(String(without[2]![3]).includes("start") && String(without[1]![3]).includes("no 1"), `the steps really did something: ${JSON.stringify(without)}`)
need(!existsSync(join(home, "ichor/bin/moves")), "off, nothing is written on the server")
const asks = "First: git fetch origin && git merge origin/ichor/q1. Then go on."
eq([tellShape(asks), tellShape(asks, own)], [asks, asks], "off, agents hear nothing new")

// --- On ---

const ts = await typescript(), files = apply(ts, move, p => existsSync(join(w, p)) ? readFileSync(join(w, p), "utf8") : undefined)
for (const [p, s] of files) put(p, s)
put(doneFile("engine"), ""); commit("main", "split")
put("src/engine/land.ts", readFileSync(join(w, "src/engine/land.ts"), "utf8").replace("b(2)", "b(2, 3)")); const main = commit("main", "after the split")

writeFileSync(join(home, "no-bun"), "")
const none = await git(own, `git checkout -q -B early "origin/ichor/q1"; if git merge -q --no-edit "origin/$MAIN" >/dev/null 2>&1; then echo @clean; else echo @conflict; fi`)
need(!none.ok && none.ready && !/@clean|@conflict/.test(none.out) && none.err.includes("bun is not here"), `a script that cannot run is no clash: ${JSON.stringify(none)}`)
rmSync(join(home, "no-bun"))
const one = await git(own, `git checkout -q -B early "origin/$B"
if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then echo @clean; else echo "@conflict $?"; fi
git log -1 --format='%s|%P'; cat src/engine/plan.ts; git status --porcelain`, { B: "ichor/q1" })
need(one.ok && /^@clean$/m.test(one.out) && one.out.includes(`Merge main into ichor/q1|${q1} ${main}`) && one.out.includes("a(b(1))") && one.out.includes(`import { a, b } from "../x.ts"`), `an old quest joins with main: ${JSON.stringify(one)}`)
need(!one.out.includes("@split"), "steps do not see the word about the split")
const two = await git(own, `git checkout -q -B early "origin/$B"; git merge -q --no-edit "origin/$MAIN" >/dev/null 2>&1 || echo "@conflict $?"; git diff --name-only --diff-filter=U; git merge --abort; git rev-parse HEAD; git status --porcelain`, { B: "ichor/q2" })
eq(two.out, `@ready\n@conflict 1\nsrc/engine/land.ts\n${q2}`, "a real clash is named by its new file, and taken back the branch is as it was")
const LOOKS = `for q in q1 q2 q3; do rc=0; git merge-tree --write-tree "origin/$MAIN" "origin/ichor/$q" >/dev/null || rc=$?; echo "$q $rc"; done`
eq((await git(own, LOOKS)).out, "@ready\nq1 0\nq2 1\nq3 0", "looking says who would clash")
const t = Bun.nanoseconds(); eq((await git(own, LOOKS)).out, "@ready\nq1 0\nq2 1\nq3 0", "and says the same again"); const again = (Bun.nanoseconds() - t) / 1e6
const count = (d: string) => (readdirSync(join(home, "ichor/bin", d), { recursive: true }) as string[]).filter(f => /[0-9a-f]{40}-/.test(f.split("/").at(-1)!)).length
need(count("moves/seen") === 3 && count("shaped") >= 4, "what was looked at and reshaped is kept")
const train = readJoin((await git(own, JOIN_ALL, { LIST: `1 ${q1}\n2 ${q2}\n3 ${q3}`, LEAD: "1" })).out)!
eq([train.in, train.later, [...train.clash]], [[1, 3], [], [[2, ["src/engine/land.ts"]]]], "a train takes the old quests along and leaves only the clash behind")
for (const [b, c] of [["q1", q1], ["q2", q2], ["q3", q3]] as const) eq(sh("ls-remote", "origin", `refs/heads/ichor/${b}`).split("\t")[0], c, `the branch of ${b} is untouched`)
need(tellShape(asks, own).startsWith(asks) && tellShape(asks, own).includes("deploy/moves/join.ts"), "on, an agent that joins by hand hears how")
eq([tellShape("Fix the button.", own), tellShape(asks, foreign)], ["Fix the button.", asks], "others hear nothing")
// What an agent is told works as it stands, in a copy of its own.
sh("fetch", "-q"); sh("checkout", "-q", "-B", "agent", "origin/ichor/q1")
const told = /for origin\/main or the branch of the quest: (.+)$/m.exec(tellShape(asks, own))![1]!.replace("origin/BRANCH", "origin/main")
const did = Bun.spawnSync(["bash", "-lc", told], { cwd: w, stdout: "pipe", stderr: "pipe" })
need(did.exitCode === 0 && sh("log", "-1", "--format=%P") === `${q1} ${main}`, `the command for agents: ${did.stderr}`)
// The other way round: a branch brings a split, and main is still old and went on.
sh("fetch", "-q"); sh("checkout", "-q", "-B", "q5", "ichor-old"); for (const [p, s] of files) put(p, s); put(doneFile("engine"), ""); const q5 = commit("ichor/q5", "a quest that splits")
sh("checkout", "-q", "-B", "old", "ichor-old"); put("src/quests.ts", OLD.replace("b(2)", "b(2, 9)")); commit("old", "main goes on, still old")
const back = await git({ ...own, branch: "old" } as Project, `git checkout -q -B early "origin/ichor/q5"; git merge -q --no-edit "origin/$MAIN" >/dev/null 2>&1 || echo "@conflict $?"; git log -1 --format=%P; cat src/engine/land.ts; ls src; git merge-tree --write-tree "origin/$MAIN" "origin/ichor/q5" >/dev/null; echo "look $?"`)
need(back.ok && back.out.includes(q5) && back.out.includes("b(2, 9)") && !back.out.includes("@conflict") && back.out.endsWith("look 0"), `a branch with a split joins an old main: ${JSON.stringify(back)}`)
// Multiple common ancestors (>2) with pairwise shared ancestry join cleanly through the hook.
const v3 = (x: number, y: number, z: number) => OLD.replace("a(1)", `a(${x})`).replace("b(2)", `b(${y})`).replace("[plan(), land()]", `[plan(), land(), ${z}]`)
const atBase = (from: string, s: string) => { sh("checkout", "-q", "-B", "mb-x", from); put("src/quests.ts", s); sh("add", "-A"); sh("commit", "-qm", "mb"); return sh("rev-parse", "HEAD") }
const mergeOurs = (a: string, b: string, s: string) => { sh("checkout", "-q", "-B", "mb-x", a); sh("merge", "-q", "--no-commit", "-s", "ours", b); put("src/quests.ts", s); sh("add", "-A"); sh("commit", "-qm", "mb"); return sh("rev-parse", "HEAD") }
const mb0 = atBase("ichor-old", v3(0, 0, 0))
const x12 = atBase(mb0, v3(0, 1, 0)), x13 = atBase(mb0, v3(1, 0, 0)), x23 = atBase(mb0, v3(0, 0, 1))
const mb1 = mergeOurs(x12, x13, v3(2, 2, 0)), mb2 = mergeOurs(x12, x23, v3(0, 1, 2)), mb3 = mergeOurs(x13, x23, v3(1, 0, 1))
const m12 = mergeOurs(mb1, mb2, v3(2, 2, 2)), m23 = mergeOurs(mb2, mb3, v3(1, 1, 2))
const sideA = mergeOurs(m12, mb3, v3(2, 2, 2)), q6 = mergeOurs(m23, mb1, v3(3, 3, 3))
sh("checkout", "-q", "-B", "split3", sideA)
for (const [p, s] of apply(ts, move, p => existsSync(join(w, p)) ? readFileSync(join(w, p), "utf8") : undefined)) put(p, s)
put(doneFile("engine"), ""); const split3 = commit("split3", "split three bases")
sh("push", "-qf", "origin", `${q6}:refs/heads/ichor/q6`)
eq(sh("merge-base", "--all", q6, split3).split("\n").length, 3, "three common ancestors")
const multi = await git({ ...own, branch: "split3" } as Project, `git checkout -q -B early "origin/ichor/q6"; rc=0; git merge-tree --write-tree "origin/$MAIN" "origin/ichor/q6" >/dev/null || rc=$?; echo "look $rc"; git merge -q --no-edit "origin/$MAIN" >/dev/null 2>&1 || echo "@conflict $?"; git log -1 --format=%P; cat src/engine/plan.ts src/engine/land.ts src/quests.ts`)
need(multi.ok && multi.out.includes("look 0") && !multi.out.includes("@conflict") && multi.out.includes(`${q6} ${split3}`) && multi.out.includes("a(3)") && multi.out.includes("b(3)") && multi.out.includes("[plan(), land(), 3]"), `a multi-base branch joins across a split: ${JSON.stringify(multi)}`)
console.log(`Off, the hook changes nothing in ${STEPS.length} steps; on, old quests join (three looks that were done before: ${Math.round(again)} ms).`)
process.exit(0)
