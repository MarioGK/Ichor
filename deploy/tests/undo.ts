/**
 * Tests src/undo.ts with the real git() against made-up bare repositories and a made-up local server in a throwaway
 * store. A look never moves main and leaves the clone clean.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project } from "../../src/types.ts"
import type { UndoKeep, UndoLater, UndoQuest } from "../../src/undo.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// Re-exec in an isolated child process so bash -lc (spawned by servers.ts) inherits the throwaway HOME.
const root = process.env.ICHOR_UNDO_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-undo-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_UNDO_ROOT: tmp,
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

need(process.env.HOME === root && root.startsWith("/tmp/ichor-undo-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out
}

const store = await import("../../src/store.ts")
const { lookUndo } = await import("../../src/undo.ts")
const { takeBack } = await import("../../src/takeback.ts")

need(store.home.startsWith(root), `Store home escaped temp folder: ${store.home}`)
need(store.state.kind === "memory", `Expected in-memory store, got ${store.state.kind}`)

store.save("server", { id: "local", ssh: null, on: true })
store.show("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 } })

const models: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

type Files = Record<string, string>
let seq = 0

function makeRepo(seed: Files) {
  const id = `undo-${++seq}`
  const bare = `${root}/repos/${id}.git`
  const work = `${root}/repos/${id}-work`
  mkdirSync(`${root}/repos`, { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", bare])
  gitCmd(["--git-dir", bare, "config", "receive.denyNonFastForwards", "true"])
  gitCmd(["clone", "-q", bare, work])
  const project = store.save("project", { id, name: id, url: bare, branch: "main", rule: "any", servers: [], push: "alone", models: { ...models } })
  const main = () => gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
  const commit = (files: Files, message: string) => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, rel)), { recursive: true })
      writeFileSync(join(work, rel), content)
    }
    gitCmd(["add", "-A"], work)
    gitCmd(["commit", "-q", "-m", message], work)
    return gitCmd(["rev-parse", "HEAD"], work).trim()
  }
  const push = () => gitCmd(["push", "-q", "origin", "HEAD:refs/heads/main"], work)
  commit(seed, "Earlier commit")
  push()
  /** A quest that went live alone. */
  const quest = (n: number, files: Files, title = `Quest number ${n}`) => {
    const base = main()
    const tip = commit(files, title)
    push()
    return { n, title, base, tip, commit: tip, delivered: true }
  }
  const byHand = (files: Files) => {
    commit(files, "Made by hand")
    push()
  }
  return { bare, work, project, main, commit, push, quest, byHand }
}

type Repo = ReturnType<typeof makeRepo>

/** Looks, and proves that main is the same commit and the clone is clean afterwards. */
async function look(r: Repo, q: UndoQuest, later: readonly UndoLater[] = [], keep: readonly UndoKeep[] = []) {
  const before = r.main()
  const got = await lookUndo(r.project, q, later, keep)
  eq(r.main(), before, "A look must not move main")
  const dir = `${root}/ichor/git/${r.project.id}`
  need(existsSync(dir), "The clone is missing.")
  eq(gitCmd(["status", "--porcelain"], dir).trim(), "", "The clone must be clean")
  need(!existsSync(`${dir}/.git/MERGE_HEAD`) && !existsSync(`${dir}/.git/REVERT_HEAD`), "The clone was left in the middle of something.")
  return got
}

async function found(r: Repo, q: UndoQuest, later: readonly UndoLater[] = [], keep: readonly UndoKeep[] = []) {
  const got = await look(r, q, later, keep)
  need("found" in got, `Expected a finding, got ${JSON.stringify(got)}`)
  eq(got.found.main, r.main(), "found.main")
  return got
}

const lines = (change: Record<number, string> = {}) => Array.from({ length: 30 }, (_, i) => change[i] ?? `line ${i}`).join("\n") + "\n"
const OUTSIDE = { title: "A change made outside of a quest" }

const uncertain = { removes: [], stays: [], risks: [], incomplete: true }

