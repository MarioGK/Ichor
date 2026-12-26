import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import type { LeftOver, Quest } from "../../src/types.ts"
import { gitCmd, ichorHome, quests, readFakeThread, scenario, seedThread, t3Home, type ScenarioContext } from "../trial-kit.ts"
import { need, root } from "../trial-root.ts"

const seven = "ichor/q7-3-check-1si6m"
const eight = "ichor/q8-1-check-3ejcj"

function fixture(c: ScenarioContext) {
  const p = c.project({}, { ".gitignore": ".env*\n*.db*\nnode_modules/\n", "tracked": "original\n" })
  process.env.ICHOR_REPO = p.url
  const projectDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(projectDir, { recursive: true })
  gitCmd(["clone", "-q", p.url, projectDir])
  const git = (...args: string[]) => gitCmd(args, projectDir).trim()
  git("checkout", "-q", "--detach", "origin/main")
  git("commit", "-q", "--allow-empty", "-m", "Original check base")
  const base = git("rev-parse", "HEAD")
  git("checkout", "-q", "main")
  need(!git("branch", "-r", "--contains", base), "Check base must be missing from origin")
  function add(branch: string) {
    const path = `${t3Home}/worktrees/${c.store.newId()}`
    git("worktree", "add", "-q", "-b", branch, path, base)
    return path
  }
  function seed(n: number, left: LeftOver[] = [], state: Quest["state"] = "stopped") {
    return c.store.save("quest", {
      id: c.store.newId(), project: p.id, n, title: "Old check", goal: "Keep other work", round: 1,
      state, at: 100, ended: 200, closed: true, cleaned: true, cleanup: { tries: 4, at: 300, left },
    })
  }
  return { p, projectDir, git, add, seed }
}

async function finished(c: ScenarioContext, q: Quest) {
  // On the old engine no tick will ever start this pass. Bound that negative proof across scenarios.
  const deadline = Date.now() + 30_000
  const done = await c.waitFor(q.id, x => !!x.cleanup?.checkRecheck || Date.now() >= deadline)
  const record = done.cleanup?.checkRecheck
  need(done.cleaned && done.cleanup?.tries === 4 && done.cleanup.at === 300, "Earlier cleanup was overwritten")
  need(record && record.at > 300 && record.branch === (q.n === 7 ? seven : eight), "Missing dated branch result")
  const db = new Database(`${ichorHome}/ichor.db`, { readonly: true })
  try {
    const row = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'quest' AND id = ?").get(q.id)
    need(row && JSON.stringify(JSON.parse(row.json).cleanup) === JSON.stringify(done.cleanup), "Cleanup did not persist")
  } finally { db.close() }
  return { record, left: done.cleanup.left }
}

async function recorded(c: ScenarioContext, q: Quest, outcome: string, reason: RegExp) {
  const { record, left } = await finished(c, q)
  const [result] = record.results
  need(record.results.length === 1 && result?.server === "alpha" && result.outcome === outcome && reason.test(result.why),
    `Expected ${outcome} once for the shared host, saw ${JSON.stringify(record)}`)
  return left
}

async function noMoreWrites(c: ScenarioContext, ...qs: Quest[]) {
  let saves = 0
  const off = c.store.listen(ch => {
    if (ch.kind === "quest" && "doc" in ch && qs.some(q => q.id === ch.doc.id)) saves++
  })
  try {
    for (let i = 0; i < 8; i++) { quests.tick(); await Bun.sleep(50) }
  } finally { off() }
  need(saves === 0, `Saw ${saves} unexpected quest writes`)
}

await scenario("old check recheck removes only the two untouched off-origin folders once", async c => {
  const { add, seed, git, projectDir } = fixture(c)
  const a = add(seven), b = add(eight)
  const siblings = [add(seven + "-extra"), add("ichor/q8-2-check-other"), add("ichor/q7-1-builder")]
  const other: LeftOver[] = [
    { kind: "worktree", server: "alpha", path: siblings[0]!, why: "commit is not on origin" },
    { kind: "worktree", server: "elsewhere", path: a, why: "other host" },
    { kind: "thread", server: "alpha", thread: "old", why: "left alone" },
  ]
  seedThread({ projectDir, branch: seven, settled: true })
  const unrelated = seedThread({ projectDir, branch: "ichor/q7-1-builder", title: "[Q7] Open", settled: false })
  const q7 = seed(7, [...other, { kind: "worktree", server: "alpha", path: a, why: "commit is not on origin" }], "delivered")
  const q8 = seed(8)
  const left = await recorded(c, q7, "removed", /removed/)
  await recorded(c, q8, "removed", /removed/)
  need(JSON.stringify(left) === JSON.stringify(other), "Only the removed path on its own host should leave the record")
  need(!existsSync(a) && !existsSync(b) && siblings.every(path => existsSync(path)), "Wrong worktrees removed")
  need(readFakeThread(unrelated.threadId)?.settled === false, "Recheck settled an unrelated thread")
  git("worktree", "add", "-q", a, seven)
  git("worktree", "add", "-q", b, eight)
  await noMoreWrites(c, q7, q8)
  need(existsSync(a) && existsSync(b), "Recreated targets were swept again")
})