// Compare the same visible change alone and with a migration, dependent work and an independent delivery.
for (const dependent of [false, true]) {
  const r = makeRepo({ "orders.html": "Orders\n" })
  const q = { ...r.quest(1, {
    "orders.html": "Orders\nShow totals\n",
    ...(dependent && { "migrations/totals.sql": "ALTER TABLE orders ADD COLUMN total integer;\n" }),
  }, "Wish for a dashboard"), built: "Orders show totals." }
  const later = dependent ? [
    { ...r.quest(2, { "export.html": "Export totals\n" }, "Export totals"), builds: true },
    r.quest(3, { "help.html": "Contact support\n" }, "Contact support"),
  ] : []
  const got = await found(r, q, later)
  eq(got.found.can, "yes", "reverse applies")
  eq(got.found.data, dependent ? "yes" : "no", "stored data warning")
  eq(got.found.preview, {
    removes: [q.built],
    stays: dependent ? [{ n: 3, title: "Contact support" }] : [],
    risks: dependent ? [{ n: 2, title: "Export totals", reason: "builds" }] : [],
    incomplete: false,
  }, "visible outcome and independent later work")
  if (!dependent) {
    for (const customers of ["Nothing they can see.", "Unknown", "See private/source.ts", "Token: abc123456"]) {
      eq((await found(r, { ...q, customers })).found.preview, uncertain, "no ambiguous or private outcome")
    }
    eq((await found(r, { ...q, built: undefined })).found.preview, uncertain, "wish alone is insufficient")
    const partial = await found(r, q, [{ n: 2, title: "Missing range", delivered: true }])
    eq(partial.found.preview, { ...uncertain, removes: [q.built] }, "missing comparison is not retained")
  }
  need(got.from && got.tip, "Missing verified reversal range")
  const result = await takeBack(r.project, { from: got.from, commit: got.tip, n: q.n, title: q.title })
  need("back" in result, "Reversal failed in fixture")
  const tree = (...args: string[]) => gitCmd(["--git-dir", r.bare, ...args])
  eq(tree("show", "main:orders.html"), "Orders\n", "totals disappeared")
  eq(tree("ls-tree", "-r", "--name-only", "main"), dependent ? "export.html\nhelp.html\norders.html\n" : "orders.html\n", "actual remaining files")
  if (dependent) eq(tree("show", "main:help.html"), "Contact support\n", "independent behavior retained")
}

// Disjoint files alone cannot prove retention if the later change was overwritten or never delivered.
{
  const r = makeRepo({ "orders.html": "Orders\n" })
  const q = { ...r.quest(1, { "orders.html": "Show totals\n" }), customers: "Orders show totals." }
  const later = r.quest(2, { "help.html": "Contact support\n" })
  const expected = { ...uncertain, removes: [q.customers] }
  eq((await found(r, q, [{ ...later, delivered: false }])).found.preview, expected, "undelivered work")
  r.byHand({ "help.html": "Closed\n" })
  eq((await found(r, q, [later])).found.preview, expected, "overwritten work")
}

// Both companions delivered the same line. A clean reverse apply alone would erase the companion too.
{
  const r = makeRepo({ "orders.html": "Orders\n" })
  const base = r.main()
  const files = { "orders.html": "Orders\nShow totals\n" }
  const tip = r.commit(files, "Show totals")
  gitCmd(["checkout", "-q", "-b", "mate", base], r.work)
  const mate = r.commit(files, "Also show totals")
  gitCmd(["merge", "-q", "--no-ff", "-m", "Together", tip], r.work)
  r.push()
  const q = { n: 1, title: "Totals", built: "Orders show totals.", delivered: true, base, tip, commit: r.main() }
  const got = await found(r, q, [], [{ base, tip: mate, joined: false }])
  eq(got.found.can, "clash", "inseparable companion blocks reversal")
  eq(got.found.preview, uncertain, "no promise of a separate reversal")
  eq(gitCmd(["--git-dir", r.bare, "show", "main:orders.html"]), files["orders.html"], "shared behavior intact")
}

// A harmless quest, with names that have spaces and letters that are not English, and a renamed file.
{
  const r = makeRepo({ "read me.md": "Hello\n", "über uns.md": "A few words about us.\nAnd more of them.\nAnd the last ones.\n" })
  const base = r.main()
  gitCmd(["mv", "über uns.md", "über alle.md"], r.work)
  const tip = r.commit({ "read me.md": "Hello there\n", "grüße an alle.md": "Hi\n" }, "Friendlier words")
  r.push()
  const got = await found(r, { n: 1, title: "Friendlier words", base, tip, commit: tip })
  eq(got.found.can, "yes", "harmless can")
  eq(got.found.newer, [], "harmless newer")
  eq(got.found.data, "no", "harmless data")
  eq(got.found.more, undefined, "harmless more")
  eq(got.from, base, "harmless from")
  eq(got.tip, tip, "harmless tip")
}

// Newer work in the same file at another place, a later quest elsewhere, and one that is built on it by `builds`.
{
  const r = makeRepo({ "page.txt": lines(), "other.txt": "v0\n" })
  const q = r.quest(1, { "page.txt": lines({ 1: "quest line" }) })
  const same = r.quest(2, { "page.txt": lines({ 1: "quest line", 27: "newer line" }) }, `Newer "quoted" $HOME work`)
  const apart = r.quest(3, { "other.txt": "v1\n" })
  const got = await found(r, q, [same, apart])
  eq(got.found.preview?.risks, [{ n: 2, title: same.title, reason: "overlap" }], "shared file reason")
  eq(got.found.can, "yes", "other place can")
  eq(got.found.newer, [{ n: 2, title: same.title }], "other place newer")

  const built = await found(r, q, [same, { ...apart, builds: true }, { n: 4, title: "No commits yet" }, { n: 5, title: "Built on it, no commits", builds: true }])
  eq(built.found.newer, [{ n: 2, title: same.title }, { n: 3, title: apart.title }, { n: 5, title: "Built on it, no commits" }], "builds newer")
}

// Newer work on the same lines.
{
  const r = makeRepo({ "page.txt": lines() })
  const q = r.quest(1, { "page.txt": lines({ 5: "quest line" }) })
  const next = r.quest(2, { "page.txt": lines({ 5: "newer line" }) })
  const got = await found(r, q, [next])
  eq(got.found.can, "clash", "same lines can")
  eq(got.found.newer, [{ n: 2, title: next.title }], "same lines newer")
}

// A commit made by hand in the same file is named without a number.
{
  const r = makeRepo({ "page.txt": lines() })
  const q = r.quest(1, { "page.txt": lines({ 1: "quest line" }) })
  r.byHand({ "page.txt": lines({ 1: "quest line", 25: "by hand" }) })
  const got = await found(r, q)
  eq(got.found.can, "yes", "by hand can")
  eq(got.found.preview?.risks, [{ ...OUTSIDE, reason: "outside" }], "outside reason")
  eq(got.found.newer, [OUTSIDE], "by hand newer")
}

// A change by hand in a file that a later quest also changed is named once, after that quest.
for (const [what, order] of [["hand after", ["two", "hand"]], ["hand before", ["hand", "two"]], ["two by hand", ["two", "hand", "again"]]] as const) {
  const r = makeRepo({ "read me.txt": lines() })
  const q = r.quest(1, { "read me.txt": lines({ 1: "one" }) })
  const change: Record<number, string> = { 1: "one" }
  let next: UndoQuest | undefined
  for (const step of order) {
    if (step === "two") {
      change[12] = "two"
      next = r.quest(2, { "read me.txt": lines(change) })
    } else {
      change[step === "hand" ? 20 : 27] = step
      r.byHand({ "read me.txt": lines(change) })
    }
  }
  need(next, "Quest 2 is missing.")
  eq((await found(r, q, [next])).found.newer, [{ n: 2, title: next.title }, OUTSIDE], `shared file, ${what}`)
}

// A later quest alone in the file, with two commits on its own branch joined by a merge, is no outside change.
{
  const r = makeRepo({ "page.txt": lines() })
  const q = r.quest(1, { "page.txt": lines({ 1: "one" }) })
  const base = r.main()
  gitCmd(["checkout", "-q", "-b", "side"], r.work)
  r.commit({ "page.txt": lines({ 1: "one", 12: "two a" }) }, "Quest 2, first")
  const tip = r.commit({ "page.txt": lines({ 1: "one", 12: "two a", 20: "two b" }) }, "Quest 2, second")
  gitCmd(["checkout", "-q", "main"], r.work)
  gitCmd(["merge", "-q", "--no-ff", "-m", "Quest 2", "side"], r.work)
  const commit = gitCmd(["rev-parse", "HEAD"], r.work).trim()
  r.push()
  eq((await found(r, q, [{ n: 2, title: "Quest number 2", base, tip, commit }])).found.newer, [{ n: 2, title: "Quest number 2" }], "later quest alone in the file")
}