await scenario("old check recheck records absence and skips other workspaces and active quests", async c => {
  const other = fixture(c)
  const foreign = other.add(seven)
  const otherQuest = other.seed(7)
  const { seed, add } = fixture(c)
  const active = add(eight)
  const open = seed(8, [], "asking")
  const q = seed(7)
  await recorded(c, q, "absent", /no worktree/)
  const later = add(seven)
  await noMoreWrites(c, q, open, otherQuest)
  need([later, active, foreign].every(path => existsSync(path)), "A skipped or later folder disappeared")
  for (const x of [open, otherQuest]) need(!c.store.get("quest", x.id)?.cleanup?.checkRecheck, "Out-of-scope record")
})

await scenario("old check recheck retains edited files and private files even after they become clean", async c => {
  const { add, seed } = fixture(c)
  const a = add(seven), b = add(eight)
  writeFileSync(`${a}/tracked`, "edited\n")
  writeFileSync(`${b}/.env.local`, "private\n")
  const q7 = seed(7), q8 = seed(8)
  await recorded(c, q7, "retained", /uncommitted/)
  await recorded(c, q8, "retained", /ignored.*env/)
  need(existsSync(`${a}/tracked`) && existsSync(`${b}/.env.local`), "Unsafe worktrees lost files")
  writeFileSync(`${a}/tracked`, "original\n")
  rmSync(`${b}/.env.local`)
  await noMoreWrites(c, q7, q8)
  need(existsSync(a) && existsSync(b), "Retention was retried")
})

await scenario("old check recheck preserves an ignored private database", async c => {
  const { add, seed } = fixture(c)
  const path = add(seven)
  mkdirSync(`${path}/local`)
  const file = `${path}/local/private.db`
  const db = new Database(file, { create: true })
  try {
    db.run("CREATE TABLE notes AS SELECT 'keep this' AS note")
  } finally { db.close() }
  gitCmd(["check-ignore", "-q", "local/private.db"], path)
  need(!gitCmd(["status", "--porcelain", "--untracked-files=all"], path), "Expected a clean Git status")
  const q = seed(7)
  await recorded(c, q, "retained", /ignored/)
  await noMoreWrites(c, q)
  const saved = new Database(file, { readonly: true })
  try {
    need(saved.query<{ note: string }, []>("SELECT note FROM notes").get()?.note === "keep this", "Lost private data")
  } finally { saved.close() }
})

await scenario("old check recheck protects unsettled and running threads regardless of title", async c => {
  const { add, seed, projectDir } = fixture(c)
  const a = add(seven), b = add(eight)
  const open = seedThread({ projectDir, title: "Personal work", branch: seven, settled: false })
  seedThread({ projectDir, title: "Another title", status: "running", branch: eight, settled: true })
  const q7 = seed(7), q8 = seed(8)
  await recorded(c, q7, "retained", /thread/)
  await recorded(c, q8, "retained", /thread/)
  need(existsSync(a) && existsSync(b) && readFakeThread(open.threadId)?.settled === false, "Active work changed")
})

await scenario("old check recheck stops on unknown activity and retains uncertain history", async c => {
  const { add, seed, projectDir } = fixture(c)
  const a = add(seven), b = add(eight)
  gitCmd(["commit", "-q", "--allow-empty", "-m", "Local work"], a)
  await recorded(c, seed(7), "retained", /not on origin/)
  seedThread({ projectDir, title: "Cannot identify branch", branch: null, settled: false })
  await recorded(c, seed(8), "retained", /branch/)
  need(existsSync(a) && existsSync(b), "Unknown activity or local history was lost")
})

await scenario("old check recheck saves a sanitized offline reason and skips disabled and rented hosts", async c => {
  const { seed, add } = fixture(c)
  const path = add(seven)
  c.store.save("server", { id: "off", on: false, ssh: "off.invalid" })
  c.store.save("server", {
    id: "rent", on: true, ssh: "rent.invalid", rented: { instance: "trial", state: "awake", made: 1 },
  })
  const load = c.store.get("server", "alpha")!.load!
  c.store.save("server", {
    id: "away", on: true, ssh: "away.invalid",
    load: { ...load, online: false, error: "offline\ntoken=example123456" },
  })
  const q = seed(7)
  const { record: { results } } = await finished(c, q)
  need(!existsSync(path), "Available host was skipped")
  const away = results.find(r => r.server === "away")
  need(results.length === 2 && results.some(r => r.server === "alpha" && r.outcome === "removed"), "Wrong cleanup hosts")
  need(away?.outcome === "retained" && away.why.includes("offline") && !/example|\n/.test(away.why), "Unsafe offline reason")
  await noMoreWrites(c, q)
})

await scenario("old check recheck abandons an in-flight pass if the quest resumes", async c => {
  const { add, seed } = fixture(c)
  const path = add(seven)
  const q = seed(7)
  quests.tick()
  await Promise.resolve() // once has entered the asynchronous T3 listing.
  c.store.save("quest", { ...q, state: "asking", ended: undefined, cleaned: false, cleanup: undefined })
  await noMoreWrites(c, q)
  need(existsSync(path) && !c.store.get("quest", q.id)?.cleanup, "Recheck continued after resume")
})