// A later quest that was taken back is neither newer work nor an outside change.
{
  const r = makeRepo({ "page.txt": lines() })
  const q = r.quest(1, { "page.txt": lines({ 1: "one" }) })
  const two = r.quest(2, { "page.txt": lines({ 1: "one", 12: "two" }) })
  const three = r.quest(3, { "page.txt": lines({ 1: "one", 12: "two", 20: "three" }) })
  const back = await takeBack(r.project, { from: two.base, commit: two.tip, n: 2, title: two.title })
  need("back" in back, `takeBack failed: ${JSON.stringify(back)}`)
  gitCmd(["pull", "-q", "--ff-only", "origin", "main"], r.work)
  const later = [{ ...two, taken: true }, three]
  eq((await found(r, q, later)).found.newer, [{ n: 3, title: three.title }], "taken back beside a later quest")
  r.byHand({ "page.txt": lines({ 1: "one", 20: "three", 27: "hand" }) })
  eq((await found(r, q, later)).found.newer, [{ n: 3, title: three.title }, OUTSIDE], "taken back, then by hand")
}

// Only a quest that was taken back came later.
{
  const r = makeRepo({ "page.txt": lines() })
  const q = r.quest(1, { "page.txt": lines({ 1: "one" }) })
  const two = r.quest(2, { "page.txt": lines({ 1: "one", 12: "two" }) })
  const back = await takeBack(r.project, { from: two.base, commit: two.tip, n: 2, title: two.title })
  need("back" in back, `takeBack failed: ${JSON.stringify(back)}`)
  eq((await found(r, q, [{ ...two, taken: true }])).found.newer, [], "only a taken back quest")
  eq((await found(r, q, [{ ...two, taken: true, builds: true }])).found.newer, [], "taken back quest that built on it")
}

// Many shared files with spaces in their names, more than one batch.
{
  const names = Array.from({ length: 250 }, (_, i) => `many files/file number ${String(i).padStart(3, "0")}.txt`)
  const all = (change: Record<number, string> = {}) => Object.fromEntries(names.map(n => [n, lines(change)]))
  const r = makeRepo(all())
  const q = r.quest(1, all({ 1: "one" }))
  const two = r.quest(2, all({ 1: "one", 12: "two" }))
  eq((await found(r, q, [two])).found.newer, [{ n: 2, title: two.title }], "many files")
  r.byHand({ [names.at(-1)!]: lines({ 1: "one", 12: "two", 27: "hand" }) })
  eq((await found(r, q, [two])).found.newer, [{ n: 2, title: two.title }, OUTSIDE], "many files, by hand in the last")
}

// A change by hand in a file that the quest did not change does not count.
{
  const r = makeRepo({ "page.txt": lines(), "other.txt": "v0\n" })
  const q = r.quest(1, { "page.txt": lines({ 1: "one" }) })
  const two = r.quest(2, { "page.txt": lines({ 1: "one", 12: "two" }) })
  r.byHand({ "other.txt": "by hand\n" })
  eq((await found(r, q, [two])).found.newer, [{ n: 2, title: two.title }], "by hand in another file")
}

// Two quests in one version: only the quest's own files count.
{
  const r = makeRepo({ "one.txt": "v0\n", "two.txt": "v0\n" })
  const base = r.main()
  gitCmd(["checkout", "-q", "-b", "q1"], r.work)
  const tip1 = r.commit({ "one.txt": "quest 1\n" }, "Quest 1")
  gitCmd(["checkout", "-q", "-b", "q2", base], r.work)
  const tip2 = r.commit({ "two.txt": "quest 2\n" }, "Quest 2")
  gitCmd(["merge", "-q", "--no-ff", "-m", "Both", "q1"], r.work)
  const version = gitCmd(["rev-parse", "HEAD"], r.work).trim()
  r.push()
  const later = r.quest(3, { "two.txt": "quest 3\n" })
  const got = await found(r, { n: 1, title: "Quest 1", base, tip: tip1, commit: version }, [later])
  eq(got.found.can, "yes", "one version can")
  eq(got.found.newer, [], "one version newer")
  eq(got.from, base, "one version from")
  eq(got.tip, tip1, "one version tip")
  const second = await found(r, { n: 2, title: "Quest 2", base, tip: tip2, commit: version }, [later])
  eq(second.found.newer, [{ n: 3, title: later.title }], "second of one version newer")
}

// Stored data is changed by a migration; a very large change is never "no".
{
  const r = makeRepo({ "read.md": "Hello\n" })
  const q = r.quest(1, { "migrations/002_add_total.sql": "ALTER TABLE orders ADD COLUMN total integer;\n" })
  const got = await found(r, q)
  eq(got.found.can, "yes", "migration can")
  eq(got.found.data, "yes", "migration data")

  const large = r.quest(2, Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`words/${i}.md`, "Only some more words.\n".repeat(2000)])))
  const big = await found(r, { ...large, built: "Readers see longer articles." })
  eq(big.found.preview?.incomplete, true, "truncated diff")
  eq(big.found.can, "yes", "large can")
  need(big.found.data !== "no", `A very large change must not say data "no": ${JSON.stringify(big.found)}`)
}

// Unknown, and already taken back.
{
  const r = makeRepo({ "page.txt": lines() })
  const q = r.quest(1, { "page.txt": lines({ 3: "quest line" }) })
  for (const [what, x] of [
    ["missing base", { ...q, base: undefined }],
    ["missing tip", { ...q, tip: undefined }],
    ["missing commit", { ...q, commit: undefined }],
    ["base not there", { ...q, base: "0".repeat(40) }],
  ] as const) {
    const got = await found(r, x)
    eq(got.found, { main: r.main(), can: "unknown", newer: [], data: "unsure", payments: "unsure", preview: uncertain }, what)
    eq([got.from, got.tip], [undefined, undefined], `${what}: from and tip`)
  }
  gitCmd(["checkout", "-q", "-b", "not-live"], r.work)
  const elsewhere = r.commit({ "new.txt": "not on main\n" }, "Not live")
  gitCmd(["push", "-q", "origin", "not-live"], r.work)
  eq((await found(r, { ...q, tip: elsewhere })).found.can, "unknown", "tip not on main")

  const back = await takeBack(r.project, { from: q.base, commit: q.tip, n: 1, title: q.title })
  need("back" in back, `takeBack failed: ${JSON.stringify(back)}`)
  eq(await look(r, q), { taken: back.back }, "taken back")
  // Newer work on the same lines afterwards must not turn it into a clash.
  gitCmd(["checkout", "-q", "main"], r.work)
  gitCmd(["pull", "-q", "--ff-only", "origin", "main"], r.work)
  r.byHand({ "page.txt": lines({ 3: "written again" }) })
  eq(await look(r, q), { taken: back.back }, "taken back, then changed again")
}

// Seven later quests: the first five by number, and two more.
{
  const r = makeRepo({ "page.txt": lines(), "read.md": "Hello\n" })
  const q = r.quest(1, { "read.md": "Hello there\n" })
  const later = Array.from({ length: 7 }, (_, i) => ({ n: i + 2, title: `Later ${i + 2}`, builds: true })).reverse()
  const got = await found(r, q, later)
  eq(got.found.newer, [2, 3, 4, 5, 6].map(n => ({ n, title: `Later ${n}` })), "seven later: newer")
  eq(got.found.more, 2, "seven later: more")
  eq(got.found.preview?.risks.length, 5, "bounded risks")
  eq(got.found.preview?.incomplete, true, "truncated risks")
}

// No server that may be used: it waits.
{
  const r = makeRepo({ "read.md": "Hello\n" })
  const q = r.quest(1, { "read.md": "Hello there\n" })
  const got = await lookUndo({ ...r.project, id: "undo-no-server", rule: "only", servers: [] }, q, [])
  need("wait" in got && got.wait, `Expected to wait, got ${JSON.stringify(got)}`)
}

console.log("All undo tests passed (harmless, other place, same lines, builds, by hand, two in one version, migration, very large, unknown, taken back, seven later, waits, by hand beside a later quest, later quest alone, later quest taken back, many shared files, by hand elsewhere; main never moved and the clone stayed clean).")
process.exit(0)
